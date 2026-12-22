/**
 * "This can't start until that is finished" between tasks on one project.
 *
 * Dates are calendar days (stored as midnight UTC). A task that waits for
 * another may start the day after the other is due at the earliest; starting
 * on or before that day is a clash. A task with no start date is read as
 * starting on its due date, and one with neither has nothing to clash with.
 *
 * Kept free of the database so the rules can be tested on their own.
 */

const DAY = 86400000;
const key = (d) => (d ? new Date(d).toISOString().slice(0, 10) : null);
const id = (v) => String(v?._id || v);
const startOf = (t) => key(t.start_date) || key(t.due_date);
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY);

/**
 * Every link where the later task is planned to start before the earlier one
 * is due to finish. Finished work clashes with nothing: what it was waiting
 * for no longer matters.
 */
function findIssues(tasks) {
  const byId = new Map(tasks.map((t) => [id(t), t]));
  const issues = [];
  for (const t of tasks) {
    if (t.status === 'done') continue;
    const start = startOf(t);
    for (const p of t.depends_on || []) {
      const before = byId.get(id(p));
      if (!before || before.status === 'done') continue;
      const due = key(before.due_date);
      if (!start || !due || start > due) continue;
      issues.push({
        task_id: id(t), task_name: t.name,
        waits_for_id: id(before), waits_for_name: before.name,
        // How many days later the task would have to start.
        days_short: daysBetween(start, due) + 1,
      });
    }
  }
  return issues;
}

/** Whether making `taskId` wait for `deps` would close a loop. */
function wouldLoop(tasks, taskId, deps) {
  const waitsFor = new Map(tasks.map((t) => [id(t), (t.depends_on || []).map(id)]));
  waitsFor.set(String(taskId), deps.map(String));
  // Walk back from each new dependency; reaching the task itself is a loop.
  const seen = new Set();
  const stack = [...deps.map(String)];
  while (stack.length) {
    const cur = stack.pop();
    if (cur === String(taskId)) return true;
    if (seen.has(cur)) continue;
    seen.add(cur);
    stack.push(...(waitsFor.get(cur) || []));
  }
  return false;
}

/**
 * Push back everything that waits (directly or through others) on `fromId`,
 * just far enough that nothing starts before what it waits for is due. Each
 * task keeps its length. Finished tasks don't move, and nothing is pulled
 * earlier. Returns the moves: { id, name, start_date, due_date, days }.
 */
function planShift(tasks, fromId) {
  const live = new Map(tasks.map((t) => [id(t), { ...t, start: key(t.start_date), due: key(t.due_date) }]));
  const waiters = new Map();
  for (const t of live.values()) {
    for (const p of t.depends_on || []) {
      if (!waiters.has(id(p))) waiters.set(id(p), []);
      waiters.get(id(p)).push(id(t));
    }
  }
  const moved = new Map();
  const queue = [String(fromId)];
  let guard = tasks.length * tasks.length + 10;
  while (queue.length && guard-- > 0) {
    const cur = live.get(queue.shift());
    if (!cur?.due) continue;
    for (const wid of waiters.get(id(cur)) || []) {
      const w = live.get(wid);
      if (!w || w.status === 'done') continue;
      const start = w.start || w.due;
      if (!start) continue;
      const earliest = new Date(Date.parse(`${cur.due}T00:00:00Z`) + DAY).toISOString().slice(0, 10);
      if (start >= earliest) continue;
      const days = daysBetween(start, earliest);
      const shift = (d) => (d ? new Date(Date.parse(`${d}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10) : null);
      w.start = shift(w.start);
      w.due = shift(w.due);
      const prev = moved.get(wid);
      moved.set(wid, { id: wid, name: w.name, start_date: w.start, due_date: w.due, days: (prev?.days || 0) + days });
      queue.push(wid);
    }
  }
  return [...moved.values()];
}

module.exports = { findIssues, wouldLoop, planShift, dayKey: key };
