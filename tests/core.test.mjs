import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeData, nextDay, closeStale, parseNum, hint, toCsv, utf8ToB64, b64ToUtf8, lastEntry, DEFAULT_PLAN } from '../core.js';

const s = (id, date, day, updatedAt, extra = {}) => ({ id, date, day, startedAt: updatedAt, finishedAt: updatedAt + 1, updatedAt, entries: {}, ...extra });

test('a fresh device never wipes sessions saved on the server', () => {
  const remote = { version: 1, plan: null, sessions: [s('a', '2026-12-01', 'A', 1), s('b', '2026-12-03', 'B', 2)] };
  const merged = mergeData({ version: 1, plan: null, sessions: [] }, remote);
  assert.deepEqual(merged.sessions.map((x) => x.id), ['a', 'b']);
});

test('sessions logged on two devices both survive a sync', () => {
  const merged = mergeData({ sessions: [s('phone', '2026-12-02', 'A', 5)] }, { sessions: [s('laptop', '2026-12-01', 'C', 3)] });
  assert.deepEqual(merged.sessions.map((x) => x.id).sort(), ['laptop', 'phone']);
});

test('the newer edit of the same session wins', () => {
  const older = s('x', '2026-12-01', 'A', 1, { note: 'old' });
  const newer = s('x', '2026-12-01', 'A', 9, { note: 'new' });
  assert.equal(mergeData({ sessions: [older] }, { sessions: [newer] }).sessions[0].note, 'new');
  assert.equal(mergeData({ sessions: [newer] }, { sessions: [older] }).sessions[0].note, 'new');
});

test('a delete on one device reaches the other', () => {
  const kept = s('x', '2026-12-01', 'A', 1);
  const deleted = { ...kept, deleted: true, updatedAt: 2 };
  assert.equal(mergeData({ sessions: [kept] }, { sessions: [deleted] }).sessions[0].deleted, true);
});

test('a plan edited on the server is not undone by an older copy on the phone', () => {
  const merged = mergeData({ plan: { updatedAt: 1, x: 'old' } }, { plan: { updatedAt: 2, x: 'new' } });
  assert.equal(merged.plan.x, 'new');
});

test('the next day follows the rotation after the last finished session', () => {
  assert.equal(nextDay({ sessions: [] }, DEFAULT_PLAN), 'A');
  assert.equal(nextDay({ sessions: [s('1', '2026-12-01', 'A', 1)] }, DEFAULT_PLAN), 'B');
  assert.equal(nextDay({ sessions: [s('1', '2026-12-01', 'A', 1), s('2', '2026-12-03', 'C', 2)] }, DEFAULT_PLAN), 'A');
});

test('a workout left open on an earlier day is never reopened as today\'s', () => {
  const H = 3600000;
  const open = { id: 'o', date: '2026-12-01', day: 'A', startedAt: 0, finishedAt: null, updatedAt: H, entries: { 'chest-press': { sets: [{ w: 45, r: 9 }] } } };
  const data = { sessions: [open] };
  assert.equal(closeStale(data, 2 * H), false, 'a workout in progress stays open');
  assert.equal(closeStale(data, 2 * 24 * H), true);
  assert.equal(open.finishedAt, H, 'closed at its last edit');
  assert.equal(nextDay(data, DEFAULT_PLAN), 'B', 'the rotation moves on');
});

test('an abandoned workout with nothing logged disappears instead of counting', () => {
  const empty = { id: 'e', date: '2026-12-01', day: 'A', startedAt: 0, finishedAt: null, updatedAt: 0, entries: {} };
  const data = { sessions: [empty] };
  closeStale(data, 48 * 3600000);
  assert.equal(empty.deleted, true);
  assert.equal(nextDay(data, DEFAULT_PLAN), 'A');
});

test('weights typed with a comma are read like a dot', () => {
  assert.equal(parseNum('22,5'), 22.5);
  assert.equal(parseNum('22.5'), 22.5);
  assert.equal(parseNum(''), null);
});

const press = DEFAULT_PLAN.days.A.exercises[0]; // 3 x 8-12
const last = (sets) => ({ entry: { sets } });

test('the hint says add weight only when every set reached the top of the range', () => {
  assert.match(hint(press, last([{ w: 45, r: 12 }, { w: 45, r: 12 }, { w: 45, r: 12 }])), /add/);
  assert.doesNotMatch(hint(press, last([{ w: 45, r: 12 }, { w: 45, r: 12 }, { w: 45, r: 11 }])), /add/);
});

test('the hint says drop a step when the first set fell under the range, not a later one', () => {
  assert.match(hint(press, last([{ w: 45, r: 7 }, { w: 45, r: 6 }, { w: 45, r: 6 }])), /drop/);
  assert.doesNotMatch(hint(press, last([{ w: 45, r: 9 }, { w: 45, r: 9 }, { w: 45, r: 7 }])), /drop/);
});

test('last time ignores deleted and empty sessions', () => {
  const data = { sessions: [
    s('1', '2026-12-01', 'A', 1, { entries: { 'chest-press': { sets: [{ w: 45, r: 9 }] } } }),
    s('2', '2026-12-05', 'A', 2, { deleted: true, entries: { 'chest-press': { sets: [{ w: 99, r: 9 }] } } }),
    s('3', '2026-12-08', 'A', 3, { entries: { 'chest-press': { sets: [{ w: 50, r: null }] } } }),
  ] };
  assert.equal(lastEntry(data, 'chest-press', 'none').session.id, '1');
});

test('the CSV export has one row per logged set and quotes notes with commas', () => {
  const data = { sessions: [s('1', '2026-12-01', 'A', 1, { finishedAt: 1 + 50 * 60000, entries: { 'chest-press': { name: 'Machine Chest Press', note: 'seat 3, handles low', sets: [{ w: 45, r: 9, rir: 2 }, { w: 45, r: 8, rir: 1 }] } } })] };
  const lines = toCsv(data, DEFAULT_PLAN).trim().split('\n');
  assert.equal(lines.length, 3);
  assert.equal(lines[1], '2026-12-01,A,Machine Chest Press,1,45,9,2,"seat 3, handles low",,50');
});

test('a session added afterwards without times exports no made-up duration', () => {
  const data = { sessions: [s('1', '2026-12-03', 'A', 5, { finishedAt: 5, entries: { curl: { name: 'Biceps Curl', sets: [{ w: 18, r: 9, rir: null }] } } })] };
  assert.ok(toCsv(data, DEFAULT_PLAN).trim().split('\n')[1].endsWith(',,'));
});

test('text with non-English characters survives the trip to GitHub and back', () => {
  const text = JSON.stringify({ note: 'kwark – 22,5 kg ✓' });
  assert.equal(b64ToUtf8(utf8ToB64(text)), text);
});
