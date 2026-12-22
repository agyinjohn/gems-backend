/**
 * Who has how much project work in which week, kept free of the database so
 * it can be tested on its own.
 *
 * A task's hours still to do (its estimate less the hours already booked on
 * it) are spread evenly over the working days, Monday to Friday, from its
 * start to its due date. Work with no due date can't be placed in a week and
 * is counted as unscheduled; work already overdue lands in the current week,
 * since that is when it now has to happen.
 */
const DAY = 86400000;
const round1 = (n) => Math.round((Number(n) || 0) * 10) / 10;
const dayKey = (d) => new Date(d).toISOString().slice(0, 10);
const utc = (s) => new Date(`${dayKey(s)}T00:00:00Z`);
const isWeekday = (d) => { const w = d.getUTCDay(); return w !== 0 && w !== 6; };

/** Monday of the week holding this day. */
function mondayOf(d) {
  const x = utc(d);
  return new Date(x.getTime() - ((x.getUTCDay() + 6) % 7) * DAY);
}

/** Working days from a to b inclusive. */
function workdays(a, b) {
  const out = [];
  for (let t = utc(a).getTime(); t <= utc(b).getTime() && out.length < 800; t += DAY) {
    const d = new Date(t);
    if (isWeekday(d)) out.push(dayKey(d));
  }
  return out;
}

/** Hours left on a task. */
const remaining = (task, booked = 0) => Math.max(0, (Number(task.estimate_hours) || 0) - (Number(booked) || 0));

/**
 * Where a task's remaining hours fall, as { 'YYYY-MM-DD' (Monday): hours }, or
 * { unscheduled: hours } when it has no due date.
 */
function spread(task, hours, today) {
  if (!(hours > 0)) return {};
  if (!task.due_date) return { unscheduled: round1(hours) };
  const now = utc(today);
  const due = utc(task.due_date);
  if (due < now) return { [dayKey(mondayOf(now))]: round1(hours) };
  const from = task.start_date && utc(task.start_date) > now ? utc(task.start_date) : now;
  let days = workdays(from, due);
  // Due on a weekend, or a one-day task on a Saturday: the Friday before.
  if (!days.length) days = [dayKey(new Date(due.getTime() - ((due.getUTCDay() + 1) % 7) * DAY))];
  const each = hours / days.length;
  const out = {};
  for (const d of days) {
    const wk = dayKey(mondayOf(d));
    out[wk] = (out[wk] || 0) + each;
  }
  for (const k of Object.keys(out)) out[k] = round1(out[k]);
  return out;
}

/**
 * Working hours a person has in a week, less approved leave on weekdays. In
 * the current week only the days from today on count, like the planned work.
 */
function capacity(weekStart, hoursPerDay, leave = [], today = null) {
  const start = today && dayKey(today) > dayKey(weekStart) ? today : weekStart;
  const days = workdays(start, new Date(utc(weekStart).getTime() + 4 * DAY));
  const off = days.filter((d) => leave.some((l) => d >= dayKey(l.start_date) && d <= dayKey(l.end_date))).length;
  return round1((days.length - off) * hoursPerDay);
}

/**
 * The grid: for each person, each week's planned hours, capacity, and what
 * they booked, plus unscheduled hours and tasks with no estimate.
 *
 * tasks: open tasks with assignee_id, estimate_hours, start_date, due_date, project
 * booked: Map task id -> hours booked so far on it
 * logs: [{ employee_id, work_date, hours }] in the window, for actual hours
 * leave: Map employee id -> [{ start_date, end_date }]
 */
function grid({ people, tasks, booked, logs, leave, weeks, hoursPerDay, today }) {
  const weekKeys = weeks.map(dayKey);
  return people.map((p) => {
    const id = String(p._id);
    const mine = tasks.filter((t) => String(t.assignee_id) === id);
    const byWeek = Object.fromEntries(weekKeys.map((w) => [w, { planned: 0, tasks: [] }]));
    let unscheduled = 0;
    for (const t of mine) {
      const left = remaining(t, booked.get(String(t._id)));
      const parts = spread(t, left, today);
      if (parts.unscheduled) unscheduled += parts.unscheduled;
      for (const [wk, h] of Object.entries(parts)) {
        if (!byWeek[wk]) continue;
        byWeek[wk].planned += h;
        byWeek[wk].tasks.push({ id: String(t._id), name: t.name, hours: h, project: t.project });
      }
    }
    const away = leave.get(id) || [];
    return {
      employee: { id, name: p.name, job_title: p.job_title || '' },
      weeks: weekKeys.map((wk) => {
        const end = dayKey(new Date(utc(wk).getTime() + 6 * DAY));
        const cap = capacity(wk, hoursPerDay, away, today);
        const planned = round1(byWeek[wk].planned);
        return {
          week_start: wk,
          planned,
          capacity: cap,
          load_pct: cap > 0 ? Math.round((planned / cap) * 100) : (planned > 0 ? 999 : 0),
          booked: round1(logs.filter((l) => String(l.employee_id) === id && dayKey(l.work_date) >= wk && dayKey(l.work_date) <= end)
            .reduce((s, l) => s + (l.hours || 0), 0)),
          tasks: byWeek[wk].tasks.sort((a, b) => b.hours - a.hours),
        };
      }),
      unscheduled_hours: round1(unscheduled),
      no_estimate: mine.filter((t) => !(Number(t.estimate_hours) > 0)).length,
      open_tasks: mine.length,
    };
  });
}

module.exports = { mondayOf, workdays, remaining, spread, capacity, grid, dayKey };
