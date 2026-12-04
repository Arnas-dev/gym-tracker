// Pure logic: no DOM, no network. Tested in tests/core.test.mjs.

export const DEFAULT_PLAN = {
  updatedAt: 0,
  rotation: ['A', 'B', 'C'],
  days: {
    A: { title: 'Upper', exercises: [
      { id: 'chest-press', name: 'Machine Chest Press', sets: 3, min: 8, max: 12 },
      { id: 'cs-row', name: 'Chest-Supported Row', sets: 3, min: 8, max: 12 },
      { id: 'pulldown', name: 'Lat Pulldown', sets: 2, min: 10, max: 12, note: 'Medium grip' },
      { id: 'incline-db', name: 'Incline DB Press', sets: 2, min: 8, max: 12, note: 'kg per dumbbell' },
      { id: 'lateral-raise', name: 'Lateral Raise Machine', sets: 2, min: 12, max: 15 },
      { id: 'curl', name: 'Biceps Curl', sets: 2, min: 10, max: 15, note: 'Alternate with skull crusher' },
      { id: 'skull-crusher', name: 'Skull Crusher', sets: 2, min: 10, max: 15 },
      { id: 'calf-raise', name: 'Calf Raise', sets: 2, min: 12, max: 20 },
    ] },
    B: { title: 'Legs + Shoulders', exercises: [
      { id: 'squat', name: 'Barbell Squat', sets: 3, min: 6, max: 10, note: 'Rest 3 min. Breathe at the top of every rep' },
      { id: 'rdl', name: 'Romanian Deadlift', sets: 2, min: 8, max: 12, note: 'Breathe at the top of every rep' },
      { id: 'leg-curl', name: 'Leg Curl', sets: 2, min: 10, max: 15, note: 'Seated if available' },
      { id: 'leg-ext', name: 'Leg Extension', sets: 2, min: 10, max: 15 },
      { id: 'lateral-raise', name: 'Lateral Raise Machine', sets: 2, min: 12, max: 15 },
      { id: 'calf-raise', name: 'Calf Raise', sets: 2, min: 12, max: 20 },
      { id: 'crunch', name: 'Crunch Machine', sets: 2, min: 10, max: 15 },
    ] },
    C: { title: 'Full Body', exercises: [
      { id: 'pullups', name: 'Pull-ups (or Pulldown)', sets: 3, min: 6, max: 12, note: 'Weight = added kg' },
      { id: 'chest-or-dips', name: 'Machine Chest Press or Dips', sets: 2, min: 8, max: 12, note: 'Dips 8–15. Say which in the note' },
      { id: 'leg-press', name: 'Leg Press (horizontal)', sets: 3, min: 10, max: 15, note: 'Log the seat setting' },
      { id: 'leg-curl', name: 'Leg Curl', sets: 2, min: 10, max: 15, note: 'Seated if available' },
      { id: 'rear-delt', name: 'Rear Delt Fly', sets: 2, min: 12, max: 15, note: 'Reverse pec deck' },
      { id: 'curl', name: 'Biceps Curl', sets: 2, min: 10, max: 15, note: 'Alternate with overhead triceps' },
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

// What set `i` starts from before anything is typed: the weight just used today,
// else last time's; the reps of the same set last time, else today's set before it.
// Whatever the set already holds is kept.
export function suggestSet(entry, i, last) {
  const sets = (entry && entry.sets) || [];
  const own = sets[i] || {};
  const ref = previousSet(last, i);
  let before = null;
  for (let j = Math.min(i, sets.length) - 1; j >= 0 && !before; j--) if (isLogged(sets[j])) before = sets[j];
  let w = has(own.w) ? own.w : null;
  if (w === null && !has(own.r)) w = before ? (has(before.w) ? before.w : null) : (ref && has(ref.w) ? ref.w : null);
  let r = has(own.r) ? own.r : null;
  if (r === null) r = ref ? ref.r : (before ? before.r : null);
  return { w, r, rir: has(own.rir) ? own.rir : null };
}

// How a set's row looks, from what is stored: logged, typed (numbers saved but not logged yet) or todo.
export function setLook(set) {
  if (isLogged(set)) return 'logged';
  return set && (has(set.r) || has(set.w)) ? 'typed' : 'todo';
}

// The numbers a set's row shows. A workout in progress suggests them for the sets still
// to do; a finished one shows only what was saved.
export function rowView(entry, i, last, finished) {
  const set = (entry && entry.sets && entry.sets[i]) || {};
  const v = finished || isLogged(set) ? { w: has(set.w) ? set.w : null, r: has(set.r) ? set.r : null } : suggestSet(entry, i, last);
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

// The plan's progression rule, applied to the last time this exercise was done.
export function hint(exercise, last) {
  if (!exercise.max) return last ? 'Beat last time' : 'As many clean reps as you can';
  if (!last) return `Week 1: pick a weight where you reach ${exercise.min} reps with 2–3 left`;
  const sets = doneSets(last.entry);
  if (!sets.length) return '';
  const top = Math.max(...sets.map((st) => (st.w === null || st.w === undefined ? 0 : st.w)));
  const topLabel = top ? `${top}` : 'the same weight';
  if (sets.length >= exercise.sets && sets.every((st) => st.r >= exercise.max)) {
    return `All sets hit ${exercise.max}: add the smallest step to ${topLabel}`;
  }
  if (sets[0].r < exercise.min) return `First set was under ${exercise.min}: drop a step from ${topLabel}`;
  return `Stay at ${topLabel}, beat last time's reps`;
}

function csvCell(v) {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(data, plan) {
  const rows = [['date', 'day', 'exercise', 'set', 'weight_kg', 'reps', 'reps_left', 'exercise_note', 'session_note', 'minutes']];
  for (const s of liveSessions(data)) {
    const mins = s.finishedAt && s.startedAt && s.finishedAt - s.startedAt >= 60000 ? Math.round((s.finishedAt - s.startedAt) / 60000) : '';
    const order = (plan.days[s.day] ? plan.days[s.day].exercises.map((e) => e.id) : []);
    const ids = [...order.filter((id) => s.entries[id]), ...Object.keys(s.entries).filter((id) => !order.includes(id))];
    for (const id of ids) {
      const e = s.entries[id];
      doneSets(e).forEach((st, i) => {
        rows.push([s.date, s.day, e.name || id, i + 1, st.w, st.r, st.rir, e.note || '', s.note || '', mins]);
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
