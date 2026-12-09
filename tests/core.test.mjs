import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mergeData, nextDay, closeStale, parseNum, advice, stepFor, toCsv, utf8ToB64, b64ToUtf8, lastEntry, DEFAULT_PLAN,
  doneSets, settleDrafts, setLook, rowView, suggestSet, firstOpenSet, nextOpenExercise, sessionProgress, restSeconds, clock, exerciseHistory,
  loadOf, entryLoad, loadLabel, nextLoad, sessionExercises, knownExercises, findExercises, sameExercise, newExerciseId, takenIds,
  addToPlan, removeFromPlan, setPlanLoad, isEmptyEntry, planStamp,
  swapOptions, swapExercise,
} from '../core.js';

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
const hint = (ex, l) => advice(ex, l, 2.5).text;
const reps = (w, ...rs) => rs.map((r) => ({ w, r }));

test('the hint says add weight once the first set reached the top of the range and the later ones came close', () => {
  assert.match(hint(press, last(reps(45, press.max, press.max, press.max))), /add a step/);
  assert.match(hint(press, last(reps(45, press.max, press.max - 1, press.max - 1))), /add a step/);
  assert.doesNotMatch(hint(press, last(reps(45, press.max - 1, press.max - 1, press.max - 1))), /add a step/);
  assert.doesNotMatch(hint(press, last(reps(45, press.max, press.max, press.min))), /add a step/);
});

test('the hint says drop a step when the first set fell under the range, not when a later one just missed it', () => {
  assert.match(hint(press, last([{ w: 45, r: 7 }, { w: 45, r: 6 }, { w: 45, r: 6 }])), /drop/);
  assert.doesNotMatch(hint(press, last([{ w: 45, r: 9 }, { w: 45, r: 9 }, { w: 45, r: 7 }])), /drop/);
});

test('the hint says drop a step when a later set fell far under the range', () => {
  assert.match(hint(press, last(reps(45, press.min + 1, press.min - 4))), /drop/);
});

test('a set stopped early with reps left is not a reason to drop the weight', () => {
  assert.doesNotMatch(hint(press, last([{ w: 45, r: press.min - 1, rir: 3 }, { w: 45, r: press.min, rir: 2 }])), /drop/);
});

test('a drop set at the end changes nothing about the advice', () => {
  for (const rs of [[12, 12, 12], [9, 9, 8], [6, 5, 5]]) {
    assert.deepEqual(advice(press, last([...reps(45, ...rs), { w: 30, r: 5 }]), 2.5), advice(press, last(reps(45, ...rs)), 2.5));
  }
});

test('on a day with two sets, a third set done on another day does not hold the weight back', () => {
  const two = { ...press, sets: 2 };
  assert.deepEqual(advice(two, last(reps(45, 12, 11, 8)), 2.5), advice(two, last(reps(45, 12, 11)), 2.5));
});

test('a heavier try that fell under the range does not become the weight to stay at', () => {
  assert.equal(advice(press, last([{ w: 45, r: press.max }, { w: 50, r: press.min - 2 }]), 2.5).w, 45);
});

test('the weight filled in is the one the hint says', () => {
  for (const rs of [[12, 12, 12], [9, 9, 8], [6, 5, 5]]) {
    const l = last(reps(45, ...rs));
    const { w, text } = advice(press, l, 2.5);
    assert.ok(text.includes(`${w} kg`), text);
    for (const i of [0, 1, 2]) assert.equal(rowView(undefined, i, l, false, w).w, w);
  }
});

test('reps done at another weight are not filled in for the new weight', () => {
  assert.equal(suggestSet(undefined, 0, last(reps(45, 12, 12, 12)), 47.5).r, null);
  assert.equal(suggestSet({ sets: [{ w: 47.5, r: 9 }] }, 1, last(reps(45, 12, 12, 12)), 47.5).r, 9, 'today\'s set before it is the guide');
});

test('bodyweight exercises are never told to go below bodyweight', () => {
  const { w, text } = advice(press, last(reps(0, 4, 3, 3)), 2.5);
  assert.equal(w, 0);
  assert.doesNotMatch(text, /drop/);
});

test('the next weight is one the equipment has: dumbbells and stacks in twos stay in twos', () => {
  const log = (id, load, w) => ({ sessions: [s('1', '2026-12-01', 'A', 1, { entries: { [id]: { load, sets: [{ w, r: 10 }] } } })] });
  assert.equal((26 + stepFor(log('incline-db', 'hand', 26), { id: 'incline-db', name: 'Incline DB Press' })) % 2, 0);
  assert.equal((12 - stepFor(log('skull-crusher', 'total', 12), { id: 'skull-crusher', name: 'Skull Crusher' })) % 2, 0);
  assert.equal((70 - stepFor(log('pulldown', 'total', 70), { id: 'pulldown', name: 'Lat Pulldown' })) % 5, 0);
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
  assert.ok(lines[1].startsWith('2026-12-01,A,Machine Chest Press,1,45,9,2,"seat 3, handles low",,50'));
});

test('a session added afterwards without times exports no made-up duration', () => {
  const data = { sessions: [s('1', '2026-12-03', 'A', 5, { finishedAt: 5, entries: { curl: { name: 'Biceps Curl', sets: [{ w: 18, r: 9, rir: null }] } } })] };
  const [head, row] = toCsv(data, DEFAULT_PLAN).trim().split('\n').map((line) => line.split(','));
  assert.equal(row[head.indexOf('minutes')], '');
});

test('text with non-English characters survives the trip to GitHub and back', () => {
  const text = JSON.stringify({ note: 'kwark – 22,5 kg ✓' });
  assert.equal(b64ToUtf8(utf8ToB64(text)), text);
});

test('sets saved by the first version of the app, with only weight, reps and reps left, still count as logged', () => {
  const old = { name: 'Machine Chest Press', note: '', sets: [{ w: 45, r: 10, rir: 2 }, { w: 45, r: 9, rir: null }, { w: null, r: null, rir: null }] };
  assert.equal(doneSets(old).length, 2);
  assert.equal(firstOpenSet(press, old), 2);
});

test('a new set starts from the weight just used today, not last time\'s', () => {
  const lastTime = last([{ w: 45, r: 10 }, { w: 45, r: 9 }, { w: 45, r: 8 }]);
  const today = { sets: [{ w: 47.5, r: 8, rir: 1 }, { w: null, r: null, rir: null }] };
  assert.equal(suggestSet(today, 1, lastTime).w, 47.5);
});

test('a set nobody touched yet starts from the same set last time', () => {
  const lastTime = last([{ w: 45, r: 10 }, { w: 45, r: 9 }, { w: 42.5, r: 8 }]);
  const s3 = suggestSet({ sets: [] }, 2, lastTime);
  assert.deepEqual([s3.w, s3.r], [42.5, 8]);
  assert.deepEqual(suggestSet(undefined, 0, null), { w: null, r: null, rir: null }, 'nothing to go on the first week');
});

test('what was already typed into a set is never replaced by a suggestion', () => {
  const lastTime = last([{ w: 45, r: 10, rir: 2 }]);
  assert.deepEqual(suggestSet({ sets: [{ w: 50, r: 6, rir: 0 }] }, 0, lastTime), { w: 50, r: 6, rir: 0 });
  assert.equal(suggestSet({ sets: [{ w: null, r: 8, rir: null }] }, 0, lastTime).w, null, 'a set logged without weight stays without');
});

test('reps left is never guessed', () => {
  assert.equal(suggestSet({ sets: [] }, 0, last([{ w: 45, r: 10, rir: 2 }])).rir, null);
});

const dayA = DEFAULT_PLAN.days.A.exercises;
const full = (ex) => ({ sets: Array.from({ length: ex.sets }, () => ({ w: 10, r: 10, rir: null })) });

test('after an exercise is complete the next unfinished one comes up, then the ones skipped earlier', () => {
  const session = { entries: { [dayA[1].id]: full(dayA[1]) } };
  assert.equal(nextOpenExercise(dayA, session, dayA[0].id), dayA[2].id, 'the finished second exercise is passed over');
  assert.equal(nextOpenExercise(dayA, session, dayA[dayA.length - 1].id), dayA[0].id, 'wraps round to the skipped first one');
});

test('when every set of the day is logged there is no next exercise', () => {
  const session = { entries: Object.fromEntries(dayA.map((ex) => [ex.id, full(ex)])) };
  assert.equal(nextOpenExercise(dayA, session, dayA[0].id), null);
});

test('progress counts logged sets against planned sets, and an added set raises the total', () => {
  const planned = dayA.reduce((n, ex) => n + ex.sets, 0);
  assert.deepEqual(sessionProgress({ entries: {} }, dayA), { done: 0, total: planned });
  const entry = { sets: [{ w: 45, r: 9 }, { w: null, r: null }, { w: null, r: null }, { w: null, r: null }] };
  assert.deepEqual(sessionProgress({ entries: { 'chest-press': entry } }, dayA), { done: 1, total: planned + 1 });
});

test('the first two exercises of a day get a longer rest than the later ones', () => {
  for (const early of [0, 1]) for (const later of [2, 7]) assert.ok(restSeconds(dayA[early], early) > restSeconds(dayA[later], later));
});

test('a rest time written in the plan wins over the default', () => {
  assert.equal(restSeconds({ ...dayA[5], rest: 180 }, 5), 180);
});

test('the rest clock reads as minutes and seconds', () => {
  assert.equal(clock(150), '2:30');
  assert.equal(clock(65), '1:05');
  assert.equal(clock(0.2), '0:01', 'not zero while time is left');
  assert.equal(clock(-3), '0:00');
});

test('an exercise\'s history is newest first and leaves out deleted sessions and ones without it', () => {
  const e = (w) => ({ entries: { curl: { sets: [{ w, r: 10 }] } } });
  const data = { sessions: [
    s('1', '2026-12-01', 'A', 1, e(10)),
    s('2', '2026-12-03', 'B', 2),
    s('3', '2026-12-05', 'C', 3, e(12)),
    s('4', '2026-12-08', 'A', 4, { ...e(99), deleted: true }),
  ] };
  assert.deepEqual(exerciseHistory(data, 'curl').map((h) => h.session.id), ['3', '1']);
});

const draft = () => ({ name: 'Machine Chest Press', note: '', sets: [{ w: 45, r: 10, rir: 2 }, { w: 47.5, r: 9, rir: null, done: false }, { w: null, r: null, rir: null }] });

test('while a workout is going, numbers filled in for a set not logged yet do not count as a set', () => {
  assert.equal(doneSets(draft()).length, 1);
  assert.equal(firstOpenSet(press, draft()), 1, 'it is still the set to do');
  const data = { sessions: [s('1', '2026-12-01', 'A', 1, { entries: { 'chest-press': draft() } })] };
  assert.equal(toCsv(data, DEFAULT_PLAN).trim().split('\n').length, 2, 'the export has the one logged set');
});

test('numbers filled in but not logged yet are shown again after a reload', () => {
  const again = suggestSet(draft(), 1, last([{ w: 40, r: 12 }, { w: 40, r: 12 }]));
  assert.deepEqual([again.w, again.r], [47.5, 9]);
});

test('numbers typed into a set but never logged still count once the workout is finished', () => {
  const session = { entries: { 'chest-press': draft() } };
  settleDrafts(session);
  assert.equal(doneSets(session.entries['chest-press']).length, 2);
  assert.deepEqual(session.entries['chest-press'].sets[1], { w: 47.5, r: 9, rir: null }, 'stored like any other set');
});

test('a workout that closes by itself keeps numbers that were typed but not logged', () => {
  const H = 3600000;
  const onlyTyped = { name: 'Machine Chest Press', note: '', sets: [{ w: 45, r: 10, rir: null, done: false }] };
  const open = { id: 'o', date: '2026-12-01', day: 'A', startedAt: 0, finishedAt: null, updatedAt: H, entries: { 'chest-press': onlyTyped } };
  closeStale({ sessions: [open] }, 48 * H);
  assert.ok(open.finishedAt && !open.deleted, 'the workout is kept, not removed as empty');
  assert.equal(doneSets(open.entries['chest-press']).length, 1);
});

test('a set shows as logged only once it counts, and as typed while its numbers wait for the check', () => {
  assert.equal(setLook({ w: 45, r: 10, rir: 2 }), 'logged', 'a set saved by the first version of the app');
  assert.equal(setLook({ w: 45, r: 10, rir: null, done: false }), 'typed');
  assert.equal(setLook({ w: 45, r: null, rir: null }), 'typed', 'only the weight entered so far');
  assert.equal(setLook({ w: null, r: null, rir: null }), 'todo');
  assert.equal(setLook(undefined), 'todo');
});

test('a workout in progress suggests numbers for a set still to do, a finished one shows only what was saved', () => {
  const lastTime = last([{ w: 45, r: 10 }, { w: 45, r: 9 }]);
  const entry = { sets: [{ w: 47.5, r: 8, rir: 1 }, { w: null, r: null, rir: null }] };
  const going = rowView(entry, 1, lastTime, false);
  assert.deepEqual([going.w, going.r], [47.5, 9]);
  const finished = rowView(entry, 1, lastTime, true);
  assert.deepEqual([finished.w, finished.r], [null, null]);
});

test('a logged set shows its own numbers and reps left in both kinds of workout', () => {
  const entry = { sets: [{ w: 47.5, r: 8, rir: 1 }] };
  for (const finished of [false, true]) {
    assert.deepEqual(rowView(entry, 0, last([{ w: 45, r: 10, rir: 3 }]), finished), { w: 47.5, r: 8, rir: 1, look: 'logged' });
  }
});

// ---------- what a weight means

const planEx = (plan, day, id) => plan.days[day].exercises.find((ex) => ex.id === id);

test('squat and deadlift weights are per side, dumbbell lifts per hand and everything else total, until the user says otherwise', () => {
  assert.equal(loadOf(planEx(DEFAULT_PLAN, 'B', 'squat')), 'side');
  assert.equal(loadOf(planEx(DEFAULT_PLAN, 'B', 'rdl')), 'side');
  assert.equal(loadOf(planEx(DEFAULT_PLAN, 'A', 'incline-db')), 'hand');
  assert.equal(loadOf(planEx(DEFAULT_PLAN, 'C', 'curl')), 'hand');
  assert.equal(loadOf(planEx(DEFAULT_PLAN, 'A', 'chest-press')), 'total');
  assert.equal(loadOf({ id: 'db-row', name: 'Dumbbell Row', sets: 2 }), 'hand', 'a dumbbell lift nobody set up');
  assert.equal(loadOf({ id: 'cable-fly', name: 'Cable Fly', sets: 2 }), 'total');
  assert.equal(loadOf({ id: 'squat', name: 'Barbell Squat', sets: 3, load: 'total' }), 'total', 'the user\'s own choice wins');
});

test('a plan file written before weights had a meaning gets the same defaults', () => {
  assert.equal(loadOf({ id: 'squat', name: 'Barbell Squat', sets: 3, min: 6, max: 10 }), 'side');
  assert.equal(loadOf({ id: 'my-own-id', name: 'incline db press', sets: 2 }), 'hand', 'found by name when the id is the user\'s own');
});

test('tapping the label goes round total, per side, per hand and back to total', () => {
  const seen = ['total'];
  for (let i = 0; i < 3; i++) seen.push(nextLoad(seen[seen.length - 1]));
  assert.deepEqual(seen.map(loadLabel), ['total', 'per side', 'per hand', 'total']);
});

test('a logged exercise keeps the meaning it was logged with when the plan changes later', () => {
  const changed = setPlanLoad(DEFAULT_PLAN, 'squat', 'total', 5);
  assert.equal(loadOf(planEx(changed, 'B', 'squat')), 'total');
  assert.equal(entryLoad({ name: 'Barbell Squat', sets: [{ w: 60, r: 8 }], load: 'side' }, 'squat'), 'side');
  assert.equal(entryLoad({ name: 'Barbell Squat', sets: [{ w: 60, r: 8 }] }, 'squat'), 'side', 'one saved before the field existed');
  assert.equal(entryLoad({ name: 'Machine Chest Press', sets: [{ w: 45, r: 8 }] }, 'chest-press'), 'total');
});

test('the same exercise in two days means the same weight in both', () => {
  const changed = setPlanLoad(DEFAULT_PLAN, 'curl', 'total', 77);
  assert.deepEqual([planEx(changed, 'A', 'curl').load, planEx(changed, 'C', 'curl').load], ['total', 'total']);
  assert.equal(changed.updatedAt, 77);
  assert.equal(planEx(DEFAULT_PLAN, 'A', 'curl').load, 'hand', 'the built-in plan itself is never written to');
  assert.equal(setPlanLoad(DEFAULT_PLAN, 'not-in-the-plan', 'side', 77), DEFAULT_PLAN, 'nothing to change, no new stamp');
});

test('the CSV says what each weight means', () => {
  const data = { sessions: [s('1', '2026-12-01', 'B', 1, { entries: {
    squat: { name: 'Barbell Squat', sets: [{ w: 60, r: 8, rir: 2 }] },
    'leg-ext': { name: 'Leg Extension', sets: [{ w: 40, r: 12, rir: 1 }], load: 'total' },
    rdl: { name: 'Romanian Deadlift', sets: [{ w: 100, r: 8, rir: 1 }], load: 'total' },
  } })] };
  const [head, ...rows] = toCsv(data, DEFAULT_PLAN).trim().split('\n').map((line) => line.split(','));
  const col = head.indexOf('weight_is');
  assert.deepEqual(rows.map((r) => `${r[2]}: ${r[col]}`), ['Barbell Squat: per side', 'Romanian Deadlift: total', 'Leg Extension: total']);
});

// ---------- added exercises

const cable = { id: 'cable-fly', name: 'Cable Fly', sets: 2, min: 8, max: 12, load: 'total' };
const cableEntry = (sets) => ({ name: 'Cable Fly', note: '', sets, load: 'total', min: 8, max: 12 });
const blank = () => ({ w: null, r: null, rir: null });

test('a plan edited on the phone is not undone by an older copy on the server', () => {
  const server = { ...DEFAULT_PLAN, updatedAt: 10 };
  const phone = addToPlan(server, 'A', cable, 20);
  assert.ok(planEx(mergeData({ plan: phone }, { plan: server }).plan, 'A', 'cable-fly'));
  assert.ok(planEx(mergeData({ plan: server }, { plan: phone }).plan, 'A', 'cable-fly'), 'whichever side holds it');
});

test('an exercise kept in a day is in that day from then on, and removing it takes it out again', () => {
  const kept = addToPlan(DEFAULT_PLAN, 'A', cable, 20);
  const ids = (plan, day) => plan.days[day].exercises.map((ex) => ex.id);
  assert.deepEqual(ids(kept, 'A'), [...ids(DEFAULT_PLAN, 'A'), 'cable-fly'], 'after the day\'s own exercises');
  assert.deepEqual(ids(kept, 'B'), ids(DEFAULT_PLAN, 'B'), 'the other days are as they were');
  assert.equal(DEFAULT_PLAN.days.A.exercises.length, 8, 'the built-in plan itself is never written to');
  assert.equal(addToPlan(kept, 'A', cable, 30), kept, 'keeping it twice does not add it twice');
  const removed = removeFromPlan(kept, 'A', 'cable-fly', 40);
  assert.deepEqual(ids(removed, 'A'), ids(DEFAULT_PLAN, 'A'));
  assert.ok(removed.updatedAt > kept.updatedAt && kept.updatedAt > DEFAULT_PLAN.updatedAt, 'each edit is newer, so it reaches the other devices');
});

test('only an exercise added in the app is marked as removable from its day', () => {
  const kept = addToPlan(DEFAULT_PLAN, 'A', cable, 20);
  assert.deepEqual(kept.days.A.exercises.filter((ex) => ex.added).map((ex) => ex.id), ['cable-fly']);
});

test('a new exercise gets an id that no other exercise has', () => {
  assert.equal(newExerciseId('Cable Fly', []), 'cable-fly');
  assert.equal(newExerciseId('Cable Fly', ['cable-fly']), 'cable-fly-2');
  assert.equal(newExerciseId('Cable Fly', ['cable-fly', 'cable-fly-2']), 'cable-fly-3');
  assert.equal(newExerciseId('Pressé (45°)', []), 'presse-45');
  assert.equal(newExerciseId('???', []), 'exercise');
  assert.notEqual(newExerciseId('constructor', []), 'constructor', 'never a name every object already has');
  assert.equal(newExerciseId('Cable Fly', []), newExerciseId('Cable Fly', []), 'the same every time');
});

test('ids used in the plan and in any workout, a deleted one too, count as taken', () => {
  const data = { sessions: [s('1', '2026-12-01', 'A', 1, { deleted: true, entries: { 'cable-fly': cableEntry([blank()]) } })] };
  const taken = takenIds(DEFAULT_PLAN, data);
  assert.ok(taken.has('cable-fly') && taken.has('squat'));
  assert.equal(newExerciseId('Cable fly', taken), 'cable-fly-2');
});

test('a typed name that is already a known exercise is that exercise, not a new one', () => {
  const known = knownExercises(DEFAULT_PLAN, { sessions: [] });
  assert.equal(sameExercise(known, '  biceps   CURL ').id, 'curl');
  assert.equal(sameExercise(known, 'Biceps Curl Machine'), null);
});

test('typing part of a name finds the exercise, and ones already in the workout are left out', () => {
  const known = knownExercises(DEFAULT_PLAN, { sessions: [] });
  assert.deepEqual(findExercises(known, 'leg cur').map((ex) => ex.id), ['leg-curl']);
  assert.deepEqual(findExercises(known, 'CURL', ['curl']).map((ex) => ex.id), ['leg-curl']);
  assert.equal(findExercises(known, '').length, known.length, 'nothing typed yet: everything can be picked');
});

test('an exercise that is in no day can still be picked once it has been logged', () => {
  const data = { sessions: [s('1', '2026-12-01', 'A', 1, { entries: { 'cable-fly': { ...cableEntry([{ w: 15, r: 12, rir: 1 }]), load: 'side' } } })] };
  const found = knownExercises(DEFAULT_PLAN, data).find((ex) => ex.id === 'cable-fly');
  assert.deepEqual([found.name, found.min, found.max, found.load, found.days.length], ['Cable Fly', 8, 12, 'side', 0]);
  assert.deepEqual(knownExercises(DEFAULT_PLAN, data).find((ex) => ex.id === 'curl').days, ['A', 'C']);
});

test('a workout shows an exercise logged in it that its day does not have, after the day\'s own', () => {
  const session = { day: 'A', entries: { 'cable-fly': cableEntry([{ w: 15, r: 12, rir: 1 }, blank()]), 'chest-press': full(press) } };
  const list = sessionExercises(DEFAULT_PLAN, session);
  assert.deepEqual(list.map((ex) => ex.id), [...dayA.map((ex) => ex.id), 'cable-fly']);
  const added = list[list.length - 1];
  assert.deepEqual([added.name, added.sets, added.min, added.max, added.load], ['Cable Fly', 2, 8, 12, 'total']);
});

test('an added exercise counts like any other: progress, what comes next, the hint and its history', () => {
  const session = s('1', '2026-12-01', 'A', 1, { finishedAt: null, entries: { 'cable-fly': cableEntry([{ w: 15, r: 12, rir: 1 }, blank()]) } });
  const list = sessionExercises(DEFAULT_PLAN, session);
  const planned = dayA.reduce((n, ex) => n + ex.sets, 0);
  assert.deepEqual(sessionProgress(session, list), { done: 1, total: planned + 2 });
  assert.equal(nextOpenExercise(list, session, dayA[dayA.length - 1].id), 'cable-fly');
  const history = exerciseHistory({ sessions: [session] }, 'cable-fly');
  assert.equal(history.length, 1);
  assert.match(hint(list[list.length - 1], history[0]), /beat last time's reps/);
  assert.ok(restSeconds(list[list.length - 1], list.length - 1) > 0);
});

test('a finished workout does not list an exercise that was added to its day later and never done in it', () => {
  const kept = addToPlan(DEFAULT_PLAN, 'A', cable, 20);
  const ids = (session) => sessionExercises(kept, session).map((ex) => ex.id);
  assert.ok(!ids(s('old', '2026-11-01', 'A', 1)).includes('cable-fly'));
  assert.ok(ids(s('new', '2026-12-01', 'A', 30, { finishedAt: null })).includes('cable-fly'), 'a workout in progress has it to do');
  assert.ok(ids(s('did', '2026-12-02', 'A', 40, { entries: { 'cable-fly': cableEntry([{ w: 15, r: 12, rir: 1 }]) } })).includes('cable-fly'));
});

test('an exercise counts as empty only while no weight or reps are in any of its sets', () => {
  assert.equal(isEmptyEntry(cableEntry([blank(), blank()])), true);
  assert.equal(isEmptyEntry(cableEntry([blank(), { w: 15, r: null, rir: null }])), false, 'a typed weight is not thrown away');
  assert.equal(isEmptyEntry(cableEntry([{ w: null, r: 12, rir: null, done: false }])), false);
});

test('a phone that has never synced does not overrule the plan on the server', () => {
  const server = { ...DEFAULT_PLAN, updatedAt: 0, rotation: ['A', 'B'] };
  const phone = addToPlan(DEFAULT_PLAN, 'A', cable, planStamp(DEFAULT_PLAN, 1800000000000, 0));
  assert.deepEqual(mergeData({ plan: phone }, { plan: server }).plan.rotation, ['A', 'B']);
});

test('once a phone has synced, a plan edit made on it wins over the plan it synced with', () => {
  const server = { ...DEFAULT_PLAN, updatedAt: 1700000000000 };
  const phone = addToPlan(server, 'A', cable, planStamp(server, 1800000000000, 1750000000000));
  assert.ok(planEx(mergeData({ plan: phone }, { plan: server }).plan, 'A', 'cable-fly'));
});

// ---------- swapping an exercise when its machine is taken

const going = (entries = {}) => s('now', '2026-12-10', 'A', 50, { finishedAt: null, entries });
const listed = (session) => sessionExercises(DEFAULT_PLAN, session);
const dumbbells = (session, data = { sessions: [] }) => swapOptions(DEFAULT_PLAN, data, session, listed(session)[0]).find((ex) => /dumbbell/i.test(ex.name));

test('machine chest press can be swapped for dumbbells without typing, and they take its place, sets and reps', () => {
  const session = going();
  const to = dumbbells(session);
  swapExercise(session, listed(session)[0], to);
  const list = listed(session);
  assert.equal(list.length, dayA.length);
  assert.deepEqual([list[0].id, list[0].sets, list[0].min, list[0].max], [to.id, press.sets, press.min, press.max]);
  assert.equal(list[0].load, 'hand');
  assert.deepEqual(list.slice(1), dayA.slice(1), 'the rest of the day is as it was');
});

test('a swap holds for that workout only', () => {
  const session = going();
  swapExercise(session, listed(session)[0], dumbbells(session));
  assert.deepEqual(listed(going()), dayA);
});

test('sets done before the swap stay with the machine, and only the ones left move over', () => {
  const session = going({ [press.id]: { name: press.name, note: '', sets: [{ w: 45, r: 10, rir: 1 }, blank(), blank()] } });
  const to = dumbbells(session);
  const total = sessionProgress(session, listed(session)).total;
  swapExercise(session, listed(session)[0], to);
  const list = listed(session);
  assert.deepEqual(list.slice(0, 2).map((ex) => [ex.id, ex.sets]), [[press.id, 1], [to.id, press.sets - 1]]);
  assert.deepEqual(sessionProgress(session, list), { done: 1, total });
  assert.equal(nextOpenExercise(list, session, null), to.id);
});

test('swapping back brings the planned exercise back as it was, and keeps sets done in between', () => {
  const session = going();
  const to = dumbbells(session);
  const back = () => swapOptions(DEFAULT_PLAN, { sessions: [] }, session, listed(session).find((ex) => ex.id === to.id))[0];
  swapExercise(session, listed(session)[0], to);
  assert.equal(back().id, press.id, 'it is the first choice');
  swapExercise(session, listed(session)[0], back());
  assert.deepEqual(listed(session).map((ex) => [ex.id, ex.sets]), dayA.map((ex) => [ex.id, ex.sets]));
  swapExercise(session, listed(session)[0], to);
  session.entries[to.id].sets[0] = { w: 24, r: 10, rir: 1 };
  swapExercise(session, listed(session)[0], back());
  assert.deepEqual(listed(session).slice(0, 2).map((ex) => [ex.id, ex.sets]), [[to.id, 1], [press.id, press.sets - 1]]);
});

test('a swapped-in exercise has its own history, apart from the machine\'s', () => {
  const session = going();
  const to = dumbbells(session);
  swapExercise(session, listed(session)[0], to);
  session.entries[to.id].sets[0] = { w: 24, r: 10, rir: 1 };
  session.finishedAt = 60;
  const data = { sessions: [session] };
  assert.equal(lastEntry(data, to.id, null).entry.sets[0].w, 24);
  assert.equal(lastEntry(data, press.id, null), null);
});

test('every exercise in the plan has something to swap to, and never one that is in the day already', () => {
  for (const day of DEFAULT_PLAN.rotation) {
    const ids = DEFAULT_PLAN.days[day].exercises.map((ex) => ex.id);
    for (const ex of DEFAULT_PLAN.days[day].exercises) {
      const options = swapOptions(DEFAULT_PLAN, { sessions: [] }, { day, entries: {} }, ex);
      assert.ok(options.length, `${day} ${ex.name}`);
      assert.ok(options.every((x) => !ids.includes(x.id)), `${day} ${ex.name}`);
    }
  }
});
