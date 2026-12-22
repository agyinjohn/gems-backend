const test = require('node:test');
const assert = require('node:assert');
const s = require('../src/services/sprintService');

const sprint = { start_date: '2026-03-02', end_date: '2026-03-06', status: 'active', committed_points: 10 };
const tasks = [
  { name: 'A', story_points: 3, status: 'done', completed_at: '2026-03-03T15:00:00Z' },
  { name: 'B', story_points: 5, status: 'done', completed_at: '2026-03-05T09:00:00Z' },
  { name: 'C', story_points: 2, status: 'in_progress' },
  { name: 'D', story_points: null, status: 'todo' },
];

test('burndown: ideal line from committed to nothing, actual up to today', () => {
  const b = s.burndown(sprint, tasks, new Date('2026-03-04T12:00:00Z'));
  assert.deepStrictEqual(b.days.map((d) => d.ideal), [10, 7.5, 5, 2.5, 0]);
  assert.deepStrictEqual(b.days.map((d) => d.remaining), [10, 7, 7, null, null]);
  assert.strictEqual(b.scope, 10);
});

test('a planned sprint draws only the ideal line, from what is in it', () => {
  const b = s.burndown({ ...sprint, status: 'planned', committed_points: 0 }, tasks);
  assert.strictEqual(b.committed, 10);
  assert.ok(b.days.every((d) => d.remaining === null));
});

test('a finished sprint reads back the line it kept', () => {
  const snap = s.snapshot(sprint, tasks, new Date('2026-03-06T18:00:00Z'));
  assert.deepStrictEqual(snap.map((d) => d.remaining), [10, 7, 7, 2, 2]);
  const b = s.burndown({ ...sprint, status: 'completed', burndown: snap }, []);
  assert.deepStrictEqual(b.days.map((d) => d.remaining), [10, 7, 7, 2, 2]);
});

test('a sprint ended early keeps days only up to the end', () => {
  assert.strictEqual(s.snapshot(sprint, tasks, new Date('2026-03-03T10:00:00Z')).length, 2);
});

test('velocity averages the last three finished sprints', () => {
  const v = s.velocity([
    { _id: 1, name: 'S1', status: 'completed', completed_at: '2026-01-01', completed_points: 4 },
    { _id: 2, name: 'S2', status: 'completed', completed_at: '2026-01-15', completed_points: 8 },
    { _id: 3, name: 'S3', status: 'completed', completed_at: '2026-02-01', completed_points: 10 },
    { _id: 4, name: 'S4', status: 'completed', completed_at: '2026-02-15', completed_points: 12 },
    { _id: 5, name: 'S5', status: 'active', completed_points: 0 },
  ]);
  assert.strictEqual(v.average, 10);
  assert.deepStrictEqual(v.recent.map((r) => r.name), ['S2', 'S3', 'S4']);
  assert.strictEqual(s.velocity([]).average, null);
});

test('release notes group finished work by kind and leave out the rest', () => {
  const n = s.releaseNotes({ name: 'v1.2' }, [
    { name: 'Online booking', type: 'feature', status: 'done' },
    { name: 'Crash on login', type: 'bug', status: 'done' },
    { name: 'Half-done thing', type: 'feature', status: 'in_progress' },
    { name: 'Upgrade server', type: 'chore', status: 'done' },
  ]);
  assert.strictEqual(n, 'v1.2\n\nNew:\n- Online booking\n\nFixed:\n- Crash on login\n\nBehind the scenes:\n- Upgrade server');
});
