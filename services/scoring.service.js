'use strict';

// Size weights as defined in the spec
const SIZE_WEIGHT = { S: 1, M: 3, L: 5 };
const DEFAULT_SCORE_BANDS = [
  { name: 'Needs Improvement', min: 0 },
  { name: 'Satisfactory',      min: 65 },
  { name: 'Outstanding',       min: 85 },
];

/**
 * Count calendar days between two dates, rounded up. Never below 0.
 */
function calendarDays(from, to) {
  if (!from || !to) return 0;
  const ms = new Date(to).getTime() - new Date(from).getTime();
  if (ms <= 0) return 0;
  return Math.ceil(ms / (1000 * 60 * 60 * 24));
}

/**
 * Sum approved blocker days that overlap [windowStart, windowEnd].
 * Resolved blockers count up to resolvedAt; unresolved count up to windowEnd.
 */
function approvedBlockerDays(blockers = [], windowStart, windowEnd) {
  let total = 0;
  for (const b of blockers) {
    if (b.status !== 'approved') continue;
    const start = new Date(Math.max(new Date(b.flaggedAt), new Date(windowStart)));
    const end = new Date(Math.min(
      b.resolvedAt ? new Date(b.resolvedAt) : new Date(windowEnd),
      new Date(windowEnd)
    ));
    if (end > start) {
      total += calendarDays(start, end);
    }
  }
  return total;
}

/**
 * Sum approved leave days that overlap [windowStart, windowEnd].
 * Leave items: { startDate, endDate, status }
 */
function approvedLeaveDays(leave = [], windowStart, windowEnd) {
  let total = 0;
  for (const l of leave) {
    if (l.status !== 'Approved') continue;
    const start = new Date(Math.max(new Date(l.startDate), new Date(windowStart)));
    const end = new Date(Math.min(new Date(l.endDate), new Date(windowEnd)));
    if (end > start) {
      total += calendarDays(start, end);
    }
  }
  return total;
}

/**
 * Compute late days for a task.
 *
 * task.submittedAt  — when the work was submitted
 * task.dueDate      — original due date (never overwritten)
 * task.extension    — { requestedDue, status } — approved extension overrides effective due date
 * blockers          — array of blocker sub-docs from the task
 * leave             — array of LeaveRequest docs for the assignee
 *
 * Returns 0 if submitted on time.
 */
function lateDays(task, { blockers = [], leave = [] } = {}) {
  const submitted = task.submittedAt ? new Date(task.submittedAt) : null;
  if (!submitted) return 0;

  const effectiveDue = (task.extension && task.extension.status === 'approved' && task.extension.requestedDue)
    ? new Date(task.extension.requestedDue)
    : new Date(task.dueDate);

  if (submitted <= effectiveDue) return 0;

  const rawLate = calendarDays(effectiveDue, submitted);

  const blockerDays = approvedBlockerDays(blockers, effectiveDue, submitted);
  const leaveDays   = approvedLeaveDays(leave, effectiveDue, submitted);

  return Math.max(0, rawLate - blockerDays - leaveDays);
}

/**
 * Compute a 0–100 score for one accepted task.
 * Returns { quality, timeliness, lateDays, total }
 */
function taskScore(task, { blockers = [], leave = [] } = {}) {
  const rating  = task.review && task.review.rating ? task.review.rating : 0;
  const reopens = task.reopenCount || 0;

  const quality = rating * 20; // 1–5 → 20–100

  const late = lateDays(task, { blockers, leave });
  let timeliness;
  if (late === 0)     timeliness = 100;
  else if (late <= 2) timeliness = 70;
  else                timeliness = 40;

  const total = Math.max(0, 0.6 * quality + 0.4 * timeliness - 5 * reopens);

  return { quality, timeliness, lateDays: late, total };
}

/**
 * Size-weighted average task score for one person in one cycle.
 * Returns null when fewer than minTasks accepted non-legacy tasks exist.
 */
function taskComponent(tasks = [], minTasks = 3) {
  const eligible = tasks.filter(t => !t.legacy && t.score && t.score.total != null);
  if (eligible.length < minTasks) return null;

  let weightedSum = 0;
  let totalWeight = 0;
  for (const t of eligible) {
    const w = SIZE_WEIGHT[t.size] || SIZE_WEIGHT.M;
    weightedSum += t.score.total * w;
    totalWeight += w;
  }
  return totalWeight > 0 ? weightedSum / totalWeight : null;
}

/**
 * Score a single role KPI metric 0–100.
 * direction: 'higher' (more is better) or 'lower' (less is better)
 */
function roleKpiScore(value, target, direction) {
  if (value == null || target == null) return 0;
  if (target === 0) {
    // Zero is a valid lower-is-better target (for example, incident count).
    return direction === 'lower' && Number(value) === 0 ? 100 : 0;
  }
  if (direction === 'lower') {
    return Math.max(0, Math.min(100, (target / value) * 100));
  }
  return Math.max(0, Math.min(100, (value / target) * 100));
}

/**
 * Weighted scorecard. Components with null score are excluded and
 * remaining weights scale up proportionally.
 * Returns null when every component has a null score.
 */
function scorecard(components = []) {
  const present = components.filter(c => c.score != null);
  if (present.length === 0) return null;

  const totalWeight = present.reduce((s, c) => s + c.weight, 0);
  if (totalWeight === 0) return null;

  return present.reduce((s, c) => s + c.weight * c.score, 0) / totalWeight;
}

/**
 * Map a numeric score to the highest matching band name.
 * bands: [{ name|label, min }] — e.g. [{ name: 'Exceeds', min: 85 }, ...]
 */
function band(score, bands = DEFAULT_SCORE_BANDS) {
  if (score == null) return null;
  const usableBands = bands && bands.length ? bands : DEFAULT_SCORE_BANDS;
  const sorted = [...usableBands].sort((a, b) => b.min - a.min);
  for (const b of sorted) {
    if (score >= b.min) return b.name || b.label;
  }
  return null;
}

module.exports = {
  lateDays,
  taskScore,
  taskComponent,
  roleKpiScore,
  scorecard,
  band,
  DEFAULT_SCORE_BANDS,
  _calendarDays: calendarDays,
  _approvedBlockerDays: approvedBlockerDays,
  _approvedLeaveDays: approvedLeaveDays,
};
