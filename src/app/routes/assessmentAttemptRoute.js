const proxyUtils = require("../proxy/proxyUtils.js");
const assessmentAttemptHelper = require("../helpers/assessmentAttemptHelper.js");

// Admin-only: run the assessment attempt job now, and see the table's state.
module.exports = function (app) {
  const adminOnly = [proxyUtils.verifyToken(), assessmentAttemptHelper.requireAdmin];
  app.post("/assessment-attempts/v1/check", adminOnly, assessmentAttemptHelper.checkNow);
  app.post("/assessment-attempts/v1/reconcile", adminOnly, assessmentAttemptHelper.reconcileNow);
  app.get("/assessment-attempts/v1/summary", adminOnly, assessmentAttemptHelper.summary);
};
