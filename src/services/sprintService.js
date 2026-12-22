/**
 * Sprint arithmetic, kept free of the database so it can be tested on its own.
 *
 * Points left on a day are the points of the sprint's tasks not finished by
 * the end of that day. Unestimated tasks count as nothing, so a team that
 * doesn't size its work sees counts instead of a misleading line.
 */
const DAY = 86400000;
const round1 = (n) => Math.round((Number(n) || 0) * 10) / 10;
const dayKey = (d) => new Date(d).toISOString().slice(0, 10);
const endOfDay = (key) => new Date(`${key}T23:59:59.999Z`);

/** Every calendar day from start to end, inclusive. At most a year. */
function daysBetween(start, end) {
  const out = [];
  let t = new Date(`${dayKey(start)}T00:00:00Z`).getTime();
  const last = new Date(`${dayKey(end)}T00:00:00Z`).getTime();
  while (t <= last && out.length < 366) { out.push(dayKey(t)); t += DAY; }
  return out;
}

const points = (tasks) => round1(tasks.reduce((s, t) => s + (Number(t.story_points) || 0), 0));

/** Points not done by the end of a day. */
function remainingOn(tasks, key) {
  const cut = endOfDay(key);
  return points(tasks.filter((t) => !(t.status === 'done' && t.completed_at && new Date(t.completed_at) <= cut)));
}

/**
 * The burndown for a sprint: each day with the ideal line (straight from what
 * was committed down to nothing on the last day) and, up to today, what was
 * actually left. A finished sprint reads back the line it kept.
 */
function burndown(sprint, tasks, now = new Date()) {
  const days = daysBetween(sprint.start_date, sprint.end_date);
  const total = points(tasks);
  const start = sprint.status === 'planned' ? total : (sprint.committed_points || total);
  const kept = new Map((sprint.burndown || []).map((b) => [b.day, b.remaining]));
  const today = dayKey(now);
  const n = Math.max(days.length - 1, 1);
  return {
    committed: start,
    scope: sprint.status === 'completed' ? start : total,
    days: days.map((day, i) => {
      let remaining = null;
      if (sprint.status === 'completed') remaining = kept.has(day) ? kept.get(day) : null;
      else if (sprint.status === 'active' && day <= today) remaining = remainingOn(tasks, day);
      return { day, ideal: round1(start - (start * i) / n), remaining };
    }),
  };
}

/** The line to keep when a sprint ends: every day up to the day it ended. */
function snapshot(sprint, tasks, now = new Date()) {
  const last = dayKey(now) < dayKey(sprint.end_date) ? dayKey(now) : dayKey(sprint.end_date);
  return daysBetween(sprint.start_date, last).map((day) => ({ day, remaining: remainingOn(tasks, day) }));
}

/** Average points done over the last few finished sprints. */
function velocity(sprints, count = 3) {
  const done = sprints.filter((s) => s.status === 'completed')
    .sort((a, b) => new Date(b.completed_at || b.end_date) - new Date(a.completed_at || a.end_date))
    .slice(0, count);
  return {
    average: done.length ? round1(done.reduce((s, x) => s + (x.completed_points || 0), 0) / done.length) : null,
    recent: done.reverse().map((s) => ({ id: String(s._id), name: s.name, committed: s.committed_points || 0, completed: s.completed_points || 0 })),
  };
}

const NOTE_GROUPS = [
  ['feature', 'New'],
  ['bug', 'Fixed'],
  ['task', 'Changed'],
  ['chore', 'Behind the scenes'],
];

/** Release notes from the finished work in it, grouped by kind. */
function releaseNotes(release, tasks) {
  const done = tasks.filter((t) => t.status === 'done');
  const lines = [`${release.name}${release.description ? ` — ${release.description}` : ''}`];
  for (const [type, heading] of NOTE_GROUPS) {
    const list = done.filter((t) => (t.type || 'task') === type);
    if (!list.length) continue;
    lines.push('', `${heading}:`, ...list.map((t) => `- ${t.name}`));
  }
  if (!done.length) lines.push('', 'No finished work recorded in this release.');
  return lines.join('\n');
}

module.exports = { daysBetween, points, remainingOn, burndown, snapshot, velocity, releaseNotes, dayKey };
