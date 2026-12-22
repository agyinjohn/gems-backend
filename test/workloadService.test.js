const test = require('node:test');
const assert = require('node:assert');
const w = require('../src/services/workloadService');

// Wednesday 4 March 2026.
const today = '2026-03-04';

test('the week starts on Monday', () => {
  assert.strictEqual(w.dayKey(w.mondayOf('2026-03-04')), '2026-03-02');
  assert.strictEqual(w.dayKey(w.mondayOf('2026-03-08')), '2026-03-02');
  assert.strictEqual(w.dayKey(w.mondayOf('2026-03-09')), '2026-03-09');
});

test('hours spread over working days from today to the due date', () => {
  // Wed 4 to Tue 10: Wed Thu Fri this week, Mon Tue next = 5 days of 2h.
  assert.deepStrictEqual(w.spread({ due_date: '2026-03-10' }, 10, today), { '2026-03-02': 6, '2026-03-09': 4 });
});

test('a later start is respected', () => {
  assert.deepStrictEqual(w.spread({ start_date: '2026-03-09', due_date: '2026-03-13' }, 10, today), { '2026-03-09': 10 });
});

test('overdue work lands this week; undated work is unscheduled', () => {
  assert.deepStrictEqual(w.spread({ due_date: '2026-02-20' }, 6, today), { '2026-03-02': 6 });
  assert.deepStrictEqual(w.spread({}, 6, today), { unscheduled: 6 });
  assert.deepStrictEqual(w.spread({ due_date: '2026-03-10' }, 0, today), {});
});

test('work due on a weekend falls on the Friday before', () => {
  assert.deepStrictEqual(w.spread({ start_date: '2026-03-07', due_date: '2026-03-08' }, 4, today), { '2026-03-02': 4 });
});

test('hours already booked come off the estimate', () => {
  assert.strictEqual(w.remaining({ estimate_hours: 10 }, 4), 6);
  assert.strictEqual(w.remaining({ estimate_hours: 10 }, 14), 0);
  assert.strictEqual(w.remaining({}, 0), 0);
});

test('approved leave comes off capacity', () => {
  assert.strictEqual(w.capacity('2026-03-02', 8), 40);
  assert.strictEqual(w.capacity('2026-03-02', 8, [{ start_date: '2026-03-05', end_date: '2026-03-10' }]), 24);
  // From Wednesday on, only Wednesday to Friday are left.
  assert.strictEqual(w.capacity('2026-03-02', 8, [], '2026-03-04'), 24);
  assert.strictEqual(w.capacity('2026-03-09', 8, [], '2026-03-04'), 40);
});

test('the grid adds up per person and week', () => {
  const rows = w.grid({
    people: [{ _id: 'a', name: 'Ama' }, { _id: 'k', name: 'Kwesi' }],
    tasks: [
      { _id: 't1', name: 'Form', assignee_id: 'a', estimate_hours: 30, due_date: '2026-03-06', project: { code: 'P1' } },
      { _id: 't2', name: 'API', assignee_id: 'a', estimate_hours: 20, due_date: '2026-03-13', start_date: '2026-03-09', project: { code: 'P2' } },
      { _id: 't3', name: 'Docs', assignee_id: 'a', estimate_hours: 5 },
      { _id: 't4', name: 'Tests', assignee_id: 'a' },
    ],
    booked: new Map([['t1', 6]]),
    logs: [{ employee_id: 'a', work_date: '2026-03-03', hours: 7 }],
    leave: new Map([['k', [{ start_date: '2026-03-02', end_date: '2026-03-06' }]]]),
    weeks: ['2026-03-02', '2026-03-09'],
    hoursPerDay: 8,
    today,
  });
  const [ama, kwesi] = rows;
  assert.deepStrictEqual(ama.weeks.map((x) => [x.planned, x.capacity, x.load_pct, x.booked]), [[24, 24, 100, 7], [20, 40, 50, 0]]);
  assert.strictEqual(ama.unscheduled_hours, 5);
  assert.strictEqual(ama.no_estimate, 1);
  assert.strictEqual(ama.weeks[0].tasks[0].name, 'Form');
  assert.strictEqual(kwesi.weeks[0].capacity, 0);
});
