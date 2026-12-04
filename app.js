import {
  DEFAULT_PLAN, emptyData, mergeData, liveSessions, nextDay, closeStale, parseNum, doneSets,
  lastEntry, formatSets, hint, toCsv, utf8ToB64, b64ToUtf8, sameContent,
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
let settings = { owner: pagesOwner, repo: pagesOwner ? 'gym-tracker-data' : '', path: 'data.json', branch: 'main', token: '', ...store.get('settings', {}) };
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
    if (location.hash === '' || location.hash === '#/') renderHomeList();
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

function renderStatus(text) {
  const el = $('#status');
  if (!el) return;
  let msg; let cls = '';
  if (text) msg = text;
  else if (!configured()) { msg = 'Saved on this phone only. Set up sync'; cls = 'warn'; }
  else if (meta.lastError) { msg = 'Sync failed: tap for details'; cls = 'bad'; }
  else if (meta.netFail) msg = 'No connection to GitHub: will retry';
  else if (meta.dirty) msg = navigator.onLine ? 'Waiting to sync…' : 'Offline: will sync later';
  else if (meta.lastSync) msg = `Synced ${hhmm(meta.lastSync)}`;
  else msg = 'Not synced yet';
  el.textContent = msg;
  el.className = 'status ' + cls;
}

function openSession() {
  return liveSessions(data).filter((s) => !s.finishedAt).pop();
}

function renderHome() {
  const p = plan();
  const next = nextDay(data, p);
  const open = openSession();
  app().innerHTML = `
    ${open ? `<a class="card continue" href="#/s/${esc(open.id)}">
      <span class="label">In progress</span>
      <strong>Continue Day ${esc(open.day)}</strong>
      <span class="muted">${esc(p.days[open.day]?.title || '')} · started ${hhmm(open.startedAt)}</span></a>` : ''}
    <button class="primary big" data-start="${esc(next)}">
      Start Day ${esc(next)}<span>${esc(p.days[next].title)}</span>
    </button>
    <div class="row3">
      ${p.rotation.filter((d) => d !== next).map((d) => `<button class="secondary" data-start="${esc(d)}">Day ${esc(d)}</button>`).join('')}
    </div>
    <h2>History</h2>
    <div id="history"></div>
    <div class="tools">
      <button class="secondary" data-export="csv">Export CSV</button>
      <button class="secondary" data-export="json">Export JSON</button>
      <a class="secondary btn" href="#/settings">Settings</a>
    </div>`;
  renderHomeList();
}

function renderHomeList() {
  const el = $('#history');
  if (!el) return;
  const list = liveSessions(data).filter((s) => s.finishedAt).reverse();
  el.innerHTML = list.length ? list.slice(0, 60).map((s) => {
    const m = minutes(s);
    return `<a class="hist" href="#/s/${esc(s.id)}">
      <span><strong>${esc(niceDate(s.date))}</strong> · Day ${esc(s.day)}</span>
      <span class="muted">${setCount(s)} sets${m !== null ? ` · ${m} min` : ''}</span></a>`;
  }).join('') : '<p class="muted">No sessions yet. Start one above.</p>';
}

function ensureEntry(s, ex) {
  s.entries = s.entries || {};
  if (!s.entries[ex.id]) {
    s.entries[ex.id] = { name: ex.name, note: '', sets: Array.from({ length: ex.sets }, () => ({ w: null, r: null, rir: null })) };
  }
  return s.entries[ex.id];
}

function exercisesFor(s) {
  const p = plan();
  const list = [...(p.days[s.day]?.exercises || [])];
  for (const id of Object.keys(s.entries || {})) {
    if (!list.some((e) => e.id === id)) list.push({ id, name: s.entries[id].name || id, sets: s.entries[id].sets.length, min: 0, max: 0 });
  }
  return list;
}

function setRow(ex, entry, i, last) {
  const st = (entry && entry.sets[i]) || { w: null, r: null, rir: null };
  const lastSets = last ? doneSets(last.entry) : [];
  const ref = lastSets[i] || lastSets[lastSets.length - 1];
  const wPh = ref && ref.w !== null && ref.w !== undefined ? String(ref.w) : 'kg';
  const rPh = ex.max ? `${ex.min}–${ex.max}` : 'reps';
  const rirOpts = ['', '0', '1', '2', '3', '4'].map((v) => `<option value="${v}" ${String(st.rir ?? '') === v ? 'selected' : ''}>${v === '' ? 'left?' : v === '4' ? '4+ left' : v + ' left'}</option>`).join('');
  return `<div class="set" data-ex="${esc(ex.id)}" data-i="${i}">
    <span class="n">${i + 1}</span>
    <input class="w" inputmode="decimal" autocomplete="off" placeholder="${esc(wPh)}" value="${st.w ?? ''}" aria-label="Set ${i + 1} weight in kg">
    <span class="x">×</span>
    <input class="r" inputmode="numeric" pattern="[0-9]*" autocomplete="off" placeholder="${esc(rPh)}" value="${st.r ?? ''}" aria-label="Set ${i + 1} reps">
    <select class="rir" aria-label="Set ${i + 1} reps left">${rirOpts}</select>
  </div>`;
}

function renderSession(id) {
  const s = getSession(id);
  if (!s || s.deleted) { location.hash = '#/'; return; }
  const exs = exercisesFor(s);
  const title = plan().days[s.day]?.title || '';
  const m = minutes(s);
  app().innerHTML = `
    <div class="sess-head">
      <div><h1>Day ${esc(s.day)} <span class="muted">${esc(title)}</span></h1>
        <label class="date">Date <input type="date" id="sdate" value="${esc(s.date)}"></label>
        <p class="muted small">${s.finishedAt && m === null ? 'Times not recorded' : `Started ${hhmm(s.startedAt)}${s.finishedAt ? ` · finished ${hhmm(s.finishedAt)} · ${m} min` : ''}`}</p></div>
    </div>
    ${exs.map((ex) => {
      const entry = s.entries && s.entries[ex.id];
      const last = lastEntry(data, ex.id, s.id);
      const rows = Math.max(ex.sets, entry ? entry.sets.length : 0);
      return `<section class="ex" data-ex="${esc(ex.id)}">
        <div class="ex-head"><h3>${esc(ex.name)}</h3><span class="target">${esc(range(ex))}</span></div>
        ${ex.note ? `<p class="muted small">${esc(ex.note)}</p>` : ''}
        ${last ? `<p class="last">Last (${esc(niceDate(last.session.date))}): ${esc(formatSets(last.entry))}</p>` : ''}
        <p class="hint">${esc(hint(ex, last))}</p>
        ${Array.from({ length: rows }, (_, i) => setRow(ex, entry, i, last)).join('')}
        <div class="ex-tools">
          <button class="link" data-addset="${esc(ex.id)}">+ set</button>
          ${entry && entry.sets.length > 1 ? `<button class="link" data-rmset="${esc(ex.id)}">− set</button>` : ''}
          <input class="note" data-note="${esc(ex.id)}" placeholder="Note (machine, seat…)" value="${esc(entry?.note || '')}" aria-label="${esc(ex.name)} note">
        </div>
      </section>`;
    }).join('')}
    <label class="snote">Session note<textarea id="snote" rows="2" placeholder="How it felt, sleep, anything odd">${esc(s.note || '')}</textarea></label>
    ${s.finishedAt
      ? '<a class="primary big btn" href="#/">Done</a>'
      : '<button class="primary big" id="finish">Finish session</button>'}
    <button class="danger" id="del">Delete session</button>`;

  const sid = s.id;
  const cur = () => getSession(sid);

  app().oninput = (e) => {
    const t = e.target;
    const sess = cur();
    if (!sess) return;
    const row = t.closest('.set');
    if (row) {
      const ex = exs.find((x) => x.id === row.dataset.ex);
      const entry = ensureEntry(sess, ex);
      const i = Number(row.dataset.i);
      while (entry.sets.length <= i) entry.sets.push({ w: null, r: null, rir: null });
      if (t.classList.contains('w')) entry.sets[i].w = parseNum(t.value);
      if (t.classList.contains('r')) { const r = parseNum(t.value); entry.sets[i].r = r === null ? null : Math.round(r); }
      if (t.classList.contains('rir')) entry.sets[i].rir = t.value === '' ? null : Number(t.value);
    } else if (t.dataset.note) {
      ensureEntry(sess, exs.find((x) => x.id === t.dataset.note)).note = t.value;
    } else if (t.id === 'snote') {
      sess.note = t.value;
    } else if (t.id === 'sdate') {
      if (!t.value) return;
      sess.date = t.value;
    } else return;
    sess.updatedAt = Date.now();
    touched();
  };
  app().onchange = app().oninput;

  app().onclick = (e) => {
    const t = e.target.closest('button');
    if (!t) return;
    const sess = cur();
    if (t.dataset.addset || t.dataset.rmset) {
      const ex = exs.find((x) => x.id === (t.dataset.addset || t.dataset.rmset));
      const entry = ensureEntry(sess, ex);
      if (t.dataset.addset) entry.sets.push({ w: null, r: null, rir: null });
      else entry.sets.pop();
      sess.updatedAt = Date.now();
      touched();
      const y = scrollY;
      renderSession(sid);
      scrollTo(0, y);
    } else if (t.id === 'finish') {
      sess.finishedAt = Date.now();
      sess.updatedAt = Date.now();
      touched();
      sync();
      location.hash = '#/';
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
        setTimeout(() => { if (t.isConnected) { delete t.dataset.armed; t.textContent = 'Delete session'; } }, 4000);
      }
    }
  };
}

function renderSettings() {
  app().innerHTML = `
    <h1>Settings</h1>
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
      <button class="secondary" id="test">Test connection</button>
      <button class="secondary" id="forget">Forget token</button>
    </div>
    <p id="result" class="result" role="status">${meta.lastError ? esc('Last sync error: ' + meta.lastError) : ''}</p>
    <details class="help"><summary>How to make the token</summary>
      <ol>
        <li>On GitHub: Settings → Developer settings → Personal access tokens → <strong>Fine-grained tokens</strong> → Generate new token.</li>
        <li>Repository access: <strong>Only select repositories</strong> → your data repo.</li>
        <li>Permissions → Repository → <strong>Contents: Read and write</strong>. Nothing else.</li>
        <li>Pick an expiry (up to a year), generate, copy it here.</li>
      </ol>
      <p>Add this app to your Home Screen first (Share → Add to Home Screen), then enter the token inside the Home Screen app: it keeps its own storage, separate from Safari.</p>
    </details>
    <p><a href="#/">← Back</a></p>`;

  const result = $('#result');
  $('#sf').onsubmit = (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    settings = {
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
}

function route() {
  if (closeStale(data, Date.now())) touched();
  const h = location.hash || '#/';
  app().oninput = app().onchange = app().onclick = null;
  if (h.startsWith('#/s/')) renderSession(decodeURIComponent(h.slice(4)));
  else if (h === '#/settings') renderSettings();
  else {
    renderHome();
    app().onclick = (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      if (b.dataset.start) {
        const open = openSession();
        if (open && open.day === b.dataset.start) { location.hash = `#/s/${open.id}`; return; }
        const now = Date.now();
        const s = { id: uid(), date: today(), day: b.dataset.start, startedAt: now, finishedAt: null, updatedAt: now, entries: {}, note: '' };
        data.sessions.push(s);
        touched();
        location.hash = `#/s/${s.id}`;
      } else if (b.dataset.export === 'csv') {
        exportFile(`gym-log-${today()}.csv`, toCsv(data, plan()), 'text/csv');
      } else if (b.dataset.export === 'json') {
        exportFile(`gym-log-${today()}.json`, JSON.stringify(mergeData(data, null), null, 1), 'application/json');
      }
    };
  }
  renderStatus();
  scrollTo(0, 0);
}

$('#status').onclick = () => { if (meta.lastError || !configured()) location.hash = '#/settings'; else sync(); };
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
