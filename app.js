import {
  DEFAULT_PLAN, emptyData, mergeData, liveSessions, nextDay, closeStale, parseNum, doneSets,
  lastEntry, formatSets, hint, toCsv, utf8ToB64, b64ToUtf8, sameContent,
  isLogged, previousSet, suggestSet, setRows, firstOpenSet, nextOpenExercise, sessionProgress,
  restSeconds, clock, exerciseHistory, settleDrafts,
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

function exercisesFor(s) {
  const p = plan();
  const list = [...(p.days[s.day]?.exercises || [])];
  for (const id of Object.keys(s.entries || {})) {
    if (!list.some((e) => e.id === id)) list.push({ id, name: s.entries[id].name || id, sets: s.entries[id].sets.length, min: 0, max: 0 });
  }
  return list;
}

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
let ui = { sid: null, open: null, active: null, armed: false };
let armTimer = null;

function ensureEntry(s, ex) {
  s.entries = s.entries || {};
  if (!s.entries[ex.id]) {
    s.entries[ex.id] = { name: ex.name, note: '', sets: Array.from({ length: ex.sets }, () => ({ w: null, r: null, rir: null })) };
  }
  return s.entries[ex.id];
}

// Open an exercise on set `i` (default: its first set still to do; null: no set being edited).
function activate(s, ex, i) {
  const entry = s.entries && s.entries[ex.id];
  if (i === undefined) { i = firstOpenSet(ex, entry); if (i === -1) i = null; }
  ui.open = ex.id;
  ui.active = i;
}

const kg = (w) => (w === null || w === undefined ? 'BW' : `${w} kg`);
const setText = (st) => `${kg(st.w)} × ${st.r}`;
const leftText = (rir) => (rir === null || rir === undefined ? '' : `${rir === 4 ? '4+' : rir} left`);

function editorHtml(ex, entry, i, last) {
  const v = suggestSet(entry, i, last);
  const ref = previousSet(last, i);
  const logged = isLogged(entry && entry.sets[i]);
  const rirs = [0, 1, 2, 3, 4].map((n) => `<button type="button" data-rir="${n}" aria-pressed="${v.rir === n}" aria-label="${n === 4 ? '4 or more' : n} reps left">${n === 4 ? '4+' : n}</button>`).join('');
  return `<div class="set" data-ex="${esc(ex.id)}" data-i="${i}"${logged ? '' : ' data-fresh="1"'}>
    <div class="ed-top"><strong>Set ${i + 1}</strong>
      ${ref ? `<button type="button" class="fill" data-fill aria-label="Fill in last time's numbers">Last ${esc(setText(ref))}${leftText(ref.rir) ? ` · ${leftText(ref.rir)}` : ''}</button>` : `<span class="muted small">${ex.max ? `aim for ${ex.min}–${ex.max}` : 'as many as you can'}</span>`}
    </div>
    <div class="field"><span class="lab">kg</span>
      <button type="button" class="step" data-step="w" data-d="-1" aria-label="Less weight">−</button>
      <input class="w" inputmode="decimal" autocomplete="off" enterkeyhint="done" placeholder="kg" value="${v.w ?? ''}" aria-label="Set ${i + 1} weight in kg">
      <button type="button" class="step" data-step="w" data-d="1" aria-label="More weight">+</button>
    </div>
    <div class="field"><span class="lab">reps</span>
      <button type="button" class="step" data-step="r" data-d="-1" aria-label="Fewer reps">−</button>
      <input class="r" inputmode="numeric" pattern="[0-9]*" autocomplete="off" enterkeyhint="done" placeholder="${ex.max ? `${ex.min}–${ex.max}` : 'reps'}" value="${v.r ?? ''}" aria-label="Set ${i + 1} reps">
      <button type="button" class="step" data-step="r" data-d="1" aria-label="More reps">+</button>
    </div>
    <div class="rirs" role="group" aria-label="Reps left"><span class="lab">reps left</span>${rirs}</div>
    <div class="ed-actions">
      ${logged ? '<button type="button" class="link" data-clear>Clear</button>' : ''}
      <button type="button" class="primary log" data-log>${logged ? 'Done' : `${CHECK} Log set ${i + 1}`}</button>
    </div>
  </div>`;
}

function rowHtml(entry, i, last) {
  const st = entry && entry.sets[i];
  if (isLogged(st)) {
    return `<button type="button" class="row logged" data-row="${i}" aria-label="Set ${i + 1}, logged: ${esc(setText(st))}. Edit">
      <span class="n">${i + 1}</span><span class="val">${esc(setText(st))}</span><span class="meta">${leftText(st.rir)}</span><span class="tick">${CHECK}</span></button>`;
  }
  const ref = previousSet(last, i);
  return `<button type="button" class="row todo" data-row="${i}" aria-label="Set ${i + 1}, not logged yet">
    <span class="n">${i + 1}</span><span class="val">${ref ? esc(setText(ref)) : '–'}</span><span class="meta">${ref ? 'last time' : ''}</span><span class="tick"></span></button>`;
}

function exHtml(s, ex) {
  const entry = s.entries && s.entries[ex.id];
  const rows = setRows(ex, entry);
  const done = doneSets(entry).length;
  const isOpen = ui.open === ex.id;
  const full = rows > 0 && firstOpenSet(ex, entry) === -1;
  const head = `<button type="button" class="ex-head" data-open="${esc(ex.id)}" aria-expanded="${isOpen}">
      <span class="ring${full ? ' full' : ''}" style="--p:${rows ? Math.round((done / rows) * 100) : 0}">${full ? CHECK : `<span>${done}/${rows}</span>`}</span>
      <span class="ex-name"><strong>${esc(ex.name)}</strong><span class="sub">${done ? esc(formatSets(entry)) : esc(range(ex))}</span></span>
      ${CHEV}</button>`;
  if (!isOpen) return `<section class="ex" data-ex="${esc(ex.id)}">${head}</section>`;
  const last = lastEntry(data, ex.id, s.id);
  return `<section class="ex open" data-ex="${esc(ex.id)}">${head}
    <div class="ex-body">
      ${ex.note || done ? `<p class="plan-note">${esc([done ? range(ex) : '', ex.note].filter(Boolean).join(' · '))}</p>` : ''}
      ${last ? `<a class="last" href="#/x/${encodeURIComponent(ex.id)}"><span><span class="when">Last time · ${esc(niceDate(last.session.date))}${last.entry.note ? ` · ${esc(last.entry.note)}` : ''}</span>${esc(formatSets(last.entry))}</span>${CHEV}</a>` : ''}
      <p class="hint">${esc(hint(ex, last))}</p>
      ${Array.from({ length: rows }, (_, i) => (i === ui.active ? editorHtml(ex, entry, i, last) : rowHtml(entry, i, last))).join('')}
      <div class="ex-tools">
        <button type="button" class="link" data-addset="${esc(ex.id)}">+ set</button>
        ${entry && entry.sets.length > 1 ? `<button type="button" class="link" data-rmset="${esc(ex.id)}">− set</button>` : ''}
        <input class="note" data-note="${esc(ex.id)}" placeholder="Note (machine, seat…)" value="${esc(entry?.note || '')}" aria-label="${esc(ex.name)} note">
      </div>
    </div>
  </section>`;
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

// Scroll just enough to show the open exercise: its heading when that is above the screen,
// else the set being logged (with its button) above the bottom bar.
function revealOpen() {
  const card = $('.ex.open');
  if (!card) return;
  const top = $('.top').getBoundingClientRect().bottom + 8;
  const bottom = innerHeight - bar().offsetHeight - 8;
  const c = card.getBoundingClientRect();
  const t = ($('.set', card) || card).getBoundingClientRect();
  if (c.top < top) scrollBy(0, c.top - top);
  else if (t.bottom > bottom) scrollBy(0, Math.min(t.bottom - bottom, c.top - top));
}

function renderSession(id) {
  const s = getSession(id);
  if (!s || s.deleted) { location.hash = '#/'; return; }
  const exs = exercisesFor(s);
  const title = plan().days[s.day]?.title || '';
  chrome(`Day ${s.day}${title ? ` · ${title}` : ''}`, '#/');
  if (ui.sid !== id) {
    ui = { sid: id, open: null, active: null, armed: false };
    const first = s.finishedAt ? null : nextOpenExercise(exs, s, null);
    if (first) activate(s, exs.find((x) => x.id === first));
  }
  ui.armed = false;

  const sid = s.id;
  const cur = () => getSession(sid);
  const exOf = (id2) => exs.find((x) => x.id === id2);

  const draw = (reveal) => {
    const sess = cur();
    const m = minutes(sess);
    const y = scrollY;
    app().innerHTML = `
      <div class="sess-meta">
        <label class="date">Date <input type="date" id="sdate" value="${esc(sess.date)}"></label>
        <span class="muted small">${sess.finishedAt && m === null ? 'Times not recorded' : `Started ${hhmm(sess.startedAt)}${sess.finishedAt ? ` · finished ${hhmm(sess.finishedAt)} · ${m} min` : ''}`}</span>
      </div>
      ${exs.map((ex) => exHtml(sess, ex)).join('')}
      <label class="snote">Workout note<textarea id="snote" rows="2" placeholder="How it felt, sleep, anything odd">${esc(sess.note || '')}</textarea></label>
      <button type="button" class="danger" id="del">Delete workout</button>`;
    scrollTo(0, y);
    drawBar();
    if (reveal) revealOpen();
  };
  draw(true);

  const edited = (sess) => { sess.updatedAt = Date.now(); touched(); };

  // The numbers shown in the editor (typed, stepped or suggested).
  const read = (row) => {
    const r = parseNum($('.r', row).value);
    const pressed = $('[data-rir][aria-pressed=true]', row);
    return { w: parseNum($('.w', row).value), r: r === null ? null : Math.max(0, Math.round(r)), rir: pressed ? Number(pressed.dataset.rir) : null };
  };
  const setOf = (sess, row) => {
    const entry = ensureEntry(sess, exOf(row.dataset.ex));
    const i = Number(row.dataset.i);
    while (entry.sets.length <= i) entry.sets.push({ w: null, r: null, rir: null });
    return entry.sets[i];
  };
  // Saved as you type. While the workout is going, a set not logged yet is kept as a draft
  // (done: false) until its button is tapped; in a finished workout typed numbers count at once.
  const keep = (sess, row, what) => {
    const st = setOf(sess, row);
    const v = read(row);
    if (what === 'w') st.w = v.w;
    if (what === 'r') { st.r = v.r; if (v.r !== null) st.w = v.w; } // the weight on screen belongs to these reps
    if (what === 'rir') st.rir = v.rir;
    if (row.dataset.fresh && !sess.finishedAt && st.r !== null) st.done = false; else delete st.done;
    edited(sess);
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

    if (t.dataset.open) {
      if (ui.open === t.dataset.open) { ui.open = null; ui.active = null; } else activate(sess, exOf(t.dataset.open), sess.finishedAt ? null : undefined);
      draw(true);
    } else if (t.dataset.row) {
      activate(sess, exOf(t.closest('.ex').dataset.ex), Number(t.dataset.row));
      draw(true);
    } else if (t.dataset.step) {
      const input = $('.' + t.dataset.step, row);
      const d = Number(t.dataset.d);
      const now = parseNum(input.value);
      if (t.dataset.step === 'w') {
        const next = Math.max(0, Math.round(((now ?? 0) + d * 2.5) * 100) / 100);
        input.value = next ? String(next) : '';
      } else {
        const ex = exOf(row.dataset.ex);
        input.value = String(now === null ? (ex.min || 1) : Math.max(1, Math.round(now) + d));
      }
      input.classList.remove('need');
      keep(sess, row, t.dataset.step);
      drawBar();
    } else if (t.dataset.rir !== undefined) {
      const on = t.getAttribute('aria-pressed') === 'true';
      for (const b of row.querySelectorAll('[data-rir]')) b.setAttribute('aria-pressed', 'false');
      t.setAttribute('aria-pressed', String(!on));
      keep(sess, row, 'rir');
    } else if (t.dataset.fill !== undefined) {
      const ref = previousSet(lastEntry(data, row.dataset.ex, sid), Number(row.dataset.i));
      $('.w', row).value = ref.w ?? '';
      $('.r', row).value = ref.r ?? '';
      keep(sess, row, 'r');
      drawBar();
    } else if (t.dataset.log !== undefined) {
      const v = read(row);
      if (v.r === null) { $('.r', row).classList.add('need'); toast('Add the reps first'); return; }
      const ex = exOf(row.dataset.ex);
      const st = setOf(sess, row);
      const doing = !isLogged(st) && !sess.finishedAt; // a set done just now, not a correction
      Object.assign(st, v);
      delete st.done;
      edited(sess);
      const more = firstOpenSet(ex, sess.entries[ex.id]);
      const nextId = more === -1 ? nextOpenExercise(exs, sess, ex.id) : ex.id;
      if (doing && nextId) startRest(restSeconds(ex, exs.indexOf(ex))); // no rest after the last set of the day
      if (sess.finishedAt) ui.active = null;
      else if (more !== -1) activate(sess, ex, more);
      else if (!doing) ui.active = null;
      else if (nextId) activate(sess, exOf(nextId));
      else { ui.open = null; ui.active = null; meta.rest = null; saveMeta(); }
      draw(true);
    } else if (t.dataset.clear !== undefined) {
      const st = setOf(sess, row);
      Object.assign(st, { w: null, r: null, rir: null });
      delete st.done;
      edited(sess);
      draw(false);
    } else if (t.dataset.addset || t.dataset.rmset) {
      const ex = exOf(t.dataset.addset || t.dataset.rmset);
      const entry = ensureEntry(sess, ex);
      if (t.dataset.addset) {
        entry.sets.push({ w: null, r: null, rir: null });
        activate(sess, ex, sess.finishedAt ? null : entry.sets.length - 1);
      } else {
        entry.sets.pop();
        if (ui.active !== null && ui.active >= setRows(ex, entry)) activate(sess, ex, sess.finishedAt ? null : undefined);
      }
      edited(sess);
      draw(false);
    } else if (t.id === 'del') {
      if (t.dataset.armed) {
        sess.deleted = true;
        sess.updatedAt = Date.now();
        touched();
        sync();
        location.hash = '#/';
      } else {
        t.dataset.armed = '1';
        t.textContent = 'Tap again to delete';
        setTimeout(() => { if (t.isConnected) { delete t.dataset.armed; t.textContent = 'Delete workout'; } }, 4000);
      }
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
function allExercises() {
  const p = plan();
  const seen = new Map();
  for (const d of [...new Set([...p.rotation, ...Object.keys(p.days)])]) {
    for (const ex of p.days[d]?.exercises || []) {
      if (seen.has(ex.id)) seen.get(ex.id).days.push(d); else seen.set(ex.id, { ...ex, days: [d] });
    }
  }
  for (const s of liveSessions(data)) {
    for (const [id, e] of Object.entries(s.entries || {})) if (!seen.has(id)) seen.set(id, { id, name: e.name || id, sets: 0, min: 0, max: 0, days: [] });
  }
  return [...seen.values()];
}

function renderExercises() {
  chrome('Exercise history', '#/');
  app().innerHTML = `<div class="list">${allExercises().map((ex) => {
    const last = lastEntry(data, ex.id, null);
    return `<a class="hist" href="#/x/${encodeURIComponent(ex.id)}">
      <span><strong>${esc(ex.name)}</strong><span class="sub">${last ? `${esc(niceDate(last.session.date))} · ${esc(formatSets(last.entry))}` : 'Not logged yet'}</span></span>
      <span class="side">${CHEV}</span></a>`;
  }).join('')}</div>`;
}

function renderExercise(id, from) {
  const ex = allExercises().find((x) => x.id === id);
  if (!ex) { location.hash = '#/x'; return; }
  chrome(ex.name, from.startsWith('#/s/') ? from : '#/x');
  const list = exerciseHistory(data, id);
  app().innerHTML = `
    <p class="muted small">${esc([ex.days.length ? `Day ${ex.days.join(', ')}` : '', ex.sets ? range(ex) : '', ex.note].filter(Boolean).join(' · '))}</p>
    <p class="hint">${esc(hint(ex, list[0] || null))}</p>
    <div class="list">${list.length ? list.slice(0, 100).map((h) => `<a class="hist tall" href="#/s/${esc(h.session.id)}">
      <span class="when">${esc(niceDate(h.session.date))} · Day ${esc(h.session.day)}</span>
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
  $('#forget').onclick = () => {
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
// Typing replaces the number instead of adding to it; the keyboard's Done closes it.
document.addEventListener('focusin', (e) => { if (e.target.matches('.set input')) setTimeout(() => { try { e.target.select(); } catch { /* not selectable */ } }, 0); });
document.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.matches('.set input, .note')) e.target.blur(); });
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
