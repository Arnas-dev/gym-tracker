import {
  DEFAULT_PLAN, emptyData, mergeData, liveSessions, nextDay, closeStale, parseNum, doneSets,
  lastEntry, formatSets, advice, stepFor, toCsv, utf8ToB64, b64ToUtf8, sameContent,
  isLogged, previousSet, setRows, firstOpenSet, nextOpenExercise, sessionProgress,
  restSeconds, clock, exerciseHistory, settleDrafts, has, setLook, rowView,
  LOADS, loadLabel, nextLoad, defaultLoad, loadOf, entryLoad, isEmptyEntry, sessionExercises, knownExercises,
  findExercises, sameExercise, newExerciseId, takenIds, planStamp, addToPlan, removeFromPlan, setPlanLoad,
  swapOptions, swapExercise,
} from './core.js';

// ---------- storage (prefixed: every repo on this github.io origin shares localStorage)
const K = 'gymlog:';
const store = {
  get(k, d) { try { const v = localStorage.getItem(K + k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(K + k, JSON.stringify(v)); } catch { /* full or blocked */ } },
  del(k) { try { localStorage.removeItem(K + k); } catch { /* blocked */ } },
};

let data = store.get('data', emptyData());
// On <name>.github.io the owner is <name>; the data repo is named after this app's repo.
const pagesOwner = location.hostname.endsWith('.github.io') ? location.hostname.split('.')[0] : '';
let settings = { owner: pagesOwner, repo: pagesOwner ? 'gym-tracker-data' : '', path: 'data.json', branch: 'main', token: '', rest: true, ...store.get('settings', {}) };
let meta = { dirty: false, lastSync: 0, lastError: '', ...store.get('meta', {}) };
let edits = 0;

const plan = () => data.plan || DEFAULT_PLAN;
const configured = () => !!(settings.owner && settings.repo && settings.token);
const save = () => store.set('data', data);
const saveMeta = () => store.set('meta', meta);
const getSession = (id) => (data.sessions || []).find((s) => s.id === id);
const stamp = () => planStamp(plan(), Date.now(), meta.lastSync);
const changePlan = (next) => { if (next !== plan()) data.plan = next; };

function touched() {
  edits++;
  meta.dirty = true;
  saveMeta();
  save();
  scheduleSync(4000);
}

// ---------- helpers
const $ = (sel, root = document) => root.querySelector(sel);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = (n) => String(n).padStart(2, '0');
const today = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const hhmm = (t) => { const d = new Date(t); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const niceDate = (iso) => new Date(iso + 'T12:00:00').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
const range = (ex) => (ex.max ? `${ex.sets} × ${ex.min}–${ex.max}` : `${ex.sets} × max`);
// null when the times weren't recorded (a session added afterwards has start = finish)
const minutes = (s) => (s.finishedAt && s.startedAt && s.finishedAt - s.startedAt >= 60000 ? Math.round((s.finishedAt - s.startedAt) / 60000) : null);
const sets = (n) => `${n} ${n === 1 ? 'set' : 'sets'}`;
const setCount = (s) => Object.values(s.entries || {}).reduce((n, e) => n + doneSets(e).length, 0);

// ---------- GitHub sync
function apiUrl() {
  const p = settings.path.split('/').map(encodeURIComponent).join('/');
  return `https://api.github.com/repos/${encodeURIComponent(settings.owner)}/${encodeURIComponent(settings.repo)}/contents/${p}`;
}

async function gh(method, body, accept = 'application/vnd.github+json') {
  const url = method === 'GET' ? `${apiUrl()}?ref=${encodeURIComponent(settings.branch)}` : apiUrl();
  return fetch(url, {
    method,
    cache: 'no-store',
    headers: {
      Authorization: `Bearer ${settings.token}`,
      Accept: accept,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

async function errText(res) {
  let msg = '';
  try { msg = (await res.json()).message || ''; } catch { /* not json */ }
  if (res.status === 401) return 'GitHub says the token is wrong or expired (401).';
  if (res.status === 403) return `GitHub refused: ${msg || 'no permission'} (403). Check the token has Contents read and write.`;
  if (res.status === 404) return 'Repo or file not found (404). Check owner, repo, branch, and that the token can access this repo.';
  return `GitHub error ${res.status}: ${msg}`;
}

async function fetchRemote() {
  const res = await gh('GET');
  if (res.status === 404) {
    // Tell "file missing" (fine, we create it) from "repo not visible" (an error).
    const repoRes = await fetch(`https://api.github.com/repos/${encodeURIComponent(settings.owner)}/${encodeURIComponent(settings.repo)}`, {
      cache: 'no-store', headers: { Authorization: `Bearer ${settings.token}`, Accept: 'application/vnd.github+json' },
    });
    if (!repoRes.ok) throw new Error(await errText(repoRes));
    return { data: null, sha: null };
  }
  if (!res.ok) throw new Error(await errText(res));
  const j = await res.json();
  let text;
  if (j.encoding === 'base64' && j.content) text = b64ToUtf8(j.content);
  else {
    const raw = await gh('GET', null, 'application/vnd.github.raw+json'); // files over 1 MB
    if (!raw.ok) throw new Error(await errText(raw));
    text = await raw.text();
  }
  let parsed;
  try { parsed = JSON.parse(text); } catch { throw new Error(`${settings.path} on GitHub is not valid JSON. Nothing was overwritten.`); }
  return { data: parsed, sha: j.sha };
}

let syncing = false;
let syncAgain = false;
let syncTimer = null;
let retryDelay = 5000;

function scheduleSync(ms) {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => sync(), ms);
}

async function sync() {
  if (!configured()) { renderStatus(); return; }
  if (!navigator.onLine) { renderStatus(); return; }
  if (syncing) { syncAgain = true; return; }
  syncing = true;
  const editsAtStart = edits;
  renderStatus('Syncing…');
  try {
    for (let attempt = 0; ; attempt++) {
      const remote = await fetchRemote();
      const merged = mergeData(data, remote.data);
      if (!remote.data || !sameContent(merged, remote.data)) {
        const res = await gh('PUT', {
          message: `Log update ${new Date().toISOString().slice(0, 16)}`,
          content: utf8ToB64(JSON.stringify(merged, null, 1) + '\n'),
          branch: settings.branch,
          ...(remote.sha ? { sha: remote.sha } : {}),
        });
        if ((res.status === 409 || res.status === 422) && attempt < 3) continue; // someone wrote in between: fetch, merge, retry
        if (!res.ok) throw new Error(await errText(res));
      }
      data = mergeData(data, merged); // keeps edits made while this ran
      save();
      meta.lastSync = Date.now();
      meta.lastError = '';
      meta.netFail = false;
      meta.dirty = edits !== editsAtStart;
      retryDelay = 5000;
      saveMeta();
      break;
    }
  } catch (e) {
    if (e instanceof TypeError) {
      // No answer from GitHub (weak signal): not the user's problem to fix, just try again later.
      meta.netFail = true;
      saveMeta();
      scheduleSync(retryDelay);
      retryDelay = Math.min(retryDelay * 3, 300000);
    } else {
      meta.lastError = e.message || String(e);
      saveMeta();
    }
  } finally {
    syncing = false;
    renderStatus();
    if ((syncAgain || meta.dirty) && !meta.lastError && !meta.netFail) { syncAgain = false; scheduleSync(1500); }
    if (location.hash === '' || location.hash === '#/') renderHome(); // a merge can change which day is next
  }
}

// ---------- export
async function exportFile(name, text, type) {
  const file = new File([text], name, { type });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

// ---------- views
const app = () => $('#app');
const bar = () => $('#bar');
const CHEV = '<svg class="chev" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5l7 7-7 7"/></svg>';
const SWAP = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8h15l-4-4M20 16H5l4 4"/></svg>';
const CHECK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';

function chrome(title, back) {
  $('#title').textContent = title;
  $('#back').hidden = !back;
  if (back) $('#back').href = back;
  $('#gear').hidden = !!back;
}

function renderStatus(text) {
  const el = $('#status');
  if (!el) return;
  let msg; let cls = '';
  if (text) msg = text;
  else if (!configured()) { msg = 'Sync not set up'; cls = 'warn'; }
  else if (meta.lastError) { msg = 'Sync failed'; cls = 'bad'; }
  else if (meta.netFail) msg = 'No connection: will retry';
  else if (meta.dirty) msg = navigator.onLine ? 'Waiting to sync…' : 'Offline: syncs later';
  else if (meta.lastSync) { msg = `Synced ${hhmm(meta.lastSync)}`; cls = 'ok'; }
  else msg = 'Not synced yet';
  el.textContent = msg;
  el.className = 'status ' + cls;
}

let toastTimer = null;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3500);
}

function openSession() {
  return liveSessions(data).filter((s) => !s.finishedAt).pop();
}

const exercisesFor = (s) => sessionExercises(plan(), s);
const adviceFor = (ex, last) => advice(ex, last, stepFor(data, ex));

// ---------- home
function renderHome() {
  chrome('Gym Log', null);
  const p = plan();
  const open = openSession();
  const day = open ? open.day : nextDay(data, p);
  const exs = open ? exercisesFor(open) : (p.days[day]?.exercises || []);
  const prog = sessionProgress(open || {}, exs);
  const before = liveSessions(data).filter((s) => s.finishedAt && s.day === day).pop();
  app().innerHTML = `
    <section class="hero${open ? ' live' : ''}">
      <p class="label">${open ? 'In progress' : 'Next up'}</p>
      <h2>Day ${esc(day)}<span>${esc(p.days[day]?.title || '')}</span></h2>
      <p class="muted small">${open
        ? `Started ${hhmm(open.startedAt)} · ${prog.done} of ${prog.total} sets logged`
        : `${exs.length} exercises · ${prog.total} sets · ${before ? `last done ${esc(niceDate(before.date))}` : 'first time'}`}</p>
      <p class="names">${exs.map((e) => esc(e.name)).join(' · ')}</p>
      ${open
        ? `<a class="primary big btn" href="#/s/${esc(open.id)}">Continue Day ${esc(day)}</a>`
        : `<button class="primary big" data-start="${esc(day)}">Start Day ${esc(day)}</button>`}
    </section>
    <div class="others">
      ${p.rotation.filter((d) => d !== day).map((d) => `<button class="other" data-start="${esc(d)}"><strong>Day ${esc(d)}</strong><span>${esc(p.days[d]?.title || '')}</span></button>`).join('')}
    </div>
    <h2>Recent</h2>
    <div id="history" class="list"></div>
    <a class="rowlink" href="#/x">Exercise history ${CHEV}</a>`;
  renderHomeList();
}

function renderHomeList() {
  const el = $('#history');
  if (!el) return;
  const p = plan();
  const list = liveSessions(data).filter((s) => s.finishedAt).reverse();
  el.innerHTML = list.length ? list.slice(0, 60).map((s) => {
    const m = minutes(s);
    return `<a class="hist" href="#/s/${esc(s.id)}">
      <span><strong>${esc(niceDate(s.date))}</strong><span class="sub">Day ${esc(s.day)}${p.days[s.day]?.title ? ` · ${esc(p.days[s.day].title)}` : ''}</span></span>
      <span class="side">${sets(setCount(s))}${m !== null ? ` · ${m} min` : ''} ${CHEV}</span></a>`;
  }).join('') : '<p class="muted">No workouts yet. Start one above.</p>';
}

function startDay(day) {
  const open = openSession();
  if (open && open.day === day) { location.hash = `#/s/${open.id}`; return; }
  const now = Date.now();
  const s = { id: uid(), date: today(), day, startedAt: now, finishedAt: null, updatedAt: now, entries: {}, note: '' };
  data.sessions.push(s);
  touched();
  location.hash = `#/s/${s.id}`;
}

// ---------- session
// What is open on screen. Never saved with the log: opening a card is not an edit.
// `panel` is the set whose reps-left strip was opened by hand (null: the strip sits under the next set to do).
// `add` is the "Add exercise" panel while it is open (null: closed).
// `swap` is what is typed in the open exercise's "Swap" list while that is open (null: closed).
let ui = { sid: null, open: null, panel: null, armed: false, add: null, swap: null, swapOn: null };
let armTimer = null;

const blankSets = (n) => Array.from({ length: n }, () => ({ w: null, r: null, rir: null }));

// An entry remembers what its weights mean, so a later change of the plan never rewrites this workout.
function ensureEntry(s, ex) {
  s.entries = s.entries || {};
  if (!s.entries[ex.id]) s.entries[ex.id] = { name: ex.name, note: '', sets: blankSets(ex.sets), load: loadOf(ex) };
  return s.entries[ex.id];
}

const leftText = (rir) => (rir === 4 ? '4+' : String(rir));
// Beside a list of sets: nothing for a plain total, so logs without the field read as they always did.
const loadNote = (load) => (load === 'total' ? '' : loadLabel(load));

function stripHtml(st, n) {
  const chips = [0, 1, 2, 3, 4].map((k) => `<button type="button" data-rir="${k}" aria-pressed="${st.rir === k}" aria-label="${k === 4 ? '4 or more' : k} reps left">${leftText(k)}</button>`).join('');
  return `<div class="strip" role="group" aria-label="Set ${n} reps left"><span class="lab">reps left</span><span class="seg">${chips}</span>
    ${has(st.w) || has(st.r) || has(st.rir) ? '<button type="button" class="link" data-clear>Clear</button>' : ''}</div>`;
}

// One line per set: number, last time, kg, reps, reps left, check.
// `was` is what last time's weight meant, when that is not what it means today.
function rowHtml(s, ex, entry, i, last, next, strip, was, target) {
  const st = (entry && entry.sets[i]) || {};
  const v = rowView(entry, i, last, !!s.finishedAt, target);
  const logged = v.look === 'logged';
  const ref = previousSet(last, i);
  const n = i + 1;
  return `<div class="set ${v.look}${i === next ? ' next' : ''}" data-ex="${esc(ex.id)}" data-i="${i}"${logged ? '' : ' data-fresh="1"'}>
    <span class="n">${n}</span>
    <span class="prev">${ref ? `${esc(has(ref.w) ? ref.w : 'BW')}×${esc(ref.r)}${has(ref.w) && was ? `<small>${was}</small>` : ''}${has(ref.rir) ? `<small>${leftText(ref.rir)} left</small>` : ''}` : '–'}</span>
    <input class="w" inputmode="decimal" autocomplete="off" enterkeyhint="next" placeholder="kg" value="${v.w ?? ''}" aria-label="Set ${n} weight in kg">
    <input class="r" inputmode="numeric" pattern="[0-9]*" autocomplete="off" enterkeyhint="done" placeholder="${ex.max ? `${ex.min}–${ex.max}` : 'reps'}" value="${v.r ?? ''}" aria-label="Set ${n} reps">
    <button type="button" class="left" data-panel aria-expanded="${strip}" aria-label="Set ${n} reps left${has(st.rir) ? `: ${leftText(st.rir)}` : ''}">${has(st.rir) ? leftText(st.rir) : '–'}</button>
    <button type="button" class="tick" data-log aria-label="${logged ? `Set ${n} is logged. Options` : `Log set ${n}`}">${CHECK}</button>
    ${strip ? stripHtml(st, n) : ''}
  </div>`;
}

function exHtml(s, ex) {
  const entry = s.entries && s.entries[ex.id];
  const rows = setRows(ex, entry);
  const done = doneSets(entry).length;
  const isOpen = ui.open === ex.id;
  const next = s.finishedAt ? -1 : firstOpenSet(ex, entry);
  const full = rows > 0 && firstOpenSet(ex, entry) === -1;
  const head = `<button type="button" class="ex-head" data-open="${esc(ex.id)}" aria-expanded="${isOpen}">
      <span class="ring${full ? ' full' : ''}" style="--p:${rows ? Math.round((done / rows) * 100) : 0}">${full ? CHECK : `<span>${done}/${rows}</span>`}</span>
      <span class="ex-name"><strong>${esc(ex.name)}</strong><span class="sub">${done ? esc(formatSets(entry)) : esc(range(ex))}</span></span>
      ${CHEV}</button>`;
  if (!isOpen) return `<section class="ex" data-ex="${esc(ex.id)}">${head}</section>`;
  const last = lastEntry(data, ex.id, s.id);
  const strip = ui.panel !== null ? ui.panel : next; // one strip at a time
  const load = entry ? entryLoad(entry, ex.id) : loadOf(ex);
  const lastLoad = last ? entryLoad(last.entry, ex.id) : load;
  const todo = adviceFor(ex, last);
  const planned = ex.swapFor ? (plan().days[s.day]?.exercises || []).find((x) => x.id === ex.swapFor) : null;
  const canSwap = !s.finishedAt && !ex.extra && !ex.swappedAway && !full;
  // Taking an exercise out again: one added to this workout only while nothing is typed in it,
  // one that was kept in the day at any time (what is logged of it stays in this workout).
  const remove = ex.added ? `<button type="button" class="link quiet" data-unkeep="${esc(ex.id)}">Remove from Day ${esc(s.day)}</button>`
    : ex.extra && isEmptyEntry(entry) ? `<button type="button" class="link quiet" data-remove="${esc(ex.id)}">Remove from this workout</button>` : '';
  return `<section class="ex open" data-ex="${esc(ex.id)}">${head}
    <div class="ex-body">
      ${ex.note || done ? `<p class="plan-note">${esc([done ? range(ex) : '', ex.note].filter(Boolean).join(' · '))}</p>` : ''}
      ${planned ? `<p class="plan-note">Instead of ${esc(planned.name)}, this workout only</p>` : ''}
      <div class="advice"><p class="hint">${esc(todo.text)}</p>
        ${canSwap ? `<button type="button" class="swap" data-swap aria-expanded="${ui.swap !== null}">${SWAP}Swap</button>` : ''}</div>
      ${canSwap && ui.swap !== null ? swapHtml(s, ex) : ''}
      ${last ? `<a class="last" href="#/x/${encodeURIComponent(ex.id)}"><span>Last time · ${esc(niceDate(last.session.date))}${last.entry.note ? ` · ${esc(last.entry.note)}` : ''}</span>${CHEV}</a>` : ''}
      <div class="cols"><span>Set</span><span>Last</span>
        <button type="button" class="unit" data-load="${esc(ex.id)}" aria-label="${esc(ex.name)}: the weight is ${loadLabel(load)}. Tap to change">kg <b>${loadLabel(load)}</b></button>
        <span>Reps</span><span>Left</span><span></span></div>
      ${Array.from({ length: rows }, (_, i) => rowHtml(s, ex, entry, i, last, next, i === strip, lastLoad === load ? '' : loadLabel(lastLoad), todo.w)).join('')}
      <div class="ex-tools">
        <button type="button" class="link" data-addset="${esc(ex.id)}">+ set</button>
        ${entry && entry.sets.length > 1 ? `<button type="button" class="link" data-rmset="${esc(ex.id)}">− set</button>` : ''}
        <input class="note" data-note="${esc(ex.id)}" placeholder="Note (machine, seat…)" value="${esc(entry?.note || '')}" aria-label="${esc(ex.name)} note">
      </div>
      ${remove}
    </div>
  </section>`;
}

// ----- "Swap": what to do instead when the machine is taken. One tap on a name swaps it.
function swapListHtml(s, ex) {
  const name = ui.swap.trim();
  const found = swapOptions(plan(), data, s, ex, name);
  const isNew = name && !sameExercise([...found, ...allExercises()], name);
  return `${found.slice(0, 6).map((x) => {
    const last = lastEntry(data, x.id, s.id);
    return `<button type="button" class="pick" data-swapto="${esc(x.id)}"><strong>${esc(x.name)}</strong><span class="sub">${esc(x.id === ex.swapFor ? 'Planned' : last ? formatSets({ sets: doneSets(last.entry).slice(0, 1) }) : 'New')}</span></button>`;
  }).join('')}
    ${isNew ? `<button type="button" class="pick" data-swapnew><strong>Use “${esc(name)}”</strong><span class="sub">New</span></button>` : ''}
    ${name && !found.length && !isNew ? '<p class="muted small">Already in this day</p>' : ''}`;
}

function swapHtml(s, ex) {
  return `<div class="swapp" role="group" aria-label="Do instead of ${esc(ex.name)}">
    <input id="sname" autocomplete="off" autocapitalize="words" autocorrect="off" enterkeyhint="done" placeholder="Tap one, or type another" value="${esc(ui.swap)}" aria-label="Another exercise">
    <div id="swaplist">${swapListHtml(s, ex)}</div>
  </div>`;
}

// ----- "Add exercise": a row at the end of the workout that opens into a small form
// What the weight means in the form: what was tapped, else what a known exercise of that name has now, else the default.
const addLoad = (a) => a.load || (sameExercise(knownExercises(plan(), data), a.name) || {}).load || defaultLoad(null, a.name);

function pickListHtml(exs) {
  const a = ui.add;
  if (a.pick) return '';
  const known = knownExercises(plan(), data);
  const found = findExercises(known, a.name, exs.map((ex) => ex.id));
  const isNew = a.name.trim() && !sameExercise(known, a.name);
  return `${found.slice(0, 5).map((ex) => `<button type="button" class="pick" data-pick="${esc(ex.id)}">
      <strong>${esc(ex.name)}</strong><span class="sub">${esc([ex.days.length ? `Day ${ex.days.join(', ')}` : 'Not in a day', loadNote(ex.load)].filter(Boolean).join(' · '))}</span></button>`).join('')}
    ${found.length > 5 ? `<p class="muted small">${found.length - 5} more: type to find them</p>` : ''}
    ${isNew ? `<p class="muted small">${found.length ? `Or add “${esc(a.name.trim())}” as a new exercise` : `“${esc(a.name.trim())}” will be a new exercise`}</p>` : ''}`;
}

function addHtml(s, exs) {
  const a = ui.add;
  if (!a) return '<div class="addx"><button type="button" class="addrow" data-add>+ Add exercise</button></div>';
  const num = (id, label, v) => `<label>${label}<input id="${id}" class="num" inputmode="numeric" pattern="[0-9]*" autocomplete="off" enterkeyhint="done" value="${v || ''}"></label>`;
  return `<div class="addx"><div class="addp" role="group" aria-label="Add exercise">
    <input id="aname" autocomplete="off" autocapitalize="words" autocorrect="off" enterkeyhint="done" placeholder="Search, or type a new exercise" value="${esc(a.name)}" aria-label="Exercise name">
    <div id="alist" class="alist">${pickListHtml(exs)}</div>
    <div class="arow">${num('asets', 'Sets', a.sets)}${num('amin', 'Reps from', a.min)}${num('amax', 'to', a.max)}</div>
    <div class="aload"><span class="lab">The weight is</span>
      <span class="seg" id="aload" role="group" aria-label="The weight is">${LOADS.map((l) => `<button type="button" data-aload="${l}" aria-pressed="${addLoad(a) === l}">${loadLabel(l)}</button>`).join('')}</span></div>
    <button type="button" class="switch-row" id="akeep" role="switch" aria-checked="${a.keep}">
      <span>Keep in Day ${esc(s.day)} from now on<span class="sub">Off: only in this workout</span></span><span class="switch"></span></button>
    <div class="tools"><button type="button" data-addcancel>Cancel</button><button type="button" class="primary" data-adddo>Add</button></div>
  </div></div>`;
}

// ----- rest timer: lives in meta so it survives a reload; never touches the log
function restLeft() {
  const r = meta.rest;
  if (!r || r.sid !== ui.sid) return null;
  const left = (r.end - Date.now()) / 1000;
  if (left < -120) { meta.rest = null; saveMeta(); return null; } // nobody dismissed it: stop showing
  return left;
}

let restTick = null;
function startRest(seconds) {
  if (settings.rest === false) return;
  meta.rest = { sid: ui.sid, end: Date.now() + seconds * 1000, total: seconds };
  saveMeta();
}
function stopTick() { clearInterval(restTick); restTick = null; }

function drawBar() {
  const s = getSession(ui.sid);
  const el = bar();
  if (!s || s.deleted) { el.hidden = true; return; }
  const exs = exercisesFor(s);
  const prog = sessionProgress(s, exs);
  const m = minutes(s);
  const left = s.finishedAt ? null : restLeft();
  const pct = (n, of) => (of ? Math.max(0, Math.min(100, (n / of) * 100)) : 0);
  let inner; let cls = 'bar';
  if (s.finishedAt) {
    inner = `<div class="bar-info"><strong>${sets(prog.done)}</strong><span>${m !== null ? `${m} min` : 'Times not recorded'}</span></div>
      <a class="primary btn" href="#/">Done</a>`;
  } else if (ui.armed) {
    inner = prog.done
      ? `<div class="bar-info"><strong>${sets(prog.total - prog.done)} not logged</strong><span>They stay empty</span></div><button type="button" class="primary" id="finish">Finish anyway</button>`
      : '<div class="bar-info"><strong>Nothing logged</strong><span>This workout will be removed</span></div><button type="button" class="danger-fill" id="finish">Discard</button>';
  } else if (left !== null) {
    const over = left <= 0;
    cls += over ? ' over' : ' resting';
    inner = `<div class="rest"><span>${over ? 'Rest over' : 'Rest'}</span><strong id="clock">${over ? '+' + clock(-left) : clock(left)}</strong></div>
      ${over ? '' : '<button type="button" class="mini" data-rest="-15" aria-label="15 seconds less">−15</button><button type="button" class="mini" data-rest="15" aria-label="15 seconds more">+15</button>'}
      <button type="button" class="mini" data-rest="skip">${over ? 'OK' : 'Skip'}</button>
      <button type="button" class="primary" id="finish">Finish</button>`;
  } else {
    inner = `<div class="bar-info"><strong>${prog.done} / ${prog.total} sets</strong><span>${prog.done >= prog.total && prog.total ? 'All done' : `Started ${hhmm(s.startedAt)}`}</span></div>
      <button type="button" class="primary" id="finish">Finish</button>`;
  }
  const line = left !== null && left > 0 ? pct(left, meta.rest.total) : pct(prog.done, prog.total);
  el.className = cls;
  el.innerHTML = `<div class="bar-line"><i id="line" style="width:${line.toFixed(1)}%"></i></div><div class="bar-in">${inner}</div>`;
  el.hidden = false;
  document.body.classList.add('has-bar');
  if (left !== null && !restTick) restTick = setInterval(tickRest, 250);
  if (left === null) stopTick();
}

function tickRest() {
  if (ui.armed) return; // the bar shows the Finish question: leave it still under the finger
  const left = restLeft();
  const c = $('#clock');
  const wasOver = bar().classList.contains('over');
  if (left === null || !c || (left <= 0) !== wasOver) { // state changed: redraw the whole bar
    if (left !== null && left <= 0 && !wasOver && navigator.vibrate) navigator.vibrate(200);
    drawBar();
    return;
  }
  c.textContent = left <= 0 ? '+' + clock(-left) : clock(left);
  if (left > 0) $('#line').style.width = `${Math.min(100, (left / meta.rest.total) * 100).toFixed(1)}%`;
}

// The part of the screen a row can be seen in: under the top bar, above the keyboard or the bottom bar.
function visibleBand() {
  const vv = window.visualViewport;
  const keyboard = vv && vv.height < innerHeight - 120;
  return {
    top: $('.top').getBoundingClientRect().bottom + 8,
    bottom: (keyboard ? vv.offsetTop + vv.height : innerHeight - bar().offsetHeight) - 8,
  };
}

// Scroll just enough to show the open exercise: its heading when that is above the screen,
// else the next set to do above the bottom bar.
function revealOpen() {
  const card = $('.ex.open');
  if (!card) return;
  const { top, bottom } = visibleBand();
  const c = card.getBoundingClientRect();
  const t = ($('.set.next', card) || card).getBoundingClientRect();
  if (c.top < top) scrollBy(0, c.top - top);
  else if (t.bottom > bottom) scrollBy(0, Math.min(t.bottom - bottom, c.top - top));
}

// The row being typed in stays in sight when the keyboard comes up.
function keepVisible(row) {
  if (!row || !row.isConnected) return;
  const { top, bottom } = visibleBand();
  const r = row.getBoundingClientRect();
  if (r.bottom > bottom) scrollBy(0, r.bottom - bottom);
  else if (r.top < top) scrollBy(0, r.top - top);
}

function renderSession(id) {
  const s = getSession(id);
  if (!s || s.deleted) { location.hash = '#/'; return; }
  let exs = exercisesFor(s);
  const title = plan().days[s.day]?.title || '';
  chrome(`Day ${s.day}${title ? ` · ${title}` : ''}`, '#/');
  if (ui.sid !== id) ui = { sid: id, open: s.finishedAt ? null : nextOpenExercise(exs, s, null), panel: null, armed: false, add: null, swap: null, swapOn: null };
  ui.armed = false;

  const sid = s.id;
  const cur = () => getSession(sid);
  const exOf = (id2) => exs.find((x) => x.id === id2);

  const draw = (reveal) => {
    const sess = cur();
    exs = exercisesFor(sess); // exercises can be added and removed while the workout is open
    if (!exOf(ui.open)) ui.open = null;
    if (ui.swapOn !== ui.open) { ui.swap = null; ui.swapOn = ui.open; } // the list belongs to the exercise it was opened on
    const m = minutes(sess);
    const y = scrollY;
    app().innerHTML = `
      <div class="sess-meta">
        <label class="date">Date <input type="date" id="sdate" value="${esc(sess.date)}"></label>
        <span class="muted small">${sess.finishedAt && m === null ? 'Times not recorded' : `Started ${hhmm(sess.startedAt)}${sess.finishedAt ? ` · finished ${hhmm(sess.finishedAt)} · ${m} min` : ''}`}</span>
      </div>
      <div class="exs">${exs.map((ex) => exHtml(sess, ex)).join('')}${addHtml(sess, exs)}</div>
      <label class="snote">Workout note<textarea id="snote" rows="2" placeholder="How it felt, sleep, anything odd">${esc(sess.note || '')}</textarea></label>
      <button type="button" class="danger" id="del">Delete workout</button>`;
    scrollTo(0, y);
    drawBar();
    if (reveal) revealOpen();
  };
  draw(true);

  const edited = (sess) => { sess.updatedAt = Date.now(); touched(); };
  // Two taps for anything that removes: the first one asks, and the question goes away by itself.
  const arm = (t, text) => {
    const was = t.textContent;
    t.dataset.armed = '1';
    t.textContent = text;
    setTimeout(() => { if (t.isConnected) { delete t.dataset.armed; t.textContent = was; } }, 4000);
  };

  // The numbers in a row (typed or suggested).
  const read = (row) => {
    const r = parseNum($('.r', row).value);
    return { w: parseNum($('.w', row).value), r: r === null ? null : Math.max(0, Math.round(r)) };
  };
  const setOf = (sess, row) => {
    const entry = ensureEntry(sess, exOf(row.dataset.ex));
    const i = Number(row.dataset.i);
    while (entry.sets.length <= i) entry.sets.push({ w: null, r: null, rir: null });
    return entry.sets[i];
  };
  // Saved as you type. While the workout is going, a set not logged yet is kept as a draft
  // (done: false) until its check is tapped; in a finished workout typed numbers count at once.
  const keep = (sess, row, what) => {
    const st = setOf(sess, row);
    const v = read(row);
    if (what === 'w') st.w = v.w;
    if (what === 'r') { st.r = v.r; if (v.r !== null) st.w = v.w; } // the weight on screen belongs to these reps
    if (row.dataset.fresh && !sess.finishedAt && st.r !== null) st.done = false; else delete st.done;
    edited(sess);
    row.className = `set ${setLook(st)}${row.classList.contains('next') ? ' next' : ''}`; // no redraw: the field keeps its focus
  };

  app().oninput = (e) => {
    const t = e.target;
    const sess = cur();
    if (!sess) return;
    const row = t.closest('.set');
    if (row) {
      t.classList.remove('need');
      keep(sess, row, t.classList.contains('w') ? 'w' : 'r');
      drawBar();
      return;
    }
    if (ui.add && t.closest('.addp')) { // the form is not part of the log until Add is tapped
      const a = ui.add;
      if (t.id === 'aname') {
        t.classList.remove('need');
        if (a.pick) a.load = null; // typing on after a pick: a different exercise
        a.name = t.value;
        a.pick = null;
        $('#alist').innerHTML = pickListHtml(exs); // only the list: the field keeps its focus
        for (const b of $('#aload').children) b.setAttribute('aria-pressed', String(b.dataset.aload === addLoad(a)));
      } else if (t.id === 'asets') a.sets = parseNum(t.value);
      else if (t.id === 'amin') a.min = parseNum(t.value);
      else if (t.id === 'amax') a.max = parseNum(t.value);
      return;
    }
    if (t.id === 'sname') { // not part of the log until a name is tapped
      ui.swap = t.value;
      $('#swaplist').innerHTML = swapListHtml(sess, exOf(ui.open)); // only the list: the field keeps its focus
      return;
    }
    if (t.dataset.note) ensureEntry(sess, exOf(t.dataset.note)).note = t.value;
    else if (t.id === 'snote') sess.note = t.value;
    else if (t.id === 'sdate') { if (!t.value) return; sess.date = t.value; } else return;
    edited(sess);
  };
  app().onchange = (e) => { if (e.target.id === 'sdate') app().oninput(e); };

  app().onclick = (e) => {
    const t = e.target.closest('button');
    if (!t) return;
    const sess = cur();
    if (!sess) return;
    const row = t.closest('.set');
    const i = row ? Number(row.dataset.i) : null;
    const stored = row ? (sess.entries?.[row.dataset.ex]?.sets[i] || {}) : null;

    if (t.dataset.open) {
      ui.open = ui.open === t.dataset.open ? null : t.dataset.open;
      ui.panel = null;
      draw(true);
    } else if (t.dataset.panel !== undefined || (t.dataset.log !== undefined && isLogged(stored))) {
      // the reps-left chip, or the check of a logged set: its strip (reps left, Clear)
      ui.panel = ui.panel === i ? null : i;
      draw(false);
    } else if (t.dataset.log !== undefined) {
      const v = read(row);
      if (v.r === null) { $('.r', row).classList.add('need'); toast('Add the reps first'); return; }
      const ex = exOf(row.dataset.ex);
      const st = setOf(sess, row);
      Object.assign(st, v);
      delete st.done;
      edited(sess);
      ui.panel = null;
      const more = firstOpenSet(ex, sess.entries[ex.id]);
      const nextId = more === -1 ? nextOpenExercise(exs, sess, ex.id) : ex.id;
      if (!sess.finishedAt) {
        if (nextId) startRest(restSeconds(ex, exs.filter((x) => !x.swappedAway || x === ex).indexOf(ex))); // no rest after the last set of the day
        else { meta.rest = null; saveMeta(); }
        if (more === -1) ui.open = nextId; // exercise complete: on to the next one with sets to do
      }
      draw(true);
    } else if (t.dataset.rir !== undefined) {
      const st = setOf(sess, row);
      const n = Number(t.dataset.rir);
      st.rir = st.rir === n ? null : n;
      edited(sess);
      ui.panel = null;
      draw(false);
    } else if (t.dataset.clear !== undefined) {
      const st = setOf(sess, row);
      Object.assign(st, { w: null, r: null, rir: null });
      delete st.done;
      edited(sess);
      ui.panel = null;
      draw(false);
    } else if (t.dataset.addset || t.dataset.rmset) {
      const entry = ensureEntry(sess, exOf(t.dataset.addset || t.dataset.rmset));
      if (t.dataset.addset) entry.sets.push({ w: null, r: null, rir: null });
      else entry.sets.pop();
      ui.panel = null;
      edited(sess);
      draw(false);
    } else if (t.dataset.load) {
      // What the weight means. In a workout in progress it holds for the exercise from now on;
      // in a finished one it only corrects that workout's own record.
      const ex = exOf(t.dataset.load);
      const entry = ensureEntry(sess, ex);
      entry.load = nextLoad(entryLoad(entry, ex.id));
      if (!sess.finishedAt) changePlan(setPlanLoad(plan(), ex.id, entry.load, stamp()));
      edited(sess);
      draw(false);
    } else if (t.dataset.swap !== undefined) {
      ui.swap = ui.swap === null ? '' : null;
      draw(false);
    } else if (t.dataset.swapto || t.dataset.swapnew !== undefined) {
      const ex = exOf(ui.open);
      const name = ui.swap.trim().replace(/\s+/g, ' ');
      const to = t.dataset.swapto
        ? swapOptions(plan(), data, sess, ex, ui.swap).find((x) => x.id === t.dataset.swapto)
        : { id: newExerciseId(name, takenIds(plan(), data)), name, load: defaultLoad(null, name) };
      swapExercise(sess, ex, to);
      edited(sess);
      ui.open = to.id;
      ui.panel = null;
      toast(to.id === ex.swapFor ? `Back to ${to.name}` : `${to.name} for this workout`);
      draw(true);
    } else if (t.dataset.add !== undefined) {
      ui.add = { name: '', pick: null, sets: 2, min: 8, max: 12, load: null, keep: false };
      draw(false);
      $('#aname').focus();
    } else if (t.dataset.addcancel !== undefined) {
      ui.add = null;
      draw(false);
    } else if (t.dataset.pick) {
      const k = knownExercises(plan(), data).find((x) => x.id === t.dataset.pick);
      ui.add = { ...ui.add, name: k.name, pick: k.id, sets: k.sets || 2, min: k.min || 0, max: k.max || 0, load: k.load };
      draw(false);
    } else if (t.dataset.aload) {
      ui.add.load = t.dataset.aload;
      draw(false);
    } else if (t.id === 'akeep') {
      ui.add.keep = !ui.add.keep;
      t.setAttribute('aria-checked', String(ui.add.keep));
    } else if (t.dataset.adddo !== undefined) {
      const a = ui.add;
      const name = a.name.trim().replace(/\s+/g, ' ');
      if (!name) { $('#aname').classList.add('need'); toast('Name the exercise first'); return; }
      const known = knownExercises(plan(), data);
      const k = (a.pick && known.find((x) => x.id === a.pick)) || sameExercise(known, name);
      ui.add = null;
      ui.panel = null;
      if (k && exOf(k.id)) { // already here: open it instead of adding it twice
        ui.open = k.id;
        toast(`${k.name} is already in this workout`);
        draw(true);
        return;
      }
      const count = Math.min(10, Math.max(1, Math.round(a.sets || 2)));
      const min = Math.max(0, Math.round(a.min || 0));
      const max = Math.max(min, Math.round(a.max || 0));
      const ex = { id: k ? k.id : newExerciseId(name, takenIds(plan(), data)), name: k ? k.name : name, sets: count, min, max, load: addLoad(a) };
      sess.entries = sess.entries || {};
      sess.entries[ex.id] = { name: ex.name, note: '', sets: blankSets(count), load: ex.load, min, max };
      if (a.keep) changePlan(addToPlan(plan(), sess.day, { ...ex, ...(k && k.note ? { note: k.note } : {}), ...(k && k.rest ? { rest: k.rest } : {}) }, stamp()));
      edited(sess);
      ui.open = ex.id;
      toast(a.keep ? `Added and kept in Day ${sess.day}` : 'Added to this workout');
      draw(true);
    } else if (t.dataset.remove || t.dataset.unkeep) {
      const exId = t.dataset.remove || t.dataset.unkeep;
      if (t.dataset.remove && !isEmptyEntry(sess.entries?.[exId])) { toast('Clear its numbers first'); draw(false); return; } // typed since the row was drawn
      if (!t.dataset.armed) { arm(t, 'Tap again to remove'); return; }
      if (t.dataset.unkeep) changePlan(removeFromPlan(plan(), sess.day, exId, stamp()));
      // nothing typed is thrown away: an exercise with numbers in it stays in this workout
      if (sess.entries && sess.entries[exId] && isEmptyEntry(sess.entries[exId])) { delete sess.entries[exId]; sess.updatedAt = Date.now(); }
      touched();
      draw(false);
    } else if (t.id === 'del') {
      if (t.dataset.armed) {
        sess.deleted = true;
        sess.updatedAt = Date.now();
        touched();
        sync();
        location.hash = '#/';
      } else arm(t, 'Tap again to delete');
    }
  };

  bar().onclick = (e) => {
    const t = e.target.closest('button');
    if (!t) return;
    const sess = cur();
    if (!sess) return;
    if (t.dataset.rest) {
      if (t.dataset.rest === 'skip' || !meta.rest) meta.rest = null;
      else {
        const d = Number(t.dataset.rest);
        meta.rest.end = Math.max(Date.now(), meta.rest.end + d * 1000);
        meta.rest.total = Math.max(meta.rest.total + d, (meta.rest.end - Date.now()) / 1000, 1);
      }
      saveMeta();
      drawBar();
    } else if (t.id === 'finish') {
      if (settleDrafts(sess)) edited(sess); // numbers typed but not logged count: nothing typed is thrown away
      const prog = sessionProgress(sess, exs);
      if (prog.done < prog.total && !ui.armed) {
        // A second tap is asked for only when sets are still open: the bar is easy to hit by accident.
        ui.armed = true;
        draw(false);
        clearTimeout(armTimer);
        armTimer = setTimeout(() => { if (ui.sid === sid && ui.armed) { ui.armed = false; drawBar(); } }, 4000);
        return;
      }
      clearTimeout(armTimer);
      const now = Date.now();
      if (prog.done) {
        sess.finishedAt = now;
        sess.updatedAt = now;
        const m = minutes(sess);
        toast(`Day ${sess.day} saved · ${sets(prog.done)}${m !== null ? ` · ${m} min` : ''}`);
      } else {
        // Nothing logged: remove it (the same rule closeStale applies) so it never counts in the rotation.
        sess.deleted = true;
        sess.updatedAt = now;
        toast('Empty workout removed');
      }
      meta.rest = null;
      touched();
      sync();
      location.hash = '#/';
    }
  };
}

// ---------- exercise history
const allExercises = () => knownExercises(plan(), data);

function renderExercises() {
  chrome('Exercise history', '#/');
  app().innerHTML = `<div class="list">${allExercises().map((ex) => {
    const last = lastEntry(data, ex.id, null);
    return `<a class="hist" href="#/x/${encodeURIComponent(ex.id)}">
      <span><strong>${esc(ex.name)}</strong><span class="sub">${last ? esc([niceDate(last.session.date), formatSets(last.entry), loadNote(entryLoad(last.entry, ex.id))].filter(Boolean).join(' · ')) : 'Not logged yet'}</span></span>
      <span class="side">${CHEV}</span></a>`;
  }).join('')}</div>`;
}

function renderExercise(id, from) {
  const ex = allExercises().find((x) => x.id === id);
  if (!ex) { location.hash = '#/x'; return; }
  chrome(ex.name, from.startsWith('#/s/') ? from : '#/x');
  const list = exerciseHistory(data, id);
  // Each time says what its weights meant, unless the exercise has only ever been a plain total.
  const loads = list.map((h) => entryLoad(h.entry, id));
  const plain = ex.load === 'total' && loads.every((l) => l === 'total');
  app().innerHTML = `
    <p class="muted small">${esc([ex.days.length ? `Day ${ex.days.join(', ')}` : '', ex.sets ? range(ex) : '', `kg ${loadLabel(ex.load)}`, ex.note].filter(Boolean).join(' · '))}</p>
    <p class="hint">${esc(adviceFor(ex, list[0] || null).text)}</p>
    <div class="list">${list.length ? list.slice(0, 100).map((h, i) => `<a class="hist tall" href="#/s/${esc(h.session.id)}">
      <span class="when">${esc(niceDate(h.session.date))} · Day ${esc(h.session.day)}${plain ? '' : ` · ${loadLabel(loads[i])}`}</span>
      <strong class="sets">${esc(formatSets(h.entry))}</strong>
      ${h.entry.note ? `<span class="sub">${esc(h.entry.note)}</span>` : ''}</a>`).join('') : '<p class="muted">Nothing logged yet.</p>'}</div>`;
}

// ---------- settings
function renderSettings() {
  chrome('Settings', '#/');
  app().innerHTML = `
    <h2>Workout</h2>
    <button type="button" class="switch-row" id="rest" role="switch" aria-checked="${settings.rest !== false}">
      <span>Rest timer<span class="sub">Starts when you log a set</span></span><span class="switch"></span>
    </button>
    <h2>Sync</h2>
    <div class="panel">
    <p class="muted small">Your log is saved on this phone straight away and copied to a private GitHub repo when you have signal.</p>
    <form id="sf" class="form">
      <label>GitHub owner<input name="owner" autocapitalize="off" autocorrect="off" value="${esc(settings.owner)}" placeholder="your-github-name"></label>
      <label>Data repo<input name="repo" autocapitalize="off" autocorrect="off" value="${esc(settings.repo)}" placeholder="gym-tracker-data"></label>
      <label>File<input name="path" autocapitalize="off" autocorrect="off" value="${esc(settings.path)}"></label>
      <label>Branch<input name="branch" autocapitalize="off" autocorrect="off" value="${esc(settings.branch)}"></label>
      <label>Token<input name="token" type="password" autocomplete="off" value="${esc(settings.token)}" placeholder="github_pat_…"></label>
      <button class="primary" type="submit">Save and sync</button>
    </form>
    <div class="tools">
      <button type="button" id="test">Test connection</button>
      <button type="button" id="forget">Forget token</button>
    </div>
    <p id="result" class="result" role="status">${meta.lastError ? esc('Last sync error: ' + meta.lastError) : ''}</p>
    </div>
    <details class="help"><summary>How to make the token</summary>
      <ol>
        <li>On GitHub: Settings → Developer settings → Personal access tokens → <strong>Fine-grained tokens</strong> → Generate new token.</li>
        <li>Repository access: <strong>Only select repositories</strong> → your data repo.</li>
        <li>Permissions → Repository → <strong>Contents: Read and write</strong>. Nothing else.</li>
        <li>Pick an expiry (up to a year), generate, copy it here.</li>
      </ol>
      <p>Add this app to your Home Screen first (Share → Add to Home Screen), then enter the token inside the Home Screen app: it keeps its own storage, separate from Safari.</p>
    </details>
    <h2>Your data</h2>
    <div class="tools">
      <button type="button" data-export="csv">Export CSV</button>
      <button type="button" data-export="json">Export JSON</button>
    </div>`;

  const result = $('#result');
  $('#rest').onclick = (e) => {
    settings.rest = settings.rest === false;
    store.set('settings', settings);
    if (!settings.rest) { meta.rest = null; saveMeta(); }
    e.currentTarget.setAttribute('aria-checked', String(settings.rest));
  };
  $('#sf').onsubmit = (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    settings = {
      ...settings,
      owner: f.get('owner').trim(), repo: f.get('repo').trim(),
      path: f.get('path').trim() || 'data.json', branch: f.get('branch').trim() || 'main', token: f.get('token').trim(),
    };
    store.set('settings', settings);
    meta.lastError = '';
    saveMeta();
    result.textContent = 'Saved. Syncing…';
    sync().then(() => {
      if (meta.lastError) result.textContent = 'Sync failed: ' + meta.lastError;
      else if (meta.netFail) result.textContent = "Couldn't reach GitHub (no signal?). It will retry by itself.";
      else result.textContent = `Synced. ${liveSessions(data).length} sessions in total.`;
    });
  };
  $('#test').onclick = async () => {
    if (!configured()) { result.textContent = 'Fill in owner, repo and token first, then Save.'; return; }
    result.textContent = 'Testing…';
    try {
      const r = await fetchRemote();
      result.textContent = r.data
        ? `Connected. ${settings.path} has ${(r.data.sessions || []).filter((s) => !s.deleted).length} sessions.`
        : `Connected. ${settings.path} doesn't exist yet; the first sync creates it.`;
    } catch (err) { result.textContent = err.message; }
  };
  // Two taps, like Delete workout: the button sits next to Test connection and is easy to hit.
  let forgetTimer = null;
  const disarm = (t) => { clearTimeout(forgetTimer); delete t.dataset.armed; t.textContent = 'Forget token'; t.classList.remove('danger-fill'); };
  $('#forget').onclick = (e) => {
    const t = e.currentTarget;
    if (!t.dataset.armed) {
      t.dataset.armed = '1';
      t.textContent = 'Tap again to forget token';
      t.classList.add('danger-fill');
      forgetTimer = setTimeout(() => disarm(t), 4000);
      return;
    }
    disarm(t);
    settings.token = '';
    store.set('settings', settings);
    $('#sf').token.value = '';
    result.textContent = 'Token removed from this phone. Your log stays here.';
    renderStatus();
  };
  app().onclick = (e) => {
    const b = e.target.closest('button[data-export]');
    if (!b) return;
    if (b.dataset.export === 'csv') exportFile(`gym-log-${today()}.csv`, toCsv(data, plan()), 'text/csv');
    else exportFile(`gym-log-${today()}.json`, JSON.stringify(mergeData(data, null), null, 1), 'application/json');
  };
}

// ---------- router
let here = '';
let from = '';

function route() {
  if (closeStale(data, Date.now())) touched();
  const h = location.hash || '#/';
  if (h !== here) { from = here; here = h; }
  app().oninput = app().onchange = app().onclick = null;
  bar().onclick = null;
  if (!h.startsWith('#/s/')) { bar().hidden = true; document.body.classList.remove('has-bar'); stopTick(); }
  scrollTo(0, 0);
  if (h.startsWith('#/s/')) renderSession(decodeURIComponent(h.slice(4)));
  else if (h === '#/settings') renderSettings();
  else if (h === '#/x') renderExercises();
  else if (h.startsWith('#/x/')) renderExercise(decodeURIComponent(h.slice(4)), from);
  else {
    renderHome();
    app().onclick = (e) => {
      const b = e.target.closest('button[data-start]');
      if (b) startDay(b.dataset.start);
    };
  }
  renderStatus();
}

$('#status').onclick = () => { if (meta.lastError || !configured()) location.hash = '#/settings'; else sync(); };
// Typing replaces the number instead of adding to it, and the row stays in sight above the keyboard.
// In the "Add exercise" form the name field goes to the top, so the matches under it show above the keyboard.
const inSight = (el) => {
  if (el.id === 'aname' || el.id === 'sname') scrollBy(0, el.getBoundingClientRect().top - visibleBand().top);
  else keepVisible(el.closest('.set, .arow'));
};
document.addEventListener('focusin', (e) => {
  if (!e.target.matches('.set input, .addp input, #sname')) return;
  if (e.target.id !== 'aname' && e.target.id !== 'sname') setTimeout(() => { try { e.target.select(); } catch { /* not selectable */ } }, 0);
  setTimeout(() => { if (document.activeElement === e.target) inSight(e.target); }, 350); // once the keyboard is up
});
if (window.visualViewport) {
  visualViewport.addEventListener('resize', () => {
    const a = document.activeElement;
    if (a && a.matches('.set input, .addp input, #sname')) inSight(a);
  });
}
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  if (e.target.matches('.set .w')) $('.r', e.target.closest('.set')).focus();
  else if (e.target.matches('.set input, .note, .addp input, #sname')) e.target.blur();
});
document.addEventListener('touchstart', () => {}, { passive: true }); // lets iOS show the pressed state of buttons
addEventListener('hashchange', route);
addEventListener('online', () => sync());
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') { if (meta.dirty) sync(); return; }
  // iOS resumes a Home Screen app without reloading it
  if (closeStale(data, Date.now())) { touched(); route(); }
  if (meta.dirty || meta.netFail || meta.lastError) sync();
});
route();
sync();

if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('./sw.js').catch(() => { /* offline cache is a bonus */ });
}
