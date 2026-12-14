const { Pool, Client } = require("pg");
const envHelper = require("../helpers/environmentVariablesHelper.js");
const poolConfig = {
  host: envHelper.elite_system_db_host,
  database: envHelper.elite_system_db_database,
  port: envHelper.elite_system_db_port,
};

if (envHelper.elite_system_db_username) {
  poolConfig.user = envHelper.elite_system_db_username;
}
if (envHelper.elite_system_db_password) {
  poolConfig.password = envHelper.elite_system_db_password;
}

const pool = new Pool(poolConfig);

// Small pool with timeouts for background work on every assessment save and
// the nightly job (assessmentAttemptHelper), so a slow database can never use
// up the connections the rest of the portal needs.
const attemptPool = new Pool({
  ...poolConfig,
  max: 5,
  connectionTimeoutMillis: 5000,
  statement_timeout: 10000,
});
// An idle client's error would otherwise be unhandled and exit the portal.
attemptPool.on("error", (error) => console.error("assessment attempt pool error", error.message));

// A separate connection (outside both pools) for holding a lock for a long
// time; ending it always frees the lock on the server.
const newLockClient = () => new Client({ ...poolConfig, connectionTimeoutMillis: 5000, statement_timeout: 30000 });

module.exports = {
  pool,
  attemptPool,
  newLockClient,
};
