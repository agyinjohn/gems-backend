const test = require('node:test');
const assert = require('node:assert');
const { findIssues, wouldLoop, planShift } = require('../src/services/taskDependencies');

const d = (s) => new Date(`${s}T00:00:00Z`);
const T = (id, extra = {}) => ({ _id: id, name: id.toUpperCase(), status: 'todo', depends_on: [], ...extra });

test('a task starting the day after what it waits for is fine; on the same day it clashes', () => {
  const a = T('a', { start_date: d('2026-01-01'), due_date: d('2026-01-05') });
  const ok = T('b', { start_date: d('2026-01-06'), due_date: d('2026-01-08'), depends_on: ['a'] });
  const bad = T('c', { start_date: d('2026-01-05'), due_date: d('2026-01-08'), depends_on: ['a'] });
  const issues = findIssues([a, ok, bad]);
  assert.strictEqual(issues.length, 1);
  assert.strictEqual(issues[0].task_id, 'c');
  assert.strictEqual(issues[0].days_short, 1);
});

test('no start date reads as starting on the due date; finished work clashes with nothing', () => {
  const a = T('a', { due_date: d('2026-01-10') });
  const b = T('b', { due_date: d('2026-01-08'), depends_on: ['a'] });
  assert.strictEqual(findIssues([a, b])[0].days_short, 3);
  assert.strictEqual(findIssues([{ ...a, status: 'done' }, b]).length, 0);
  assert.strictEqual(findIssues([a, { ...b, status: 'done' }]).length, 0);
  assert.strictEqual(findIssues([a, T('c', { depends_on: ['a'] })]).length, 0, 'undated: nothing to clash with');
});

test('loops are found, direct and through others', () => {
  const tasks = [T('a'), T('b', { depends_on: ['a'] }), T('c', { depends_on: ['b'] })];
  assert.strictEqual(wouldLoop(tasks, 'a', ['c']), true);
  assert.strictEqual(wouldLoop(tasks, 'a', ['a']), true);
  assert.strictEqual(wouldLoop(tasks, 'c', ['a']), false);
});

test('pushing back keeps each task\'s length, follows the chain and never pulls earlier', () => {
  const tasks = [
    T('a', { start_date: d('2026-01-01'), due_date: d('2026-01-10') }),
    T('b', { start_date: d('2026-01-08'), due_date: d('2026-01-12'), depends_on: ['a'] }),
    T('c', { start_date: d('2026-01-13'), due_date: d('2026-01-13'), depends_on: ['b'] }),
    T('e', { start_date: d('2026-02-01'), due_date: d('2026-02-03'), depends_on: ['a'] }),
    T('f', { start_date: d('2026-01-02'), due_date: d('2026-01-03'), depends_on: ['a'], status: 'done' }),
  ];
  const moves = Object.fromEntries(planShift(tasks, 'a').map((m) => [m.id, m]));
  assert.deepStrictEqual([moves.b.start_date, moves.b.due_date, moves.b.days], ['2026-01-11', '2026-01-15', 3]);
  assert.deepStrictEqual([moves.c.start_date, moves.c.due_date], ['2026-01-16', '2026-01-16']);
  assert.ok(!moves.e, 'already late enough');
  assert.ok(!moves.f, 'finished work stays put');
});
