// Pure logic: no DOM, no network. Tested in tests/core.test.mjs.

export const DEFAULT_PLAN = {
  updatedAt: 0,
  rotation: ['A', 'B', 'C'],
  days: {
    A: { title: 'Upper', exercises: [
      { id: 'chest-press', name: 'Machine Chest Press', sets: 3, min: 8, max: 12 },
      { id: 'cs-row', name: 'Chest-Supported Row', sets: 3, min: 8, max: 12 },
      { id: 'pulldown', name: 'Lat Pulldown', sets: 2, min: 10, max: 12, note: 'Medium grip' },
      { id: 'incline-db', name: 'Incline DB Press', sets: 2, min: 8, max: 12, load: 'hand' },
      { id: 'lateral-raise', name: 'Lateral Raise Machine', sets: 2, min: 12, max: 15 },
      { id: 'curl', name: 'Biceps Curl', sets: 2, min: 10, max: 15, load: 'hand', note: 'Alternate with skull crusher' },
      { id: 'skull-crusher', name: 'Skull Crusher', sets: 2, min: 10, max: 15 },
      { id: 'calf-raise', name: 'Calf Raise', sets: 2, min: 12, max: 20 },
    ] },
    B: { title: 'Legs + Shoulders', exercises: [
      { id: 'squat', name: 'Barbell Squat', sets: 3, min: 6, max: 10, load: 'side', note: 'Rest 3 min. Breathe at the top of every rep' },
      { id: 'rdl', name: 'Romanian Deadlift', sets: 2, min: 8, max: 12, load: 'side', note: 'Breathe at the top of every rep' },
      { id: 'leg-curl', name: 'Leg Curl', sets: 2, min: 10, max: 15, note: 'Seated if available' },
      { id: 'leg-ext', name: 'Leg Extension', sets: 2, min: 10, max: 15 },
      { id: 'lateral-raise', name: 'Lateral Raise Machine', sets: 2, min: 12, max: 15 },
      { id: 'calf-raise', name: 'Calf Raise', sets: 2, min: 12, max: 20 },
      { id: 'crunch', name: 'Crunch Machine', sets: 2, min: 10, max: 15 },
    ] },
    C: { title: 'Full Body', exercises: [
      { id: 'pullups', name: 'Pull-ups (or Pulldown)', sets: 3, min: 6, max: 12, note: 'Weight = added kg' },
      { id: 'chest-press', name: 'Machine Chest Press', sets: 2, min: 8, max: 12 },
      { id: 'leg-press', name: 'Leg Press (horizontal)', sets: 3, min: 10, max: 15, note: 'Log the seat setting' },
      { id: 'leg-curl', name: 'Leg Curl', sets: 2, min: 10, max: 15, note: 'Seated if available' },
      { id: 'rear-delt', name: 'Rear Delt Fly', sets: 2, min: 12, max: 15, note: 'Reverse pec deck' },
      { id: 'curl', name: 'Biceps Curl', sets: 2, min: 10, max: 15, load: 'hand', note: 'Alternate with overhead triceps' },
      { id: 'oh-triceps', name: 'Overhead Triceps Ext', sets: 2, min: 10, max: 15 },
      { id: 'hanging-leg-raise', name: 'Hanging Leg Raise', sets: 2, min: 0, max: 0 },
    ] },
  },
};

export function emptyData() {
  return { version: 1, plan: null, sessions: [] };
}

// Union of both sides; for the same session id the newer updatedAt wins.
// Deleted sessions are kept as tombstones so a delete reaches every device.
export function mergeData(local, remote) {
  const a = local || emptyData();
  const b = remote || emptyData();
  const byId = new Map();
  for (const s of [...(b.sessions || []), ...(a.sessions || [])]) {
    const cur = byId.get(s.id);
    if (!cur || (s.updatedAt || 0) > (cur.updatedAt || 0)) byId.set(s.id, s);
  }
  const sessions = [...byId.values()].sort(compareSessions);
  const pa = a.plan, pb = b.plan;
  let plan = pb || pa || null;
  if (pa && pb && (pa.updatedAt || 0) > (pb.updatedAt || 0)) plan = pa;
  return { version: 1, plan, sessions };
}

export function compareSessions(x, y) {
  if (x.date !== y.date) return x.date < y.date ? -1 : 1;
  return (x.startedAt || 0) - (y.startedAt || 0);
}

export function liveSessions(data) {
  return (data.sessions || []).filter((s) => !s.deleted).sort(compareSessions);
}

// A workout left without tapping Finish is closed at its last edit once it is
// `hours` old, so it is never reopened as a new day's workout. One with no sets
// logged is removed. Returns true when something changed.
export function closeStale(data, now, hours = 6) {
  let changed = false;
  for (const s of data.sessions || []) {
    if (s.deleted || s.finishedAt) continue;
    const lastEdit = s.updatedAt || s.startedAt || 0;
    if (now - lastEdit < hours * 3600000) continue;
    settleDrafts(s);
    const sets = Object.values(s.entries || {}).reduce((n, e) => n + doneSets(e).length, 0);
    if (sets) s.finishedAt = lastEdit;
    else s.deleted = true;
    s.updatedAt = now;
    changed = true;
  }
  return changed;
}

export function nextDay(data, plan) {
  const rot = plan.rotation;
  const done = liveSessions(data).filter((s) => s.finishedAt);
  if (!done.length) return rot[0];
  const i = rot.indexOf(done[done.length - 1].day);
  return rot[(i + 1) % rot.length];
}

// "22,5" and "22.5" both mean 22.5. Empty or junk gives null.
export function parseNum(v) {
  if (v === null || v === undefined) return null;
  const s = String(v).trim().replace(',', '.');
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

export const has = (v) => v !== null && v !== undefined && v !== '';

// A set is logged once it has reps. While a new set's numbers are being filled in, the
// app marks it `done: false` until it is logged; a logged set never carries the flag,
// so sets saved before the flag existed count exactly as they did.
export function isLogged(set) {
  return !!set && has(set.r) && set.done !== false;
}

// When a workout is closed, numbers that were typed but not logged count as sets
// (nothing typed is ever thrown away), so a closed workout holds no flags.
// Returns true when there were any.
export function settleDrafts(session) {
  let changed = false;
  for (const e of Object.values((session && session.entries) || {})) {
    for (const st of e.sets || []) if ('done' in st) { delete st.done; changed = true; }
  }
  return changed;
}

export function doneSets(entry) {
  return ((entry && entry.sets) || []).filter(isLogged);
}

// The same set last time (or last time's final set when today has more).
export function previousSet(last, i) {
  const sets = last ? doneSets(last.entry) : [];
  return sets[i] || sets[sets.length - 1] || null;
}

// What set `i` starts from before anything is typed: the weight just used today, else the
// weight the advice says (`target`), else last time's; the reps of the same set last time,
// else today's set before it. Reps done at another weight than the advised one say nothing
// about this set, so they are left out. Whatever the set already holds is kept.
export function suggestSet(entry, i, last, target = null) {
  const sets = (entry && entry.sets) || [];
  const own = sets[i] || {};
  const ref = previousSet(last, i);
  let before = null;
  for (let j = Math.min(i, sets.length) - 1; j >= 0 && !before; j--) if (isLogged(sets[j])) before = sets[j];
  let w = has(own.w) ? own.w : null;
  if (w === null && !has(own.r)) w = before ? (has(before.w) ? before.w : null) : has(target) ? target : (ref && has(ref.w) ? ref.w : null);
  let r = has(own.r) ? own.r : null;
  const sameWeight = ref && (!has(target) || (w || 0) === (ref.w || 0));
  if (r === null) r = sameWeight ? ref.r : (before ? before.r : null);
  return { w, r, rir: has(own.rir) ? own.rir : null };
}

// How a set's row looks, from what is stored: logged, typed (numbers saved but not logged yet) or todo.
export function setLook(set) {
  if (isLogged(set)) return 'logged';
  return set && (has(set.r) || has(set.w)) ? 'typed' : 'todo';
}

// The numbers a set's row shows. A workout in progress suggests them for the sets still
// to do; a finished one shows only what was saved.
export function rowView(entry, i, last, finished, target = null) {
  const set = (entry && entry.sets && entry.sets[i]) || {};
  const v = finished || isLogged(set) ? { w: has(set.w) ? set.w : null, r: has(set.r) ? set.r : null } : suggestSet(entry, i, last, target);
  return { w: v.w, r: v.r, rir: has(set.rir) ? set.rir : null, look: setLook(set) };
}

// Rows shown for an exercise: the planned sets, or more when sets were added.
export function setRows(exercise, entry) {
  return Math.max(exercise.sets || 0, entry && entry.sets ? entry.sets.length : 0);
}

// Index of the first set still to do, -1 when the exercise is complete.
export function firstOpenSet(exercise, entry) {
  const n = setRows(exercise, entry);
  for (let i = 0; i < n; i++) if (!isLogged(entry && entry.sets && entry.sets[i])) return i;
  return -1;
}

// The exercise to open after `afterId`: the next one with a set still to do,
// wrapping round to ones skipped earlier. null when the workout is complete.
export function nextOpenExercise(exercises, session, afterId) {
  const entries = (session && session.entries) || {};
  const start = exercises.findIndex((e) => e.id === afterId) + 1;
  for (let k = 0; k < exercises.length; k++) {
    const ex = exercises[(start + k) % exercises.length];
    if (firstOpenSet(ex, entries[ex.id]) !== -1) return ex.id;
  }
  return null;
}

export function sessionProgress(session, exercises) {
  const entries = (session && session.entries) || {};
  let done = 0; let total = 0;
  for (const ex of exercises) {
    done += doneSets(entries[ex.id]).length;
    total += setRows(ex, entries[ex.id]);
  }
  return { done, total };
}

// Rest after a set, in seconds: the plan's own `rest` when it has one, else
// 2.5 min for the first two exercises of the day (the heavy ones) and 1.25 min after.
export function restSeconds(exercise, index) {
  if (exercise && exercise.rest > 0) return exercise.rest;
  return index < 2 ? 150 : 75;
}

// 75 -> "1:15"
export function clock(seconds) {
  const s = Math.max(0, Math.ceil(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

// Every time this exercise was logged, newest first.
export function exerciseHistory(data, exerciseId) {
  return liveSessions(data).reverse()
    .filter((s) => s.entries && s.entries[exerciseId] && doneSets(s.entries[exerciseId]).length)
    .map((s) => ({ session: s, entry: s.entries[exerciseId] }));
}

// The most recent session before `beforeId` that logged this exercise.
export function lastEntry(data, exerciseId, beforeId) {
  const list = liveSessions(data);
  for (let i = list.length - 1; i >= 0; i--) {
    const s = list[i];
    if (s.id === beforeId) continue;
    const e = s.entries && s.entries[exerciseId];
    if (e && doneSets(e).length) return { session: s, entry: e };
  }
  return null;
}

export function formatSets(entry) {
  return doneSets(entry).map((st) => {
    const w = st.w === null || st.w === undefined ? 'BW' : String(st.w);
    return `${w}×${st.r}` + (st.rir === null || st.rir === undefined ? '' : ` @${st.rir}`);
  }).join(', ');
}

// The step to the next weight. Dumbbells go by 2 kg, and so does anything logged at a weight that
// plates and stacks in steps of 1.25 cannot make (12, 14). Otherwise 2.5, or 5 on a stack from 40 kg.
export function stepFor(data, exercise) {
  const weights = exerciseHistory(data, exercise.id).flatMap((h) => doneSets(h.entry).map((st) => st.w || 0));
  const load = loadOf(exercise);
  if (load === 'hand' || weights.some((w) => w % 1.25 !== 0)) return 2;
  return load === 'total' && weights[0] >= 40 ? 5 : 2.5;
}

// What to do this time, from the last time this exercise was done: `text` to read and `w`, the weight to
// start from (null: nothing to go on). Judged on the sets at the working weight: the heaviest one that
// reached the range, else the first set's. So a drop set or a try at a heavier weight does not count.
// Only as many sets as today has count: a third set on one day says nothing about a day with two.
// Later sets may fall SLACK reps behind, at the top of the range (go up) and at the bottom (go down).
// Reps left count as reps that were there when a set stopped under the range.
const SLACK = 2;
export function advice(exercise, last, step) {
  const { min, max } = exercise;
  if (!max) return { w: null, text: last ? 'Beat last time' : 'As many clean reps as you can' };
  const sets = last ? doneSets(last.entry) : [];
  if (!sets.length) return { w: null, text: `First time: pick a weight where you reach ${min} reps with 2–3 left` };
  const could = (st) => st.r + (st.rir || 0);
  const reached = sets.slice(0, exercise.sets).filter((st) => could(st) >= min);
  const w = reached.length ? Math.max(...reached.map((st) => st.w || 0)) : sets[0].w || 0;
  const work = sets.filter((st) => (st.w || 0) === w).slice(0, exercise.sets);
  const later = Math.max(min, max - SLACK);
  const to = (kg) => Math.round(kg * 100) / 100;

  if (work.length >= Math.min(2, exercise.sets) && work[0].r >= max && work.every((st) => st.r >= later)) {
    return { w: to(w + step), text: `You reached ${max}: add a step, to ${to(w + step)} kg` };
  }
  const low = work.findIndex((st, i) => could(st) < (i ? min - SLACK : min));
  if (low !== -1) {
    const why = `${low ? 'A later' : 'First'} set was only ${work[low].r}`;
    if (w - step > 0) return { w: to(w - step), text: `${why}, aim is ${min}–${max}: drop a step, to ${to(w - step)} kg` };
    return { w: work[0].w ?? null, text: `${why}: build up to ${min} reps before adding weight` };
  }
  const goal = Array.from({ length: exercise.sets }, (_, i) => (i ? later : max)).join(', ');
  return { w: work[0].w ?? null, text: `Stay at ${w ? `${w} kg` : 'the same weight'}, beat last time's reps. Add weight at ${goal}` };
}

function csvCell(v) {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(data, plan) {
  const rows = [['date', 'day', 'exercise', 'set', 'weight_kg', 'reps', 'reps_left', 'exercise_note', 'session_note', 'minutes', 'weight_is']];
  for (const s of liveSessions(data)) {
    const mins = s.finishedAt && s.startedAt && s.finishedAt - s.startedAt >= 60000 ? Math.round((s.finishedAt - s.startedAt) / 60000) : '';
    const order = (plan.days[s.day] ? plan.days[s.day].exercises.map((e) => e.id) : []);
    const ids = [...order.filter((id) => s.entries[id]), ...Object.keys(s.entries).filter((id) => !order.includes(id))];
    for (const id of ids) {
      const e = s.entries[id];
      doneSets(e).forEach((st, i) => {
        rows.push([s.date, s.day, e.name || id, i + 1, st.w, st.r, st.rir, e.note || '', s.note || '', mins, loadLabel(entryLoad(e, id))]);
      });
    }
  }
  return rows.map((r) => r.map(csvCell).join(',')).join('\n') + '\n';
}

// GitHub's contents API wants base64 of the UTF-8 bytes.
export function utf8ToB64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export function b64ToUtf8(b64) {
  const bin = atob(b64.replace(/\s/g, ''));
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

export function sameContent(a, b) {
  return JSON.stringify({ plan: a.plan, sessions: a.sessions }) === JSON.stringify({ plan: b.plan, sessions: b.sessions });
}

// ---------- what a weight means: the whole load, the plates on one side of a bar, or one dumbbell
export const LOADS = ['total', 'side', 'hand'];
const LOAD_LABELS = { total: 'total', side: 'per side', hand: 'per hand' };
export const loadLabel = (load) => LOAD_LABELS[LOADS.includes(load) ? load : 'total'];
export const nextLoad = (load) => LOADS[(Math.max(0, LOADS.indexOf(load)) + 1) % LOADS.length];

const norm = (v) => String(v ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

const BUILT_IN = { ids: new Map(), names: new Map() };
for (const day of Object.values(DEFAULT_PLAN.days)) {
  for (const ex of day.exercises) if (ex.load) { BUILT_IN.ids.set(ex.id, ex.load); BUILT_IN.names.set(norm(ex.name), ex.load); }
}

// With nothing chosen: what the built-in plan says for this exercise, a dumbbell lift is per hand, the rest is total.
export function defaultLoad(id, name) {
  return BUILT_IN.ids.get(id) || BUILT_IN.names.get(norm(name)) || (/\b(db|dumbbells?)\b/i.test(name || '') ? 'hand' : 'total');
}

// An exercise in the plan: its own choice, else the default (a plan file written before the field existed has none).
export function loadOf(exercise) {
  return LOADS.includes(exercise.load) ? exercise.load : defaultLoad(exercise.id, exercise.name);
}

// A logged exercise carries its own meaning from the day it was done, so changing the plan
// later never rewrites it. One saved before the field existed falls back to the default.
export function entryLoad(entry, id) {
  return entry && LOADS.includes(entry.load) ? entry.load : defaultLoad(id, entry && entry.name);
}

// ---------- exercises: the day's plan, ones added to a workout, and everything known
export function isEmptyEntry(entry) {
  return ((entry && entry.sets) || []).every((st) => !has(st.w) && !has(st.r));
}

// What a workout shows: its day's exercises, then anything logged in it that the day does not have.
// A finished workout leaves out an exercise that was added to the day and never done in it.
// An exercise done instead of a planned one (`swapFor` in its entry, see swapExercise) stands in the
// planned one's place; the one swapped away stays above it only with the sets that were logged.
export function sessionExercises(plan, session) {
  const entries = (session && session.entries) || {};
  const fromEntry = (id) => {
    const e = entries[id];
    return { id, name: e.name || id, sets: (e.sets || []).length, min: e.min || 0, max: e.max || 0, load: entryLoad(e, id) };
  };
  const list = [];
  const placed = new Set();
  for (const ex of ((plan.days || {})[session.day] || {}).exercises || []) {
    placed.add(ex.id);
    const others = Object.keys(entries).filter((id) => entries[id].swapFor === ex.id);
    if (!others.length) {
      if (!(ex.added && session.finishedAt && !entries[ex.id])) list.push(ex);
      continue;
    }
    others.forEach((id) => placed.add(id));
    const all = [ex, ...others.map((id) => ({ ...fromEntry(id), swapFor: ex.id }))];
    const active = (session.swaps || {})[ex.id] || ex.id;
    const left = all.filter((x) => x.id !== active).map((x) => ({ ...x, sets: doneSets(entries[x.id]).length, swappedAway: true })).filter((x) => x.sets);
    const done = left.reduce((n, x) => n + x.sets, 0);
    list.push(...left, ...all.filter((x) => x.id === active).map((x) => ({ ...x, sets: Math.max(1, ex.sets - done) })));
  }
  for (const id of Object.keys(entries)) if (!placed.has(id)) list.push({ ...fromEntry(id), extra: true });
  return list;
}

// ---------- swapping: another exercise in place of a planned one, in one workout
// Exercises that train the same thing, so one can stand in for another when a machine is taken.
const SAME_WORK = [
  [['chest-press', 'Machine Chest Press'], ['dumbbell-chest-press', 'Dumbbell Chest Press'], ['barbell-bench-press', 'Barbell Bench Press', 'side'], ['incline-db', 'Incline DB Press'], ['dips', 'Dips']],
  [['cs-row', 'Chest-Supported Row'], ['seated-cable-row', 'Seated Cable Row'], ['one-arm-dumbbell-row', 'One-Arm Dumbbell Row'], ['barbell-row', 'Barbell Row', 'side']],
  [['pulldown', 'Lat Pulldown'], ['pullups', 'Pull-ups'], ['close-grip-pulldown', 'Close-Grip Pulldown']],
  [['lateral-raise', 'Lateral Raise Machine'], ['dumbbell-lateral-raise', 'Dumbbell Lateral Raise'], ['cable-lateral-raise', 'Cable Lateral Raise']],
  [['rear-delt', 'Rear Delt Fly'], ['dumbbell-rear-delt-fly', 'Dumbbell Rear Delt Fly'], ['face-pull', 'Face Pull']],
  [['curl', 'Biceps Curl'], ['cable-curl', 'Cable Curl'], ['dumbbell-hammer-curl', 'Dumbbell Hammer Curl'], ['preacher-curl-machine', 'Preacher Curl Machine']],
  [['skull-crusher', 'Skull Crusher'], ['oh-triceps', 'Overhead Triceps Ext'], ['triceps-pushdown', 'Triceps Pushdown']],
  [['squat', 'Barbell Squat', 'side'], ['leg-press', 'Leg Press (horizontal)'], ['hack-squat', 'Hack Squat', 'side'], ['smith-machine-squat', 'Smith Machine Squat', 'side']],
  [['rdl', 'Romanian Deadlift', 'side'], ['dumbbell-romanian-deadlift', 'Dumbbell Romanian Deadlift'], ['back-extension', 'Back Extension']],
  [['leg-curl', 'Leg Curl'], ['lying-leg-curl', 'Lying Leg Curl'], ['dumbbell-romanian-deadlift', 'Dumbbell Romanian Deadlift']],
  [['leg-ext', 'Leg Extension'], ['dumbbell-split-squat', 'Dumbbell Split Squat'], ['hack-squat', 'Hack Squat', 'side']],
  [['calf-raise', 'Calf Raise'], ['standing-calf-raise', 'Standing Calf Raise'], ['leg-press-calf-raise', 'Leg Press Calf Raise']],
  [['crunch', 'Crunch Machine'], ['cable-crunch', 'Cable Crunch'], ['hanging-leg-raise', 'Hanging Leg Raise']],
].map((group) => group.map(([id, name, load]) => ({ id, name, load: load || defaultLoad(id, name), days: [] })));

// What can be done in place of `exercise`. Nothing typed: the one it replaced, then exercises that train the
// same thing, ones done before first. Typed: everything that matches. Never one that is in this day already.
export function swapOptions(plan, data, session, exercise, query = '') {
  const slot = exercise.swapFor || exercise.id;
  const known = knownExercises(plan, data);
  const dayIds = (((plan.days || {})[session.day] || {}).exercises || []).map((ex) => ex.id).filter((id) => id !== slot);
  const skip = [...dayIds, ...sessionExercises(plan, session).filter((ex) => !ex.swappedAway).map((ex) => ex.id)];
  const own = (ex) => known.find((k) => k.id === ex.id) || ex;
  if (norm(query)) {
    const rest = SAME_WORK.flat().filter((ex, i, all) => own(ex) === ex && all.findIndex((x) => x.id === ex.id) === i);
    return findExercises([...known, ...rest], query, skip);
  }
  const group = (SAME_WORK.find((g) => g[0].id === slot) || SAME_WORK.find((g) => g.some((ex) => ex.id === slot)) || []).map(own);
  const before = (ex) => (ex.id === slot ? 2 : lastEntry(data, ex.id, null) ? 1 : 0);
  const back = known.filter((ex) => ex.id === slot && !group.some((x) => x.id === slot));
  return [...back, ...group].filter((ex) => !skip.includes(ex.id)).sort((x, y) => before(y) - before(x));
}

// Do `to` instead of `exercise` (as sessionExercises gives it) for the sets still to do, in this workout only.
// Sets already logged stay with the exercise they were done on. `to` keeps its own rep range when it has one.
export function swapExercise(session, exercise, to) {
  const entries = session.entries = session.entries || {};
  const slot = exercise.swapFor || exercise.id;
  const old = entries[exercise.id];
  const open = setRows(exercise, old) - doneSets(old).length;
  if (old) {
    old.sets = doneSets(old);
    if (!old.sets.length && !old.note) delete entries[exercise.id];
  }
  const own = to.max || (to.days || []).length;
  if (!entries[to.id] && to.id !== slot) {
    entries[to.id] = { name: to.name, note: '', sets: [], load: to.load, min: own ? to.min : exercise.min, max: own ? to.max : exercise.max, swapFor: slot };
  }
  if (entries[to.id]) for (let i = 0; i < open; i++) entries[to.id].sets.push({ w: null, r: null, rir: null });
  session.swaps = { ...session.swaps, [slot]: to.id };
  if (to.id === slot) delete session.swaps[slot];
}

// Every exercise the app has seen: the plan's (with the days they are in), then ones that only exist in the log.
export function knownExercises(plan, data) {
  const seen = new Map();
  for (const d of [...new Set([...(plan.rotation || []), ...Object.keys(plan.days || {})])]) {
    for (const ex of (plan.days[d] || {}).exercises || []) {
      if (seen.has(ex.id)) seen.get(ex.id).days.push(d); else seen.set(ex.id, { ...ex, load: loadOf(ex), days: [d] });
    }
  }
  for (const s of liveSessions(data).reverse()) { // newest first: an exercise outside the plan is as it was last time
    for (const [id, e] of Object.entries(s.entries || {})) {
      if (!seen.has(id)) seen.set(id, { id, name: e.name || id, sets: (e.sets || []).length, min: e.min || 0, max: e.max || 0, load: entryLoad(e, id), days: [] });
    }
  }
  return [...seen.values()];
}

// Search by typing: every word must be in the name. `skipIds` leaves out the ones already in the workout.
export function findExercises(known, query, skipIds = []) {
  const words = norm(query).split(' ').filter(Boolean);
  return known.filter((ex) => !skipIds.includes(ex.id) && words.every((w) => norm(ex.name).includes(w)));
}

// A typed name that is a known exercise (capitals and spacing aside) is that exercise, so its history stays in one place.
export function sameExercise(known, name) {
  return known.find((ex) => norm(ex.name) === norm(name)) || null;
}

// An id for a new exercise: readable, and never one already in use ("cable-fly", then "cable-fly-2").
export function newExerciseId(name, taken) {
  const used = new Set(taken);
  const slug = norm(name).normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'exercise';
  let id = slug;
  for (let n = 2; used.has(id) || id in {}; n++) id = `${slug}-${n}`;
  return id;
}

// Every id in use: the plan's, and every workout's, deleted ones too (a delete can still be on its way to another device).
export function takenIds(plan, data) {
  const ids = new Set();
  for (const day of Object.values((plan && plan.days) || {})) for (const ex of day.exercises || []) ids.add(ex.id);
  for (const s of (data && data.sessions) || []) for (const id of Object.keys(s.entries || {})) ids.add(id);
  return ids;
}

// The stamp for a plan edit made on this device: the time, so the newest plan wins a sync. A device that
// has never synced has not seen the plan on the server, so its edits get no newer stamp and the server's plan wins.
export function planStamp(plan, now, lastSync) {
  return lastSync ? now : ((plan && plan.updatedAt) || 0);
}

// Plan edits give back a new plan with the given stamp, or the same plan when nothing changed.
const copyPlan = (plan, now) => ({ ...JSON.parse(JSON.stringify(plan)), updatedAt: now });

export function addToPlan(plan, day, exercise, now) {
  if (!plan.days[day] || plan.days[day].exercises.some((ex) => ex.id === exercise.id)) return plan;
  const next = copyPlan(plan, now);
  next.days[day].exercises.push({ ...exercise, added: true }); // marked, so only these can be removed again in the app
  return next;
}

export function removeFromPlan(plan, day, id, now) {
  if (!plan.days[day] || !plan.days[day].exercises.some((ex) => ex.id === id)) return plan;
  const next = copyPlan(plan, now);
  next.days[day].exercises = next.days[day].exercises.filter((ex) => ex.id !== id);
  return next;
}

// The same exercise can be in several days: its weight means the same in all of them.
export function setPlanLoad(plan, id, load, now) {
  if (!Object.values(plan.days).some((day) => day.exercises.some((ex) => ex.id === id))) return plan;
  const next = copyPlan(plan, now);
  for (const day of Object.values(next.days)) for (const ex of day.exercises) if (ex.id === id) ex.load = load;
  return next;
}
