const mock = require('mock-require');
const sinon = require('sinon');
const chai = require('chai');
const expect = chai.expect;

const HELPER = '../../../../helpers/assessmentAttemptHelper.js';
const STATE_UPDATE = 'course/v1/content/state/update';

// pool.query answers by matching the SQL text, so each test only describes
// the queries it cares about.
const makePool = (answers = {}) => {
  // The lock client (outside the pool): connect / query / end.
  const client = { query: sinon.stub(), connect: sinon.stub().resolves(), end: sinon.stub().resolves(), on: sinon.stub() };
  client.query.callsFake((sql) => {
    if (sql.includes('pg_try_advisory_lock')) {
      return Promise.resolve({ rows: [{ locked: answers.locked !== false }] });
    }
    return Promise.resolve({ rows: [] });
  });
  const query = sinon.stub().callsFake((sql) => {
    for (const [fragment, answer] of Object.entries(answers.query || {})) {
      if (sql.includes(fragment)) {
        return typeof answer === 'function' ? answer(sql) : Promise.resolve(answer);
      }
    }
    return Promise.resolve({ rows: [] });
  });
  return { query, connect: client.connect, client };
};

const jwt = (sub) => `x.${Buffer.from(JSON.stringify({ sub })).toString('base64')}.y`;

// Keycloak + LMS fake, answering by URL. Login "login-N" gets a token for
// "user-N" (Sunbird's sub is "f:<federation id>:<userId>").
const makeLms = ({ scores = [], update = 'SUCCESS', login } = {}) => sinon.stub().callsFake((config) => {
  if (config.url.includes('openid-connect/token')) {
    if (login) {
      return login(config);
    }
    const username = new URLSearchParams(config.data).get('username');
    return Promise.resolve({ data: { access_token: jwt(`f:fed-id:${username.replace('login', 'user')}`), refresh_token: `refresh-${username}` } });
  }
  if (config.url.includes('openid-connect/logout')) {
    return Promise.resolve({ data: {} });
  }
  if (config.url.endsWith('content/state/read')) {
    return Promise.resolve({ data: { result: { contentList: [{ contentId: 'do_1', score: scores }] } } });
  }
  return Promise.resolve({ data: { result: { do_1: update } } });
});

const loadHelper = async (pool, axios = makeLms()) => {
  mock('../../../../helpers/postgresqlConfig.js', { attemptPool: pool, newLockClient: () => pool.client });
  mock('../../../../helpers/environmentVariablesHelper.js', {
    api_base_url: 'https://dev.example', PORTAL_API_AUTH_TOKEN: 'api-key',
    PORTAL_AUTH_SERVER_URL: 'https://dev.example/auth', PORTAL_REALM: 'sunbird',
    PORTAL_TRAMPOLINE_CLIENT_ID: 'trampoline', PORTAL_TRAMPOLINE_SECRET: 'secret',
  });
  mock('axios', axios);
  mock('node-cron', { schedule: sinon.stub(), validate: () => false });
  mock('@project-sunbird/logger', { logger: { info: () => {}, error: () => {} } });
  const helper = mock.reRequire(HELPER);
  await helper.ensureTable();
  return helper;
};

const assessment = (overrides = {}) => Object.assign({
  attemptId: 'attempt-1', contentId: 'do_1', courseId: 'course-1', batchId: 'batch-1',
  userId: 'user-1', assessmentTs: 1764567890123, events: [{ eid: 'ASSESS' }],
}, overrides);

const stateUpdateReq = (assessments, sessionUserId = 'user-1') => ({
  params: { 0: STATE_UPDATE },
  session: { userId: sessionUserId, userName: 'login-1' },
  body: { request: { userId: 'user-1', assessments } },
});

const flush = () => new Promise((resolve) => setImmediate(resolve));

const pendingRow = (overrides = {}) => Object.assign({
  id: '7', attempt_id: 'attempt-1', user_id: 'user-1', login_id: 'login-1', course_id: 'course-1', batch_id: 'batch-1',
  content_id: 'do_1', assessment_ts: '1764567890123', save_status: 'SUCCESS', resend_count: 0,
}, overrides);

// pending rows on the first SELECT, none after (keyset pagination ends)
const selectOnce = (rows) => {
  let served = false;
  return () => {
    const answer = served ? [] : rows;
    served = true;
    return Promise.resolve({ rows: answer });
  };
};

const lmsCalls = (axios, path) => axios.getCalls().filter((call) => call.args[0].url.endsWith(path));
const sqlCalls = (stub, fragment) => stub.getCalls().filter((call) => call.args[0].includes(fragment));

describe('assessmentAttemptHelper', () => {
  afterEach(() => mock.stopAll());

  describe('ensureTable', () => {
    it('keeps recording on when only the unlock fails after setup', async () => {
      const pool = makePool();
      pool.client.query.callsFake((sql) => (sql.includes('pg_advisory_unlock')
        ? Promise.reject(new Error('connection reset'))
        : Promise.resolve({ rows: [] })));
      const helper = await loadHelper(pool);
      helper.captureAttempt(stateUpdateReq([assessment()]), {}, sinon.stub());
      await flush();
      expect(sqlCalls(pool.query, 'INSERT INTO')).to.have.length(1);
    });

    it('creates the table under an advisory lock and releases the client', async () => {
      const pool = makePool();
      await loadHelper(pool);
      const sql = pool.client.query.getCalls().map((call) => call.args[0]);
      expect(sql[0]).to.include('pg_advisory_lock');
      expect(sql.some((text) => text.includes('CREATE TABLE IF NOT EXISTS assessment_attempts'))).to.equal(true);
      expect(sql[sql.length - 1]).to.include('pg_advisory_unlock');
      expect(pool.client.end.calledOnce).to.equal(true);
    });

    it('turns capture off when the table cannot be created', async () => {
      const pool = makePool();
      pool.connect.rejects(new Error('permission denied'));
      const helper = await loadHelper(pool);
      const next = sinon.stub();
      helper.captureAttempt(stateUpdateReq([assessment()]), {}, next);
      expect(next.calledOnce).to.equal(true);
      expect(pool.query.called).to.equal(false);
    });
  });

  describe('captureAttempt', () => {
    it('ignores requests other than state/update', async () => {
      const pool = makePool();
      const helper = await loadHelper(pool);
      const next = sinon.stub();
      const req = stateUpdateReq([assessment()]);
      req.params[0] = 'course/v1/content/state/read';
      helper.captureAttempt(req, {}, next);
      expect(next.calledOnce).to.equal(true);
      expect(pool.query.called).to.equal(false);
    });

    it('ignores state/update calls without assessments', async () => {
      const pool = makePool();
      const helper = await loadHelper(pool);
      const next = sinon.stub();
      helper.captureAttempt(stateUpdateReq(undefined), {}, next);
      expect(next.calledOnce).to.equal(true);
      expect(pool.query.called).to.equal(false);
    });

    it('records one row per assessment without waiting for the database', async () => {
      const pool = makePool({ query: { INSERT: () => new Promise(() => {}) } });
      const helper = await loadHelper(pool);
      const next = sinon.stub();
      helper.captureAttempt(stateUpdateReq([assessment(), assessment({ attemptId: 'attempt-2', contentId: 'do_2' })]), {}, next);
      expect(next.calledOnce).to.equal(true);
      const inserts = sqlCalls(pool.query, 'INSERT');
      expect(inserts).to.have.length(2);
      expect(inserts[0].args[1].slice(0, 6)).to.deep.equal(['attempt-1', 'user-1', 'course-1', 'batch-1', 'do_1', 1764567890123]);
      expect(inserts[0].args[1][7]).to.equal('login-1');
    });

    it('skips attempts for a user other than the logged-in one', async () => {
      const pool = makePool();
      const helper = await loadHelper(pool);
      helper.captureAttempt(stateUpdateReq([assessment()], 'someone-else'), {}, sinon.stub());
      helper.captureAttempt(stateUpdateReq([assessment({ userId: 'someone-else' })]), {}, sinon.stub());
      helper.captureAttempt(Object.assign(stateUpdateReq([assessment()]), { session: undefined }), {}, sinon.stub());
      expect(pool.query.called).to.equal(false);
    });

    it('records at most 20 assessments from one request', async () => {
      const pool = makePool();
      const helper = await loadHelper(pool);
      const many = Array.from({ length: 50 }, (_, i) => assessment({ attemptId: `attempt-${i}` }));
      helper.captureAttempt(stateUpdateReq(many), {}, sinon.stub());
      await flush();
      expect(sqlCalls(pool.query, 'INSERT INTO')).to.have.length(20);
    });

    it('stores an out-of-range attempt time as null instead of losing the attempt', async () => {
      const pool = makePool();
      const helper = await loadHelper(pool);
      helper.captureAttempt(stateUpdateReq([assessment({ assessmentTs: '1e30' })]), {}, sinon.stub());
      await flush();
      expect(sqlCalls(pool.query, 'INSERT INTO')[0].args[1][5]).to.equal(null);
    });

    it('swallows database errors', async () => {
      const pool = makePool({ query: { INSERT: () => Promise.reject(new Error('db down')) } });
      const helper = await loadHelper(pool);
      const next = sinon.stub();
      helper.captureAttempt(stateUpdateReq([assessment()]), {}, next);
      await flush();
      expect(next.calledOnce).to.equal(true);
    });

    it('deletes the row that falls past the cap', async () => {
      const pool = makePool({ query: { INSERT: { rows: [{ id: '100005' }] } } });
      const helper = await loadHelper(pool);
      helper.captureAttempt(stateUpdateReq([assessment()]), {}, sinon.stub());
      await flush();
      const deletes = sqlCalls(pool.query, 'DELETE');
      expect(deletes).to.have.length(1);
      expect(deletes[0].args[1]).to.deep.equal([100005 - helper.MAX_ROWS]);
      expect(deletes[0].args[0]).to.include("status <> 'pending'"); // never a row the job still needs
    });

    it('does not record an oversized attempt', async () => {
      const pool = makePool();
      const helper = await loadHelper(pool);
      const events = Array.from({ length: 1001 }, () => ({ eid: 'ASSESS' }));
      helper.captureAttempt(stateUpdateReq([assessment({ events })]), {}, sinon.stub());
      await flush();
      expect(sqlCalls(pool.query, 'INSERT')).to.have.length(0);
    });

    it('limits how many attempts one learner can record per hour', async () => {
      const pool = makePool();
      const helper = await loadHelper(pool);
      helper.captureAttempt(stateUpdateReq([assessment()]), {}, sinon.stub());
      const insert = sqlCalls(pool.query, 'INSERT')[0];
      expect(insert.args[0]).to.include("created_at > now() - interval '1 hour') < $9");
      expect(insert.args[1][8]).to.equal(30);
    });

    it("refreshes the learner's login name on rows the job may still need", async () => {
      const pool = makePool({ query: { INSERT: { rows: [{ id: '42' }] } } });
      const helper = await loadHelper(pool);
      helper.captureAttempt(stateUpdateReq([assessment()]), {}, sinon.stub());
      await flush();
      const refresh = sqlCalls(pool.query, 'SET login_id');
      expect(refresh).to.have.length(1);
      expect(refresh[0].args[1]).to.deep.equal(['user-1', 'login-1']);
    });

    it('tries setup again when recording is off', async () => {
      const pool = makePool();
      pool.connect.onFirstCall().rejects(new Error('db not up yet'));
      const clock = sinon.useFakeTimers(Date.now());
      try {
        const helper = await loadHelper(pool);
        clock.tick(5 * 60 * 1000 + 1);
        helper.captureAttempt(stateUpdateReq([assessment()]), {}, sinon.stub());
        expect(pool.connect.calledTwice).to.equal(true);
      } finally {
        clock.restore();
      }
    });

    it('does not delete while under the cap or when the attempt already exists', async () => {
      const pool = makePool({ query: { INSERT: { rows: [{ id: '42' }] } } });
      const helper = await loadHelper(pool);
      helper.captureAttempt(stateUpdateReq([assessment()]), {}, sinon.stub());
      await flush();
      expect(sqlCalls(pool.query, 'DELETE')).to.have.length(0);
    });
  });

  describe('recordSaveStatus', () => {
    const statusFor = async (statusCode, data) => {
      const pool = makePool();
      const helper = await loadHelper(pool);
      const req = stateUpdateReq([assessment()]);
      helper.captureAttempt(req, {}, sinon.stub());
      helper.recordSaveStatus(req, statusCode, data);
      await flush();
      const updates = sqlCalls(pool.query, 'SET save_status');
      expect(updates).to.have.length(1);
      return updates[0].args[1][1];
    };

    it('records SUCCESS', async () => {
      expect(await statusFor(200, { result: { do_1: 'SUCCESS' } })).to.equal('SUCCESS');
    });

    it('records the refusal text', async () => {
      expect(await statusFor(200, { result: { do_1: 'BATCH NOT STARTED OR BATCH CLOSED' } }))
        .to.equal('BATCH NOT STARTED OR BATCH CLOSED');
    });

    it('records the HTTP status when the call failed', async () => {
      expect(await statusFor(500, null)).to.equal('HTTP_500');
    });

    it('keeps the first outcome when called twice', async () => {
      const pool = makePool();
      const helper = await loadHelper(pool);
      const req = stateUpdateReq([assessment()]);
      helper.captureAttempt(req, {}, sinon.stub());
      helper.recordSaveStatus(req, 200, { result: { do_1: 'SUCCESS' } });
      helper.recordSaveStatus(req, 200, null);
      await flush();
      const updates = sqlCalls(pool.query, 'SET save_status');
      expect(updates).to.have.length(1);
      expect(updates[0].args[1][1]).to.equal('SUCCESS');
    });

    it('never overwrites a SUCCESS, and a SUCCESS reopens a row the job gave up on', async () => {
      const pool = makePool();
      const helper = await loadHelper(pool);
      const req = stateUpdateReq([assessment()]);
      helper.captureAttempt(req, {}, sinon.stub());
      helper.recordSaveStatus(req, 200, { result: { do_1: 'SUCCESS' } });
      await flush();
      const sql = sqlCalls(pool.query, 'SET save_status')[0].args[0];
      expect(sql).to.include("CASE WHEN save_status = 'SUCCESS' THEN save_status ELSE $2 END");
      expect(sql).to.include("WHEN $2 = 'SUCCESS' AND status = 'failed' THEN 'pending'");
    });

    it("only updates the requesting learner's row", async () => {
      const pool = makePool();
      const helper = await loadHelper(pool);
      const req = stateUpdateReq([assessment()]);
      helper.captureAttempt(req, {}, sinon.stub());
      helper.recordSaveStatus(req, 200, { result: { do_1: 'SUCCESS' } });
      await flush();
      const update = sqlCalls(pool.query, 'SET save_status')[0];
      expect(update.args[0]).to.include('AND user_id = $3');
      expect(update.args[1][2]).to.equal('user-1');
    });

    it('does nothing for requests that were not captured', async () => {
      const pool = makePool();
      const helper = await loadHelper(pool);
      helper.recordSaveStatus({}, 200, {});
      await flush();
      expect(pool.query.called).to.equal(false);
    });
  });

  describe('recordScoresSeen', () => {
    const readReq = (overrides = {}) => Object.assign({ params: { 0: 'course/v1/content/state/read' }, session: { userId: 'user-1' } }, overrides);
    const readData = { result: { contentList: [
      { contentId: 'do_1', score: [{ attemptId: 'a1', totalScore: 8, totalMaxScore: 10 }, { totalScore: 1 }] },
      { contentId: 'do_2', score: [{ attemptId: 'a2', totalScore: '3', totalMaxScore: '5' }] },
    ] } };

    it("marks the learner's attempts that already have a score", async () => {
      const pool = makePool();
      const helper = await loadHelper(pool);
      helper.recordScoresSeen(readReq(), 200, readData);
      const updates = sqlCalls(pool.query, "SET status = 'scored'");
      expect(updates).to.have.length(1);
      expect(updates[0].args[0]).to.include('t.user_id = $1');
      expect(updates[0].args[0]).to.include("events = '[]'::jsonb");
      expect(updates[0].args[1]).to.deep.equal(['user-1', ['a1', 'a2'], [8, 3], [10, 5]]);
    });

    it('ignores other calls, errors, anonymous reads and reads without attempt ids', async () => {
      const pool = makePool();
      const helper = await loadHelper(pool);
      helper.recordScoresSeen(readReq({ params: { 0: STATE_UPDATE } }), 200, readData);
      helper.recordScoresSeen(readReq(), 500, readData);
      helper.recordScoresSeen(readReq({ session: {} }), 200, readData);
      helper.recordScoresSeen(readReq(), 200, { result: { contentList: [{ score: [{ totalScore: 1 }] }] } });
      helper.recordScoresSeen(readReq(), 200, { result: { contentList: 'not a list' } });
      helper.recordScoresSeen(readReq(), 200, { result: { contentList: [null, { score: 'x' }] } });
      expect(pool.query.called).to.equal(false);
    });
  });

  describe('reconcile', () => {
    const runWith = async (rows, lms, options) => {
      const pool = makePool({ query: { 'SELECT id': selectOnce(rows), 'SELECT events': { rows: [{ events: [{ eid: 'ASSESS' }] }] } } });
      const helper = await loadHelper(pool, lms);
      // dry run unless a test turns re-sending on
      const summary = await helper.reconcile({ resendEnabled: false, ...options });
      return { pool, summary };
    };

    it('re-sends by default', async () => {
      const pool = makePool({ query: { 'SELECT id': selectOnce([pendingRow()]), 'SELECT events': { rows: [{ events: [] }] } } });
      const lms = makeLms();
      const helper = await loadHelper(pool, lms);
      expect((await helper.reconcile()).resent).to.equal(1);
      expect(lmsCalls(lms, STATE_UPDATE)).to.have.length(1);
    });

    it('skips the run when another instance holds the lock', async () => {
      const pool = makePool({ locked: false });
      const helper = await loadHelper(pool);
      expect(await helper.reconcile()).to.equal(null);
      expect(sqlCalls(pool.query, 'SELECT id')).to.have.length(0);
      expect(pool.client.end.called).to.equal(true);
    });

    it('selects only pending rows, without their answers', async () => {
      const { pool } = await runWith([], makeLms());
      const select = sqlCalls(pool.query, 'SELECT id')[0];
      expect(select.args[0]).to.include("status = 'pending'");
      expect(select.args[0]).to.not.include('failed');
      expect(select.args[0]).to.not.include('events');
      // a row handled in the last 20 hours is skipped, so a second run the same night can't re-send it
      expect(select.args[0]).to.include('checked_at IS NULL OR checked_at < now() - ($4');
      expect(select.args[1]).to.deep.equal([0, 2, 500, 20]);
    });

    it("loads an attempt's answers only to re-send it", async () => {
      const dryRun = await runWith([pendingRow()], makeLms());
      expect(sqlCalls(dryRun.pool.query, 'SELECT events')).to.have.length(0);
      const lms = makeLms();
      const { pool } = await runWith([pendingRow()], lms, { resendEnabled: true });
      expect(sqlCalls(pool.query, 'SELECT events')[0].args[1]).to.deep.equal(['7']);
      expect(lmsCalls(lms, STATE_UPDATE)[0].args[0].data.request.assessments[0].events).to.deep.equal([{ eid: 'ASSESS' }]);
    });

    it('records an error when the attempt was removed before its re-send', async () => {
      const pool = makePool({ query: { 'SELECT id': selectOnce([pendingRow()]) } });
      const lms = makeLms();
      const helper = await loadHelper(pool, lms);
      await helper.reconcile({ resendEnabled: true });
      expect(lmsCalls(lms, STATE_UPDATE)).to.have.length(0);
      expect(sqlCalls(pool.query, 'resend_count = resend_count + 1')[0].args[1][1]).to.include('no longer stored');
    });

    it('stops when the run is out of time and leaves the rest for the next night', async () => {
      const lms = makeLms();
      const { pool, summary } = await runWith([pendingRow()], lms, { maxRunMs: 0 });
      expect(lms.called).to.equal(false);
      expect(sqlCalls(pool.query, 'SELECT id')).to.have.length(0);
      expect(summary.stoppedEarly).to.equal(true);
    });

    it('does not report stopping early when it finished in time', async () => {
      const { summary } = await runWith([pendingRow()], makeLms());
      expect(summary.stoppedEarly).to.equal(false);
    });

    it('marks an attempt scored when the LMS has its score, and clears its answers', async () => {
      const { pool, summary } = await runWith([pendingRow()],
        makeLms({ scores: [{ attemptId: 'attempt-1', totalScore: 8, totalMaxScore: 10 }] }));
      expect(summary.scored).to.equal(1);
      const update = sqlCalls(pool.query, "status = 'scored'")[0];
      expect(update.args[1]).to.deep.equal(['7', 8, 10]);
      expect(update.args[0]).to.include("events = '[]'::jsonb");
    });

    it('stops within a group when the run is out of time', async () => {
      let now = 1000;
      const clock = sinon.stub(Date, 'now').callsFake(() => now);
      try {
        const lms = makeLms({ login: (config) => { now += 10; return makeLms()(config); } });
        const { summary } = await runWith([
          pendingRow(),
          pendingRow({ id: '8', attempt_id: 'attempt-2', content_id: 'do_2' }),
        ], lms, { maxRunMs: 5 });
        expect(summary.checked).to.equal(0); // time ran out during the login, before the first attempt
        expect(summary.stoppedEarly).to.equal(true);
      } finally {
        clock.restore();
      }
    });

    it('builds the re-send body from the stored attempt', () => {
      return loadHelper(makePool()).then((helper) => {
        const body = helper.buildResendRequest({ ...pendingRow(), events: [{ eid: 'ASSESS' }] });
        expect(body.request.contents[0]).to.include({ contentId: 'do_1', batchId: 'batch-1', courseId: 'course-1', status: 2 });
        expect(body.request.contents[0].lastAccessTime).to.match(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}:\d{3}\+0000$/);
        expect(body.request.assessments[0]).to.deep.include({ attemptId: 'attempt-1', userId: 'user-1', assessmentTs: 1764567890123, events: [{ eid: 'ASSESS' }] });
        const created = '2026-12-01T10:00:00.000Z';
        const noTs = helper.buildResendRequest({ ...pendingRow({ assessment_ts: null, created_at: created }), events: [] });
        expect(noTs.request.assessments[0].assessmentTs).to.equal(Date.parse(created));
      });
    });

    it('still counts a re-send when recording it fails once', async () => {
      let failOnce = true;
      const pool = makePool({ query: {
        'SELECT id': selectOnce([pendingRow()]),
        'SELECT events': { rows: [{ events: [] }] },
        'resend_count = resend_count + 1': () => (failOnce ? (failOnce = false, Promise.reject(new Error('timeout'))) : Promise.resolve({ rows: [] })),
      } });
      const helper = await loadHelper(pool);
      await helper.reconcile({ resendEnabled: true });
      expect(sqlCalls(pool.query, 'resend_count = resend_count + 1')).to.have.length(2);
    });

    it('logs in as the learner, with no password, and reads with their token', async () => {
      const lms = makeLms();
      await runWith([pendingRow()], lms);
      const login = new URLSearchParams(lmsCalls(lms, 'openid-connect/token')[0].args[0].data);
      expect([login.get('client_id'), login.get('username'), login.get('password'), login.get('grant_type')])
        .to.deep.equal(['trampoline', 'login-1', '', 'password']);
      expect(lmsCalls(lms, 'content/state/read')[0].args[0].headers['x-authenticated-user-token']).to.equal(jwt('f:fed-id:user-1'));
    });

    it('only logs a missing attempt in dry run', async () => {
      const lms = makeLms();
      const { pool, summary } = await runWith([pendingRow()], lms);
      expect(summary.wouldResend).to.equal(1);
      expect(lmsCalls(lms, STATE_UPDATE)).to.have.length(0);
      expect(sqlCalls(pool.query, 'resend_count = resend_count + 1')).to.have.length(0);
    });

    it('re-sends a missing attempt as the learner when re-sending is on', async () => {
      const lms = makeLms({ scores: [{ attemptId: 'older-attempt', totalScore: 2, totalMaxScore: 10 }] });
      const { pool, summary } = await runWith([pendingRow()], lms, { resendEnabled: true });
      expect(summary.resent).to.equal(1);
      const update = lmsCalls(lms, STATE_UPDATE);
      expect(update).to.have.length(1);
      expect(update[0].args[0].method).to.equal('patch');
      expect(update[0].args[0].headers['x-authenticated-user-token']).to.equal(jwt('f:fed-id:user-1'));
      expect(update[0].args[0].data.request.assessments[0].attemptId).to.equal('attempt-1');
      expect(sqlCalls(pool.query, 'resend_count = resend_count + 1')[0].args[1]).to.deep.equal(['7', null]);
    });

    it('re-sends after a server error on the first save', async () => {
      const lms = makeLms();
      const { summary } = await runWith([pendingRow({ save_status: 'HTTP_502' })], lms, { resendEnabled: true });
      expect(summary.resent).to.equal(1);
    });

    it("re-sends after the learner's token was rejected on the first save (401/403)", async () => {
      for (const saveStatus of ['HTTP_401', 'HTTP_403']) {
        const { summary } = await runWith([pendingRow({ save_status: saveStatus })], makeLms(), { resendEnabled: true });
        expect(summary.resent).to.equal(1);
      }
    });

    describe('after 2 days without a score', () => {
      const old = () => pendingRow({ created_at: new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString() });

      it('still uses its re-sends, and still marks a found score', async () => {
        const lms = makeLms();
        const { summary } = await runWith([old()], lms, { resendEnabled: true });
        expect(summary.resent).to.equal(1);
        const found = await runWith([old()], makeLms({ scores: [{ attemptId: 'attempt-1', totalScore: 5, totalMaxScore: 10 }] }));
        expect(found.summary.scored).to.equal(1);
      });

      it('gives up when the login keeps failing', async () => {
        const { pool, summary } = await runWith([old()], makeLms({ login: () => Promise.reject(new Error('keycloak down')) }));
        expect(summary.failed).to.equal(1);
        expect(sqlCalls(pool.query, "SET status = 'failed'")[0].args[1][1]).to.include('2 days: login refused');
      });

      it('gives up in dry run instead of checking every night', async () => {
        const { pool, summary } = await runWith([old()], makeLms());
        expect(summary.wouldResend).to.equal(0);
        expect(sqlCalls(pool.query, "SET status = 'failed'")[0].args[1][1]).to.include('2 days');
      });

      it('keeps a recent attempt pending when the login fails', async () => {
        const { pool } = await runWith([pendingRow({ created_at: new Date().toISOString() })], makeLms({ login: () => Promise.reject(new Error('keycloak down')) }));
        expect(sqlCalls(pool.query, "SET status = 'failed'")).to.have.length(0);
      });
    });

    it('reports the whole table by status at the end of a run', async () => {
      const pool = makePool({ query: { 'SELECT id': selectOnce([]), 'GROUP BY status': { rows: [{ status: 'scored', n: 9 }, { status: 'failed', n: 1 }] } } });
      const helper = await loadHelper(pool);
      const summary = await helper.reconcile();
      expect(summary.table).to.deep.equal({ scored: 9, failed: 1 });
    });

    it('tries setup again before a run when it failed at startup', async () => {
      const pool = makePool({ query: { 'SELECT id': selectOnce([]) } });
      pool.connect.onFirstCall().rejects(new Error('db not up yet'));
      const helper = await loadHelper(pool);
      expect(await helper.reconcile()).to.not.equal(null);
    });

    it('does not re-send an attempt the LMS refused, or a 4xx', async () => {
      for (const saveStatus of ['BATCH NOT STARTED OR BATCH CLOSED', 'HTTP_400']) {
        const lms = makeLms();
        const { pool, summary } = await runWith([pendingRow({ save_status: saveStatus })], lms, { resendEnabled: true });
        expect(summary.failed).to.equal(1);
        expect(lmsCalls(lms, STATE_UPDATE)).to.have.length(0);
        expect(sqlCalls(pool.query, "SET status = 'failed'")[0].args[1][1]).to.include(saveStatus);
      }
    });

    it('records a refused re-send as an error on the row', async () => {
      const { pool } = await runWith([pendingRow()], makeLms({ update: 'BATCH NOT STARTED OR BATCH CLOSED' }), { resendEnabled: true });
      expect(sqlCalls(pool.query, 'resend_count = resend_count + 1')[0].args[1][1]).to.include('BATCH NOT STARTED OR BATCH CLOSED');
    });

    it('gives up after the last re-send', async () => {
      const lms = makeLms();
      const { pool, summary } = await runWith([pendingRow({ resend_count: 2 })], lms, { resendEnabled: true });
      expect(summary.failed).to.equal(1);
      expect(sqlCalls(pool.query, "SET status = 'failed'")).to.have.length(1);
      expect(sqlCalls(pool.query, "SET status = 'failed'")[0].args[1][1]).to.equal('no score after 2 re-sends');
      expect(lmsCalls(lms, STATE_UPDATE)).to.have.length(0);
    });

    it('never acts when the token belongs to someone else', async () => {
      const lms = makeLms({ login: () => Promise.resolve({ data: { access_token: jwt('f:fed-id:user-9') } }) });
      const { pool, summary } = await runWith([pendingRow()], lms, { resendEnabled: true });
      expect(lmsCalls(lms, 'content/state/read')).to.have.length(0);
      expect(lmsCalls(lms, STATE_UPDATE)).to.have.length(0);
      expect(summary.errors).to.equal(1);
      expect(sqlCalls(pool.query, 'SET last_error')[0].args[1][1]).to.include('not for this learner');
    });

    it("keeps Keycloak's reason when the login is refused", async () => {
      const refused = Object.assign(new Error('Request failed with status code 400'), {
        response: { status: 400, data: { error: 'unauthorized_client', error_description: 'Invalid client secret' } },
      });
      const { pool } = await runWith([pendingRow()], makeLms({ login: () => Promise.reject(refused) }));
      expect(sqlCalls(pool.query, 'SET last_error')[0].args[1][1])
        .to.equal('login refused: 400 unauthorized_client Invalid client secret');
    });

    it('fails attempts recorded without a login id, without logging in', async () => {
      const lms = makeLms();
      const { pool, summary } = await runWith([pendingRow({ login_id: null })], lms, { resendEnabled: true });
      expect(lms.called).to.equal(false);
      expect(sqlCalls(pool.query, "SET status = 'failed'")).to.have.length(1);
      expect([summary.failed, summary.errors]).to.deep.equal([1, 0]); // counted once
    });

    it("logs the learner's Keycloak session out after their attempts", async () => {
      const lms = makeLms();
      await runWith([pendingRow()], lms, { resendEnabled: true });
      const logout = lmsCalls(lms, 'openid-connect/logout');
      expect(logout).to.have.length(1);
      const form = new URLSearchParams(logout[0].args[0].data);
      expect([form.get('client_id'), form.get('refresh_token')]).to.deep.equal(['trampoline', 'refresh-login-1']);
    });

    it('logs out a session that turned out to be for someone else', async () => {
      const lms = makeLms({ login: () => Promise.resolve({ data: { access_token: jwt('f:fed-id:user-9'), refresh_token: 'r9' } }) });
      await runWith([pendingRow()], lms);
      const logout = lmsCalls(lms, 'openid-connect/logout');
      expect(logout).to.have.length(1);
      expect(new URLSearchParams(logout[0].args[0].data).get('refresh_token')).to.equal('r9');
    });

    it('makes one state/read call per user, course and batch', async () => {
      const lms = makeLms();
      await runWith([
        pendingRow(),
        pendingRow({ id: '8', attempt_id: 'attempt-2', content_id: 'do_2' }),
        pendingRow({ id: '9', attempt_id: 'attempt-3', user_id: 'user-2', login_id: 'login-2' }),
      ], lms);
      const reads = lmsCalls(lms, 'content/state/read');
      expect(reads).to.have.length(2);
      const firstUser = reads.find((call) => call.args[0].data.request.userId === 'user-1');
      expect(firstUser.args[0].data.request.contentIds).to.deep.equal(['do_1', 'do_2']);
    });

    it('releases the lock and closes its connection when the run throws', async () => {
      const pool = makePool({ query: { 'SELECT id': () => Promise.reject(new Error('db down')) } });
      const helper = await loadHelper(pool);
      expect(await helper.reconcile()).to.equal(null);
      const lockClientSql = pool.client.query.getCalls().map((call) => call.args[0]);
      expect(lockClientSql[lockClientSql.length - 1]).to.include('pg_advisory_unlock');
      expect(pool.client.end.callCount).to.equal(2); // ensureTable + reconcile
    });

    it('takes every pending row in a manual run (no minimum age, no re-check wait)', async () => {
      const { pool } = await runWith([], makeLms(), { manual: true });
      expect(sqlCalls(pool.query, 'SELECT id')[0].args[1]).to.deep.equal([0, 0, 500, 0]);
    });

    it('never gives up on an attempt in a manual run, even after the last re-send', async () => {
      const lms = makeLms();
      const { pool, summary } = await runWith([pendingRow({ resend_count: 2 })], lms, { resendEnabled: true, manual: true });
      expect(summary).to.include({ failed: 0, notScored: 1, resent: 0 });
      expect(sqlCalls(pool.query, "status = 'failed'")).to.have.length(0);
      expect(lmsCalls(lms, STATE_UPDATE)).to.have.length(0);
    });

    describe('check only', () => {
      it('marks a found score and leaves the rest untouched, without re-sending', async () => {
        const lms = makeLms({ scores: [{ attemptId: 'attempt-1', totalScore: 3, totalMaxScore: 5 }] });
        const { pool, summary } = await runWith([
          pendingRow(),
          pendingRow({ id: '8', attempt_id: 'attempt-2', resend_count: 2, created_at: '2020-01-01T00:00:00Z' }),
        ], lms, { resendEnabled: true, checkOnly: true });
        expect(summary).to.include({ scored: 1, notScored: 1, resent: 0, failed: 0 });
        expect(lmsCalls(lms, STATE_UPDATE)).to.have.length(0);
        // only the scored row is written
        const writes = pool.query.getCalls().filter((call) => call.args[0].trim().startsWith('UPDATE'));
        expect(writes).to.have.length(1);
        expect(writes[0].args[0]).to.include("status = 'scored'");
      });

      it('leaves rows untouched when the login fails', async () => {
        const lms = makeLms({ login: () => Promise.reject(new Error('down')) });
        const { pool, summary } = await runWith([pendingRow({ created_at: '2020-01-01T00:00:00Z' })], lms, { checkOnly: true });
        expect(summary).to.include({ errors: 1, failed: 0 });
        expect(pool.query.getCalls().filter((call) => call.args[0].trim().startsWith('UPDATE'))).to.have.length(0);
      });
    });
  });

  describe('admin API', () => {
    const res = () => {
      const r = { status: sinon.stub(), json: sinon.stub() };
      r.status.returns(r);
      return r;
    };

    it('lets only admins through', async () => {
      const helper = await loadHelper(makePool());
      for (const [roles, allowed] of [[['PUBLIC'], false], [undefined, false], [['PUBLIC', 'ORG_ADMIN'], false], [['PUBLIC', 'SYSTEM_ADMINISTRATION'], true]]) {
        const next = sinon.stub();
        const response = res();
        helper.requireAdmin({ session: { roles } }, response, next);
        expect(next.called).to.equal(allowed);
        expect(response.status.calledWith(403)).to.equal(!allowed);
      }
    });

    it('starts a manual check-only run and answers at once', async () => {
      const lms = makeLms();
      const pool = makePool({ query: { 'SELECT id': selectOnce([pendingRow()]) } });
      const helper = await loadHelper(pool, lms);
      const response = res();
      await helper.checkNow({ session: { userId: 'admin-1' } }, response);
      expect(response.status.calledWith(202)).to.equal(true);
      // wait for the background run to finish (lock connection closed: ensureTable + run)
      for (let i = 0; i < 100 && pool.client.end.callCount < 2; i += 1) {
        await flush();
      }
      expect(pool.client.end.callCount).to.equal(2);
      expect(sqlCalls(pool.query, 'SELECT id')[0].args[1]).to.deep.equal([0, 0, 500, 0]);
      expect(lmsCalls(lms, STATE_UPDATE)).to.have.length(0);
    });

    it('answers 409 when a run is already going', async () => {
      const helper = await loadHelper(makePool({ locked: false }));
      const response = res();
      await helper.reconcileNow({ session: { userId: 'admin-1' } }, response);
      expect(response.status.calledWith(409)).to.equal(true);
    });

    it('returns counts by status and the latest rows without a score', async () => {
      const pool = makePool({ query: {
        'GROUP BY status': { rows: [{ status: 'pending', n: 2 }, { status: 'scored', n: 3 }] },
        "status <> 'scored' ORDER BY": { rows: [{ attempt_id: 'attempt-1' }] },
      } });
      const helper = await loadHelper(pool);
      const response = res();
      await helper.summary({}, response);
      expect(response.json.firstCall.args[0]).to.deep.equal({ counts: { pending: 2, scored: 3 }, latestNotScored: [{ attempt_id: 'attempt-1' }] });
    });
  });
});
