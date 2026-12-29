const cron = require("node-cron");
const { syncLeaveWorkStatus } = require("../services/leaveWorkStatus.service");

// Moves staff On-Leave on the first day of their approved leave and back On-Site after the
// last day. Runs just after midnight; server.js also runs it once after the DB connects,
// so a restart catches up on any day the server was down.
async function runLeaveWorkStatus(now) {
  const { onLeave, returned } = await syncLeaveWorkStatus(now);
  if (onLeave || returned) {
    console.log(`[leave-status] ${onLeave} started leave, ${returned} back from leave`);
  }
  return { onLeave, returned };
}

// Guarded so importing the module in tests/CLI doesn't schedule.
if (process.env.NODE_ENV !== "test") {
  cron.schedule("5 0 * * *", () => {
    runLeaveWorkStatus().catch((e) => console.error("[leave-status] failed:", e.message));
  });
}

module.exports = { runLeaveWorkStatus };
