/**
 * @file
 * @description Keeps a copy of every assessment attempt that passes through the
 * portal on its way to the LMS (content/state/update), and runs a nightly job
 * that checks each attempt got a score and re-sends the ones that did not.
 *
 * Attempts are lost when the save fails, when the LMS refuses it (e.g. "BATCH
 * NOT STARTED OR BATCH CLOSED") or when the save succeeds but the score never
 * arrives (Kafka lag, assessment aggregator down). Re-sending the recorded
 * request runs it through the normal scoring pipeline again; the LMS stores
 * scores by attemptId, so a re-send replaces the attempt, never duplicates it.
 *
 * Rows live in the NULP Postgres (elite_system_db_*), capped at about MAX_ROWS
 * (by id, so retried saves that don't add a row also count): each new row
 * pushes out the oldest. Answers are cleared once a score is seen.
 */
const axios = require("axios");
const cron = require("node-cron");
const { logger } = require("@project-sunbird/logger");
const envHelper = require("./environmentVariablesHelper.js");
const { attemptPool: pool, newLockClient } = require("./postgresqlConfig.js");

const TABLE = "assessment_attempts";
const MAX_ROWS = 100000;
const STATE_UPDATE_PATH = "course/v1/content/state/update";
const STATE_READ_PATH = "course/v1/content/state/read";

// Re-send attempts that have no score. Set to false for a dry run: the job
// then only checks, marks scored rows and logs what it would re-send.
const RESEND_ENABLED = true;
const MAX_RESENDS = 2;
// Give Kafka and the aggregator time before treating an attempt as unscored.
const MIN_AGE_HOURS = 2;
// When the job can't re-send (login or score read keeps failing, or dry run),
// an attempt still without a score after this long is given up, instead of a
// login every night forever. Re-sends are limited by MAX_RESENDS instead.
const MAX_PENDING_DAYS = 2;
// Per-run time budget, so a backlog (e.g. after a scoring outage) is spread
// over several nights instead of one run working the live server for hours.
const MAX_RUN_MINUTES = 60;
// A row the job handled less than this long ago is skipped, so a second run
// the same night (instance clock skew, restart) can't re-send it again.
const RECHECK_AFTER_HOURS = 20;
// Capture limits, so one account can't fill the table or push others out.
const MAX_EVENTS = 1000;
const MAX_EVENTS_CHARS = 256 * 1024; // real attempts are ~20-60 KB
const MAX_ATTEMPTS_PER_REQUEST = 20;
const MAX_ATTEMPTS_PER_USER_HOUR = 30;
// A hung Keycloak or LMS call must not stall the run (and its lock) for good.
const HTTP_TIMEOUT_MS = 15000;
const PAGE_SIZE = 500;
const CONCURRENCY = 5;
const DEFAULT_CRON = "0 0 * * *"; // 00:00 IST (midnight)
const CRON_TIMEZONE = "Asia/Kolkata";
// Postgres advisory lock ids, so only one portal instance does each job.
const SETUP_LOCK_ID = 740390201;
const RECONCILE_LOCK_ID = 740390202;

const CREATE_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS ${TABLE} (
    id            BIGSERIAL PRIMARY KEY,
    attempt_id    TEXT NOT NULL UNIQUE,
    user_id       TEXT NOT NULL,
    login_id      TEXT,
    course_id     TEXT NOT NULL,
    batch_id      TEXT NOT NULL,
    content_id    TEXT NOT NULL,
    assessment_ts BIGINT,
    events        JSONB NOT NULL,
    save_status   TEXT,
    status        TEXT NOT NULL DEFAULT 'pending',
    score         NUMERIC,
    max_score     NUMERIC,
    resend_count  SMALLINT NOT NULL DEFAULT 0,
    last_error    TEXT,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    checked_at    TIMESTAMPTZ
  )`;
const CREATE_INDEX_SQL = [
  `CREATE INDEX IF NOT EXISTS ${TABLE}_pending_idx ON ${TABLE} (id) WHERE status = 'pending'`,
  // Per-learner lookups: the capture rate limit and login-name refresh.
  `CREATE INDEX IF NOT EXISTS ${TABLE}_user_idx ON ${TABLE} (user_id, created_at)`,
];

// Capture and the job stay off until the table is known to exist.
let enabled = false;
let lastSetupTry = 0;
const SETUP_RETRY_MS = 5 * 60 * 1000;

const isNonEmptyString = (value) => typeof value === "string" && value.length > 0;
const shorten = (text) => String(text).slice(0, 500);

// Locks are held on their own connection, outside the pool, so the nightly
// job never takes a pooled connection for an hour, and ending the connection
// always frees the lock. The error listener keeps a dropped connection from
// being an unhandled 'error' that exits the portal.
const connectLockClient = async () => {
  const client = newLockClient();
  client.on("error", (error) => logger.error({ msg: "assessmentAttempt: database connection error", error: error.message }));
  await client.connect();
  return client;
};
const closeLockClient = (client) => client.end().catch(() => {});

const ensureTable = async () => {
  lastSetupTry = Date.now();
  let client;
  try {
    client = await connectLockClient();
    await client.query("SELECT pg_advisory_lock($1)", [SETUP_LOCK_ID]);
    try {
      await client.query(CREATE_TABLE_SQL);
      for (const sql of CREATE_INDEX_SQL) {
        await client.query(sql);
      }
    } finally {
      // Closing the connection frees the lock anyway; a failed unlock must not
      // turn recording off after the table was created.
      await client.query("SELECT pg_advisory_unlock($1)", [SETUP_LOCK_ID]).catch(() => {});
    }
    enabled = true;
  } catch (error) {
    enabled = false;
    logger.error({ msg: `assessmentAttempt: could not create ${TABLE}, capture and reconcile are off`, error: error.message });
  } finally {
    if (client) {
      await closeLockClient(client);
    }
  }
  return enabled;
};

// Postgres was down when the portal started: try setup again now and then,
// so recording comes back without a restart.
const retrySetupSoon = () => {
  if (!enabled && Date.now() - lastSetupTry > SETUP_RETRY_MS) {
    void ensureTable();
  }
};

// One row per assessment in a state/update body. Skips entries that are
// incomplete or for a user other than the one making the request.
const attemptsFromRequest = (req) => {
  const request = req.body && req.body.request;
  const assessments = request && request.assessments;
  if (!Array.isArray(assessments) || assessments.length === 0) {
    return [];
  }
  const userId = request.userId;
  const sessionUserId = req.session && req.session.userId;
  // Only the logged-in learner's own attempts; never trust a body userId alone.
  if (!isNonEmptyString(userId) || sessionUserId !== userId) {
    return [];
  }
  // A real save carries one assessment; a flood in one body is cut off.
  return assessments.slice(0, MAX_ATTEMPTS_PER_REQUEST)
    .filter((assessment) =>
      assessment &&
      isNonEmptyString(assessment.attemptId) &&
      isNonEmptyString(assessment.contentId) &&
      isNonEmptyString(assessment.courseId) &&
      isNonEmptyString(assessment.batchId) &&
      (!assessment.userId || assessment.userId === userId) &&
      Array.isArray(assessment.events))
    .map((assessment) => ({
      attemptId: assessment.attemptId,
      userId,
      // Login name, so the nightly job can act as this learner.
      loginId: (req.session && req.session.userName) || null,
      courseId: assessment.courseId,
      batchId: assessment.batchId,
      contentId: assessment.contentId,
      assessmentTs: Number.isSafeInteger(Number(assessment.assessmentTs)) ? Number(assessment.assessmentTs) : null,
      events: assessment.events,
    }));
};

const tooLarge = (attempt, size) => {
  logger.error({ msg: "assessmentAttempt: attempt too large, not recorded", attemptId: attempt.attemptId, events: attempt.events.length, size });
};

const insertAttempt = async (attempt) => {
  // A real attempt is a few hundred events and well under 1 MB; anything
  // bigger is not stored, so one account can't fill the table. The count is
  // checked first, so a huge body is never serialised.
  if (attempt.events.length > MAX_EVENTS) {
    tooLarge(attempt, null);
    return;
  }
  const events = JSON.stringify(attempt.events);
  if (events.length > MAX_EVENTS_CHARS) {
    tooLarge(attempt, events.length);
    return;
  }
  // The INSERT is skipped (no row returned) once this learner has recorded
  // about MAX_ATTEMPTS_PER_USER_HOUR attempts in the last hour (check-then-
  // insert, so parallel saves can go slightly over), so one account
  // can't push everyone else's attempts out of the cap.
  const { rows } = await pool.query(
    `INSERT INTO ${TABLE}
       (attempt_id, user_id, course_id, batch_id, content_id, assessment_ts, events, login_id)
     SELECT $1, $2, $3, $4, $5, $6::bigint, $7::jsonb, $8
      WHERE (SELECT count(*) FROM ${TABLE} WHERE user_id = $2 AND created_at > now() - interval '1 hour') < $9
     ON CONFLICT (attempt_id) DO NOTHING
     RETURNING id`,
    [attempt.attemptId, attempt.userId, attempt.courseId, attempt.batchId,
      attempt.contentId, attempt.assessmentTs, events, attempt.loginId, MAX_ATTEMPTS_PER_USER_HOUR]
  );
  if (attempt.loginId) {
    // Login names can change; keep the latest on rows the job may still need.
    await pool.query(
      `UPDATE ${TABLE} SET login_id = $2 WHERE user_id = $1 AND status <> 'scored' AND login_id IS DISTINCT FROM $2`,
      [attempt.userId, attempt.loginId]
    );
  }
  const newId = rows[0] && Number(rows[0].id);
  // Cap: every insert pushes out whatever falls more than MAX_ROWS ids back.
  if (newId > MAX_ROWS) {
    // Never a pending row: it may still need the nightly job.
    await pool.query(`DELETE FROM ${TABLE} WHERE id <= $1 AND status <> 'pending'`, [newId - MAX_ROWS]);
  }
};

/**
 * Express middleware for the /content/* proxy chain. Must run after the
 * token and whitelist (owner) checks, so only a learner's own attempts are
 * recorded. Never waits on the database and never blocks the save.
 */
const captureAttempt = (req, res, next) => {
  try {
    retrySetupSoon();
    if (enabled && req.params && req.params[0] === STATE_UPDATE_PATH) {
      const attempts = attemptsFromRequest(req);
      if (attempts.length > 0) {
        req.capturedAssessmentAttempts = {
          attempts,
          saved: Promise.all(attempts.map((attempt) =>
            insertAttempt(attempt).catch((error) => {
              logger.error({ msg: "assessmentAttempt: could not record attempt", attemptId: attempt.attemptId, error: error.message });
            })
          )),
        };
      }
    }
  } catch (error) {
    logger.error({ msg: "assessmentAttempt: capture failed", error: error.message });
  }
  next();
};

// What the LMS said about one attempt's content: "SUCCESS", its refusal
// text, or the HTTP status when the call itself failed.
const saveStatusFor = (statusCode, data, contentId) => {
  if (statusCode !== 200) {
    return `HTTP_${statusCode}`;
  }
  const result = data && data.result && data.result[contentId];
  return result === undefined ? "UNKNOWN" : shorten(result);
};

/**
 * Called from the proxy's response decorator. Records the save outcome on the
 * captured rows; never throws and never delays the response.
 */
const recordSaveStatus = (req, statusCode, data) => {
  const captured = req && req.capturedAssessmentAttempts;
  // Only the first outcome counts (the decorator's catch can call this again).
  if (!captured || captured.statusRecorded) {
    return;
  }
  captured.statusRecorded = true;
  // The same attempt can be saved again (device retry). A SUCCESS is never
  // overwritten by a later failure, and a SUCCESS reopens a row the job gave
  // up on, so it is checked (and repaired) again.
  captured.saved
    .then(() => Promise.all(captured.attempts.map((attempt) =>
      pool.query(
        `UPDATE ${TABLE}
            SET save_status = CASE WHEN save_status = 'SUCCESS' THEN save_status ELSE $2 END,
                status = CASE WHEN $2 = 'SUCCESS' AND status = 'failed' THEN 'pending' ELSE status END,
                resend_count = CASE WHEN $2 = 'SUCCESS' AND status = 'failed' THEN 0 ELSE resend_count END
          WHERE attempt_id = $1 AND user_id = $3`,
        [attempt.attemptId, saveStatusFor(statusCode, data, attempt.contentId), attempt.userId])
    )))
    .catch((error) => {
      logger.error({ msg: "assessmentAttempt: could not record save status", error: error.message });
    });
};

const toNumberOrNull = (value) => {
  const number = Number.parseFloat(value);
  return Number.isFinite(number) ? number : null;
};

/**
 * Called from the proxy's response decorator for the learner's own score reads
 * (course page, end screen). Marks their recorded attempts scored, so the
 * nightly job only has to log in for attempts that are still missing.
 */
const recordScoresSeen = (req, statusCode, data) => {
  const userId = req && req.session && req.session.userId;
  if (!enabled || statusCode !== 200 || !userId || !req.params || req.params[0] !== STATE_READ_PATH) {
    return;
  }
  const seen = [];
  try {
    const contentList = data && data.result && data.result.contentList;
    (Array.isArray(contentList) ? contentList : []).forEach((content) => {
      (Array.isArray(content && content.score) ? content.score : []).forEach((attempt) => {
        if (attempt && isNonEmptyString(attempt.attemptId)) {
          seen.push(attempt);
        }
      });
    });
  } catch (error) {
    logger.error({ msg: "assessmentAttempt: could not read seen scores", error: error.message });
    return;
  }
  if (seen.length === 0) {
    return;
  }
  pool.query(
    `UPDATE ${TABLE} AS t
        SET status = 'scored', score = s.score, max_score = s.max_score, last_error = NULL, checked_at = now(),
            events = '[]'::jsonb
       FROM unnest($2::text[], $3::numeric[], $4::numeric[]) AS s(attempt_id, score, max_score)
      WHERE t.attempt_id = s.attempt_id AND t.user_id = $1 AND t.status <> 'scored'`,
    [userId, seen.map((a) => a.attemptId), seen.map((a) => toNumberOrNull(a.totalScore)), seen.map((a) => toNumberOrNull(a.totalMaxScore))]
  ).catch((error) => {
    logger.error({ msg: "assessmentAttempt: could not record seen scores", error: error.message });
  });
};

// ---- Nightly reconcile -----------------------------------------------------

const tokenUser = (token) => {
  try {
    return JSON.parse(Buffer.from(String(token).split(".")[1], "base64").toString()).sub;
  } catch (error) {
    return undefined;
  }
};

// The LMS reads and writes progress only for the token's own user (the body's
// userId is ignored), so the job must act as each learner. The trampoline
// client issues a learner's token from their login name with no password, the
// same login ssoHelper.createSession does through keycloak-connect. Done here
// directly so Keycloak's reason is kept when it refuses (keycloak-connect
// drops it and reports only "400:Bad Request").
const keycloakUrl = (endpoint) =>
  `${envHelper.PORTAL_AUTH_SERVER_URL}/realms/${envHelper.PORTAL_REALM}/protocol/openid-connect/${endpoint}`;

// Ends the Keycloak session the job opened, so nightly logins don't pile up
// as open sessions on learners' accounts.
const logoutLearner = (session) => {
  if (!session || !session.refreshToken) {
    return Promise.resolve();
  }
  return axios({
    method: "post",
    timeout: HTTP_TIMEOUT_MS,
    url: keycloakUrl("logout"),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    data: new URLSearchParams({
      client_id: envHelper.PORTAL_TRAMPOLINE_CLIENT_ID,
      client_secret: envHelper.PORTAL_TRAMPOLINE_SECRET || "",
      refresh_token: session.refreshToken,
    }).toString(),
  }).catch((error) => {
    logger.error({ msg: "assessmentAttempt: could not log out the learner's session", error: error.message });
  });
};

// Returns { token, refreshToken }; the caller logs the session out.
const learnerToken = async (group) => {
  if (!group.loginId) {
    throw new Error("no login id recorded for this learner");
  }
  let response;
  try {
    response = await axios({
      method: "post",
      timeout: HTTP_TIMEOUT_MS,
      url: keycloakUrl("token"),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      data: new URLSearchParams({
        grant_type: "password",
        client_id: envHelper.PORTAL_TRAMPOLINE_CLIENT_ID,
        client_secret: envHelper.PORTAL_TRAMPOLINE_SECRET || "",
        username: group.loginId,
        password: "",
        scope: "openid",
      }).toString(),
    });
  } catch (error) {
    const reply = (error.response && error.response.data) || {};
    const status = error.response ? `${error.response.status} ` : "";
    throw new Error(`login refused: ${status}${reply.error || ""} ${reply.error_description || (error.response ? "" : error.message)}`.trim());
  }
  const session = {
    token: response.data && response.data.access_token,
    refreshToken: response.data && response.data.refresh_token,
  };
  const sub = tokenUser(session.token);
  // Never act on another account. Sunbird's sub is "f:<federation id>:<userId>".
  if (typeof sub !== "string" || sub.split(":").pop() !== group.userId) {
    await logoutLearner(session);
    throw new Error("token is not for this learner");
  }
  return session;
};

// Calls the LMS as the learner the token belongs to.
const lmsClient = (token) => (method, path, body) => axios({
  method,
  timeout: HTTP_TIMEOUT_MS,
  url: `${envHelper.api_base_url}/api/${path}`,
  headers: {
    "Content-Type": "application/json",
    Authorization: `Bearer ${envHelper.PORTAL_API_AUTH_TOKEN || envHelper.sunbird_logged_default_token}`,
    "x-authenticated-user-token": token,
  },
  data: body,
});

// Scores the LMS has recorded for one user/course/batch, keyed by attemptId.
const readScores = async (callLms, group) => {
  const response = await callLms("post", "course/v1/content/state/read", {
    request: {
      userId: group.userId,
      courseId: group.courseId,
      batchId: group.batchId,
      contentIds: [...new Set(group.rows.map((row) => row.content_id))],
      fields: ["progress", "score"],
    },
  });
  const scores = new Map();
  const contentList = (response.data && response.data.result && response.data.result.contentList) || [];
  contentList.forEach((content) => {
    (Array.isArray(content.score) ? content.score : []).forEach((attempt) => {
      if (attempt && attempt.attemptId) {
        scores.set(attempt.attemptId, attempt);
      }
    });
  });
  return scores;
};

// Sunbird's lastAccessTime format, "yyyy-MM-dd HH:mm:ss:SSSZ", in UTC.
const formatSunbirdDate = (ms) => {
  const date = new Date(ms);
  const pad = (value, size = 2) => String(value).padStart(size, "0");
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ` +
    `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}:` +
    `${pad(date.getUTCMilliseconds(), 3)}+0000`;
};

// Rebuilds a one-assessment state/update body from a stored row.
const buildResendRequest = (row) => {
  // Never "now": an old attempt must not look like the learner's latest one.
  const attemptedAt = Number(row.assessment_ts) || new Date(row.created_at).getTime() || Date.now();
  return {
    request: {
      userId: row.user_id,
      contents: [{
        contentId: row.content_id,
        batchId: row.batch_id,
        courseId: row.course_id,
        // Both players send assessments only with status 2 (content finished).
        status: 2,
        lastAccessTime: formatSunbirdDate(attemptedAt),
      }],
      assessments: [{
        assessmentTs: attemptedAt,
        batchId: row.batch_id,
        courseId: row.course_id,
        userId: row.user_id,
        attemptId: row.attempt_id,
        contentId: row.content_id,
        events: row.events,
      }],
    },
  };
};

const resend = async (callLms, row) => {
  // Answers are loaded only for the attempt being re-sent, never a whole page.
  const { rows } = await pool.query(`SELECT events FROM ${TABLE} WHERE id = $1`, [row.id]);
  if (!rows[0]) {
    throw new Error("attempt is no longer stored");
  }
  const response = await callLms("patch", STATE_UPDATE_PATH, buildResendRequest({ ...row, events: rows[0].events }));
  const result = response.data && response.data.result && response.data.result[row.content_id];
  if (result !== "SUCCESS") {
    throw new Error(`state/update answered ${result === undefined ? "UNKNOWN" : result}`);
  }
};

const markScored = (row, attempt) => pool.query(
  // Answers are no longer needed once scored, so they are cleared to keep the table small.
  `UPDATE ${TABLE} SET status = 'scored', score = $2, max_score = $3, last_error = NULL, checked_at = now(), events = '[]'::jsonb WHERE id = $1`,
  [row.id, toNumberOrNull(attempt.totalScore), toNumberOrNull(attempt.totalMaxScore)]
);
const markFailed = (row, error) => pool.query(
  `UPDATE ${TABLE} SET status = 'failed', last_error = COALESCE($2, last_error), checked_at = now() WHERE id = $1`,
  [row.id, error ? shorten(error) : null]
);
const markChecked = (row, error) => pool.query(
  `UPDATE ${TABLE} SET last_error = $2, checked_at = now() WHERE id = $1`, [row.id, error ? shorten(error) : null]
);
const markResent = (row, error) => pool.query(
  `UPDATE ${TABLE} SET resend_count = resend_count + 1, last_error = $2, checked_at = now() WHERE id = $1`,
  [row.id, error ? shorten(error) : null]
);

const groupRows = (rows) => {
  const groups = new Map();
  rows.forEach((row) => {
    const key = `${row.user_id}|${row.course_id}|${row.batch_id}`;
    if (!groups.has(key)) {
      groups.set(key, { userId: row.user_id, courseId: row.course_id, batchId: row.batch_id, loginId: null, rows: [] });
    }
    const group = groups.get(key);
    group.loginId = group.loginId || row.login_id;
    group.rows.push(row);
  });
  return [...groups.values()];
};

const runWithConcurrency = async (items, limit, worker) => {
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next];
      next += 1;
      try {
        await worker(item);
      } catch (error) {
        logger.error({ msg: "assessmentAttempt: unexpected error in reconcile", error: error.message });
      }
    }
  });
  await Promise.all(lanes);
};

// A re-send can only help when the first save went through (score lost on the
// way), hit a server error, or was rejected for the learner's token (it
// expired on the way; the job logs in fresh). A refusal ("BATCH NOT STARTED
// OR BATCH CLOSED") or another 4xx would be refused again.
const isWorthResending = (saveStatus) =>
  !saveStatus || saveStatus === "SUCCESS" || saveStatus === "UNKNOWN" || /^HTTP_(5\d\d|401|403)$/.test(saveStatus);

const isTooOld = (row) => Date.now() - new Date(row.created_at).getTime() > MAX_PENDING_DAYS * 24 * 3600 * 1000;

const processRow = async (callLms, row, scores, summary, { resendEnabled, checkOnly, manual }) => {
  const attempt = scores.get(row.attempt_id);
  if (attempt) {
    await markScored(row, attempt);
    summary.scored += 1;
  } else if (checkOnly) {
    // Check only: a row without a score is left exactly as it was.
    summary.notScored += 1;
  } else if (!isWorthResending(row.save_status)) {
    await markFailed(row, `not re-sent, the save was refused: ${row.save_status}`);
    summary.failed += 1;
  } else if (row.resend_count >= MAX_RESENDS && manual) {
    // A manual run has no wait between re-sends, so it never gives up on an
    // attempt; the nightly job does, after its normal wait.
    summary.notScored += 1;
  } else if (row.resend_count >= MAX_RESENDS) {
    await markFailed(row, `no score after ${MAX_RESENDS} re-sends`);
    summary.failed += 1;
  } else if (!resendEnabled && isTooOld(row)) {
    await markFailed(row, `no score after ${MAX_PENDING_DAYS} days`);
    summary.failed += 1;
  } else if (!resendEnabled) {
    logger.info({ msg: "assessmentAttempt: would re-send (dry run)", attemptId: row.attempt_id, saveStatus: row.save_status });
    await markChecked(row, null);
    summary.wouldResend += 1;
  } else {
    // A failed re-send (timeout, 5xx, refusal) also uses up one of MAX_RESENDS,
    // by choice: the attempt is given up after MAX_RESENDS nights either way.
    let error = null;
    try {
      await resend(callLms, row);
    } catch (resendError) {
      error = resendError.message;
    }
    // Must be counted, or the attempt would be re-sent every night without limit.
    await markResent(row, error).catch(() => markResent(row, error));
    summary.resent += 1;
  }
};

const processGroup = async (group, summary, options, timeUp = () => false) => {
  let session = null;
  try {
    await processGroupAs(group, summary, options, timeUp, (opened) => { session = opened; });
  } finally {
    await logoutLearner(session);
  }
};

const processGroupAs = async (group, summary, options, timeUp, onSession) => {
  let callLms;
  let scores;
  try {
    const session = await learnerToken(group);
    onSession(session);
    callLms = lmsClient(session.token);
    scores = await readScores(callLms, group);
  } catch (error) {
    logger.error({ msg: "assessmentAttempt: could not read the learner's scores", userId: group.userId, courseId: group.courseId, error: error.message });
    if (options.checkOnly) {
      summary.errors += group.rows.length;
      return;
    }
    // Tried again next night, unless the job can never act as this learner
    // (no login id) or the attempt is already past MAX_PENDING_DAYS.
    await Promise.all(group.rows.map((row) => {
      // Each row is counted once: an error (tried again) or failed (given up).
      if (group.loginId && !isTooOld(row)) {
        summary.errors += 1;
        return markChecked(row, error.message).catch(() => {});
      }
      summary.failed += 1;
      const reason = group.loginId ? `no score after ${MAX_PENDING_DAYS} days: ${error.message}` : error.message;
      return markFailed(row, reason).catch(() => {});
    }));
    return;
  }
  for (const row of group.rows) {
    // Left pending for the next night when the run is out of time.
    if (timeUp()) {
      break;
    }
    try {
      summary.checked += 1;
      await processRow(callLms, row, scores, summary, options);
    } catch (error) {
      summary.errors += 1;
      logger.error({ msg: "assessmentAttempt: could not process attempt", attemptId: row.attempt_id, error: error.message });
    }
  }
};

const runReconcile = async (options, maxRunMs) => {
  const summary = { checked: 0, scored: 0, resent: 0, wouldResend: 0, notScored: 0, failed: 0, errors: 0, stoppedEarly: false };
  // An admin's manual run takes every pending row: no minimum age, no re-check wait.
  const minAgeHours = options.manual ? 0 : MIN_AGE_HOURS;
  const recheckAfterHours = options.manual ? 0 : RECHECK_AFTER_HOURS;
  const startedAt = Date.now();
  // Oldest first; whatever is left when time is up is picked up the next night.
  const timeUp = () => {
    if (Date.now() - startedAt >= maxRunMs) {
      summary.stoppedEarly = true;
    }
    return summary.stoppedEarly;
  };
  let lastId = 0;
  while (!timeUp()) {
    const { rows } = await pool.query(
      `SELECT id, attempt_id, user_id, login_id, course_id, batch_id, content_id, assessment_ts,
              save_status, resend_count, created_at
         FROM ${TABLE}
        WHERE id > $1
          AND status = 'pending'
          AND created_at < now() - ($2 * interval '1 hour')
          AND (checked_at IS NULL OR checked_at < now() - ($4 * interval '1 hour'))
        ORDER BY id
        LIMIT $3`,
      [lastId, minAgeHours, PAGE_SIZE, recheckAfterHours]
    );
    if (rows.length === 0) {
      break;
    }
    lastId = rows[rows.length - 1].id;
    await runWithConcurrency(groupRows(rows), CONCURRENCY, async (group) => {
      if (!timeUp()) {
        await processGroup(group, summary, options, timeUp);
      }
    });
  }
  return summary;
};

const runLocked = async (client, options, maxRunMs) => {
  try {
    const summary = await runReconcile(options, maxRunMs);
    // Whole-table counts, so attempts left without a score are visible in
    // the logs every night, not lost silently.
    const { rows: totals } = await pool.query(`SELECT status, count(*)::int AS n FROM ${TABLE} GROUP BY status`);
    summary.table = Object.fromEntries(totals.map((row) => [row.status, row.n]));
    logger.info({ msg: "assessmentAttempt: reconcile finished", ...options, ...summary });
    return summary;
  } catch (error) {
    logger.error({ msg: "assessmentAttempt: reconcile failed", error: error.message });
    return null;
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [RECONCILE_LOCK_ID]).catch(() => {});
    await closeLockClient(client);
  }
};

/**
 * Takes the reconcile lock and starts a run in the background. Returns
 * { started: true, done } (done resolves to the summary, or null on error) or
 * { started: false, reason: "running" | "unavailable" }.
 * Only one portal instance runs at a time (Postgres advisory lock held on one
 * dedicated connection), whether the run comes from the cron or an admin.
 *  - resendEnabled: re-send attempts that have no score (default RESEND_ENABLED)
 *  - checkOnly: only read scores and mark found ones scored; nothing else changes
 *  - manual: an admin's run, takes every pending row whatever its age
 */
const startReconcile = async ({
  resendEnabled = RESEND_ENABLED, checkOnly = false, manual = false, maxRunMs = MAX_RUN_MINUTES * 60 * 1000,
} = {}) => {
  if (!enabled && !(await ensureTable())) {
    return { started: false, reason: "unavailable" };
  }
  let client;
  try {
    client = await connectLockClient();
    const { rows } = await client.query("SELECT pg_try_advisory_lock($1) AS locked", [RECONCILE_LOCK_ID]);
    if (!(rows[0] && rows[0].locked)) {
      logger.info({ msg: "assessmentAttempt: reconcile already running on another instance, skipping" });
      await closeLockClient(client);
      return { started: false, reason: "running" };
    }
  } catch (error) {
    logger.error({ msg: "assessmentAttempt: reconcile failed", error: error.message });
    if (client) {
      await closeLockClient(client);
    }
    return { started: false, reason: "unavailable" };
  }
  return { started: true, done: runLocked(client, { resendEnabled: resendEnabled && !checkOnly, checkOnly, manual }, maxRunMs) };
};

/** Runs reconcile to the end; resolves to the summary, or null if it did not run. */
const reconcile = async (options) => {
  const run = await startReconcile(options);
  return run.started ? run.done : null;
};

// ---- Admin API -------------------------------------------------------------

// Platform admins only: the job and the summary cover every organisation.
const ADMIN_ROLES = ["SYSTEM_ADMINISTRATION"];

// Checked here, not only in the API whitelist, which is off when
// PORTAL_API_WHITELIST_CHECK is not "true".
const requireAdmin = (req, res, next) => {
  const roles = (req.session && req.session.roles) || [];
  if (ADMIN_ROLES.some((role) => roles.includes(role))) {
    return next();
  }
  return res.status(403).json({ message: "Only admins can do this" });
};

const startHandler = (options) => async (req, res) => {
  const run = await startReconcile({ ...options, manual: true });
  if (!run.started) {
    const running = run.reason === "running";
    return res.status(running ? 409 : 503).json({
      message: running ? "A run is already going, try again later" : "Attempt recording is not available",
    });
  }
  logger.info({ msg: "assessmentAttempt: manual run started", by: req.session.userId, ...options });
  return res.status(202).json({ message: "Started. The result is in the logs; see GET /assessment-attempts/v1/summary" });
};

/** POST /assessment-attempts/v1/check: reads scores, marks found attempts scored. */
const checkNow = startHandler({ checkOnly: true });
/** POST /assessment-attempts/v1/reconcile: the nightly job, run now. */
const reconcileNow = startHandler({});

/** GET /assessment-attempts/v1/summary: counts by status and the latest open rows. */
const summary = async (req, res) => {
  try {
    const [{ rows: counts }, { rows: open }] = await Promise.all([
      pool.query(`SELECT status, count(*)::int AS n FROM ${TABLE} GROUP BY status`),
      pool.query(
        `SELECT attempt_id, user_id, course_id, batch_id, content_id, save_status, status,
                resend_count, last_error, created_at, checked_at
           FROM ${TABLE} WHERE status <> 'scored' ORDER BY id DESC LIMIT 50`
      ),
    ]);
    return res.json({ counts: Object.fromEntries(counts.map((row) => [row.status, row.n])), latestNotScored: open });
  } catch (error) {
    logger.error({ msg: "assessmentAttempt: could not read the summary", error: error.message });
    return res.status(500).json({ message: "Could not read the summary" });
  }
};

/**
 * Creates the table and schedules the nightly job. Called once at startup.
 * The job is scheduled even if setup failed: it (and capture) retry setup.
 */
const init = async () => {
  await ensureTable();
  const schedule = cron.validate(envHelper.ASSESSMENT_RECONCILE_CRON || "")
    ? envHelper.ASSESSMENT_RECONCILE_CRON
    : DEFAULT_CRON;
  cron.schedule(schedule, () => { void reconcile(); }, { timezone: CRON_TIMEZONE });
  logger.info({ msg: `assessmentAttempt: recording attempts, reconcile scheduled at "${schedule}" ${CRON_TIMEZONE}` });
};

module.exports = {
  init,
  ensureTable,
  captureAttempt,
  recordSaveStatus,
  recordScoresSeen,
  reconcile,
  requireAdmin,
  checkNow,
  reconcileNow,
  summary,
  // exposed for tests
  buildResendRequest,
  MAX_ROWS,
};
