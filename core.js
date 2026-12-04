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

export function doneSets(entry) {
  return ((entry && entry.sets) || []).filter((st) => st.r !== null && st.r !== undefined && st.r !== '');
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
