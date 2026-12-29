/* Gym Log — offline-first gym tracker, synced to Supabase when there's signal. */
'use strict';

const APP_VERSION = '1.4.1';
const TABLES = ['exercises', 'sessions', 'session_exercises', 'sets', 'reviews'];
const MUSCLE_GROUPS = ['Chest', 'Back', 'Shoulders', 'Arms', 'Legs', 'Core', 'Full body', 'Cardio'];
const KINDS = { machine: 'Machine', free_weight: 'Free weight', cable: 'Cable', bodyweight: 'Bodyweight', cardio: 'Cardio', other: 'Other' };
// What a cardio exercise records. Distances are always stored in metres (sets.distance_m).
const CARDIO_TRACKS = {
  treadmill: { label: 'Time, distance (km), speed and incline', metrics: ['time', 'distance_km', 'speed', 'incline'] },
  time_km: { label: 'Time and distance (km)', metrics: ['time', 'distance_km'] },
  time_m: { label: 'Time and distance (metres)', metrics: ['time', 'distance_m'] },
  preset_time: { label: 'Preset programme and time', metrics: ['preset', 'time'] },
  time: { label: 'Time only', metrics: ['time'] },
};
const CARDIO_STARTER = [['Treadmill', ['time', 'distance_km', 'speed', 'incline']], ['Rowing machine', ['time', 'distance_m']], ['Stairmaster', ['preset', 'time']]];
const EFFORT_CARDIO = { easy: 'Easy', moderate: 'Moderate', max: 'All out' };
const isCardio = ex => !!ex && ex.kind === 'cardio';
const metricsOf = ex => (ex && ex.metrics && ex.metrics.length) ? ex.metrics : ['time', 'distance_km'];
const trackKeyOf = ex => Object.keys(CARDIO_TRACKS).find(k => CARDIO_TRACKS[k].metrics.join() === metricsOf(ex).join()) || 'time_km';
const EFFORT = {
  easy: { short: '3+ left', long: 'Could have done 3+ more' },
  moderate: { short: '1–2 left', long: 'Could have done 1–2 more' },
  max: { short: 'Nothing left', long: 'Nothing left' },
};
const STARTER = [
  ['Leg press', 'machine', 'Legs'], ['Leg extension', 'machine', 'Legs'], ['Seated leg curl', 'machine', 'Legs'],
  ['Chest press', 'machine', 'Chest'], ['Lat pulldown', 'cable', 'Back'], ['Seated row', 'machine', 'Back'],
  ['Shoulder press', 'machine', 'Shoulders'], ['Bicep curl', 'machine', 'Arms'], ['Tricep pushdown', 'cable', 'Arms'],
  ['Ab crunch', 'machine', 'Core'],
];

/* ---------- Storage (IndexedDB, mirrored in memory) ---------- */
const state = {};
TABLES.forEach(t => (state[t] = new Map()));
let idb;

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('gym-log', 1);
    req.onupgradeneeded = () => {
      const d = req.result;
      TABLES.forEach(t => { if (!d.objectStoreNames.contains(t)) d.createObjectStore(t, { keyPath: 'id' }); });
      if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta', { keyPath: 'key' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
function getAll(store) {
  return new Promise((resolve, reject) => {
    const r = idb.transaction(store).objectStore(store).getAll();
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
const meta = new Map(); // sync cursors etc. Kept in IndexedDB so they're cleared together with the data.
async function loadAll() {
  for (const t of TABLES) {
    const rows = await getAll(t);
    rows.forEach(r => state[t].set(r.id, r));
  }
  (await getAll('meta')).forEach(m => meta.set(m.key, m.value));
}
function setMeta(key, value) {
  meta.set(key, value);
  try { idb.transaction('meta', 'readwrite').objectStore('meta').put({ key, value }); } catch (e) { /* ignore */ }
}
function persist(table, rec) {
  try {
    const tx = idb.transaction(table, 'readwrite');
    tx.objectStore(table).put(rec);
    tx.onerror = () => toast('Couldn’t save — storage error');
  } catch (e) { toast('Couldn’t save — storage error'); }
}
const nowISO = () => new Date().toISOString();
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() :
  'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => { const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3 | 8)).toString(16); }));

function insert(table, fields) {
  const t = nowISO();
  const rec = Object.assign({ id: uuid(), created_at: t, updated_at: t, deleted_at: null, _dirty: 1 }, fields);
  state[table].set(rec.id, rec);
  persist(table, rec);
  syncAfterEdit();
  return rec;
}
function update(table, id, fields) {
  const rec = state[table].get(id);
  if (!rec) return null;
  // Edit time must always move forward, or the server would treat this edit as older than the last one.
  let t = nowISO();
  if (rec.updated_at && Date.parse(t) <= Date.parse(rec.updated_at)) t = new Date(Date.parse(rec.updated_at) + 1).toISOString();
  Object.assign(rec, fields, { updated_at: t, _dirty: 1 });
  persist(table, rec);
  syncAfterEdit();
  return rec;
}
const remove = (table, id) => update(table, id, { deleted_at: nowISO() });
const live = table => [...state[table].values()].filter(r => !r.deleted_at);

/* ---------- Sync with Supabase (schema gym in the personal-projects project) ----------
   The phone stays the source of truth: logging never waits on the network.
   1. Push dirty records (parents first) as upserts. The server keeps whichever edit is newer by updated_at.
   2. Pull rows the server received since the last pull (by synced_at, the server's clock).
   3. Merge: the newer updated_at wins. A record only turns clean once the server has confirmed that exact edit. */
const SB_URL = 'https://tghcswpjfumozhzkmydj.supabase.co';
const SB_KEY = 'sb_publishable_tf375w2WljNuuKg0uyQIkQ_MUpS_Olz'; // publishable: safe in the app, Row Level Security guards the rows
const PUSH_ORDER = ['exercises', 'sessions', 'session_exercises', 'sets'];
const TS = ['created_at', 'updated_at', 'deleted_at', 'started_at', 'ended_at', 'synced_at'];
const COLS = {
  exercises: ['id', 'name', 'kind', 'muscle_group', 'notes', 'default_sets', 'default_reps', 'default_weight_kg', 'weight_step_kg', 'archived', 'metrics', 'created_at', 'updated_at', 'deleted_at'],
  sessions: ['id', 'started_at', 'ended_at', 'notes', 'created_at', 'updated_at', 'deleted_at'],
  session_exercises: ['id', 'session_id', 'exercise_id', 'position', 'effort', 'notes', 'created_at', 'updated_at', 'deleted_at'],
  sets: ['id', 'session_exercise_id', 'set_number', 'weight_kg', 'reps', 'completed', 'duration_min', 'distance_m', 'preset', 'speed_kmh', 'incline', 'created_at', 'updated_at', 'deleted_at'],
};
const NOT_NULL = { archived: false, completed: false, position: 0, kind: 'other', set_number: 1 };
const INTS = ['default_sets', 'default_reps', 'reps', 'position', 'set_number'];
const sync = { busy: false, again: false, error: null, failedRows: 0, lastOk: null, timer: null, retries: 0 };
const RETRY_MS = [5000, 15000, 30000, 60000]; // after a failed connection, for as long as the app stays open

class SyncError extends Error { constructor(msg, kind) { super(msg); this.kind = kind; } }

function getAuth() { try { return JSON.parse(localStorage.getItem('gym-log-auth') || 'null'); } catch (e) { return null; } }
function setAuth(a) { try { a ? localStorage.setItem('gym-log-auth', JSON.stringify(a)) : localStorage.removeItem('gym-log-auth'); } catch (e) { /* ignore */ } }
function saveTokens(r) {
  const prev = getAuth() || {};
  setAuth({ access_token: r.access_token, refresh_token: r.refresh_token, expires_at: r.expires_at || Math.floor(Date.now() / 1000) + (r.expires_in || 3600),
    email: r.user?.email || prev.email, user_id: r.user?.id || prev.user_id });
}

async function sbFetch(path, { method = 'GET', body, headers = {}, token } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  let res;
  try {
    res = await fetch(SB_URL + path, { method, signal: ctrl.signal, body: body === undefined ? undefined : JSON.stringify(body),
      headers: Object.assign({ apikey: SB_KEY, 'Content-Type': 'application/json' }, token ? { Authorization: 'Bearer ' + token } : {}, headers) });
  } catch (e) {
    throw new SyncError('Couldn’t reach the server', 'network');
  } finally { clearTimeout(timer); }
  // The free database sleeps when idle. While it wakes, these answers mean "not there yet", not "your data is wrong".
  if ((res.status >= 502 && res.status <= 504) || res.status >= 520) throw new SyncError('Couldn’t reach the server', 'network');
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (e) { data = text; }
  if (!res.ok) {
    const code = data && (data.code || data.error_code || data.error);
    const msg = data && (data.message || data.msg || data.error_description) || `Server error ${res.status}`;
    const err = new SyncError(msg, res.status === 401 || code === 'PGRST301' || code === 'PGRST303' ? 'auth' : 'server');
    err.status = res.status; err.code = code;
    throw err;
  }
  return data;
}

async function signIn(email, password) {
  const r = await sbFetch('/auth/v1/token?grant_type=password', { method: 'POST', body: { email, password } });
  saveTokens(r);
}
let refreshing = null;
async function accessToken({ force = false } = {}) {
  const a = getAuth();
  if (!a) throw new SyncError('Not signed in', 'signedout');
  if (!force && a.expires_at - 60 > Date.now() / 1000) return a.access_token;
  if (!refreshing) refreshing = (async () => {
    try {
      const r = await sbFetch('/auth/v1/token?grant_type=refresh_token', { method: 'POST', body: { refresh_token: a.refresh_token } });
      saveTokens(r);
      return r.access_token;
    } catch (e) {
      if (e.kind === 'server' && (e.status === 400 || e.status === 401)) { setAuth(Object.assign(a, { expired: true })); throw new SyncError('Signed out — please sign in again', 'signedout'); }
      throw e;
    } finally { refreshing = null; }
  })();
  return refreshing;
}
async function api(path, opts = {}) {
  const read = (opts.method || 'GET') === 'GET';
  const headers = Object.assign({ [read ? 'Accept-Profile' : 'Content-Profile']: 'gym' }, opts.headers || {});
  try {
    return await sbFetch(path, Object.assign({}, opts, { headers, token: await accessToken() }));
  } catch (e) {
    if (e.kind !== 'auth') throw e;
    return sbFetch(path, Object.assign({}, opts, { headers, token: await accessToken({ force: true }) })); // token expired early: refresh once
  }
}

function toRow(table, rec) {
  const row = {};
  COLS[table].forEach(c => {
    let v = rec[c];
    if (v === undefined || v === '') v = null;
    if (v === null && c in NOT_NULL) v = NOT_NULL[c];
    if (v !== null && INTS.includes(c)) v = Math.round(Number(v));
    row[c] = v;
  });
  if (!row.created_at) row.created_at = row.updated_at || nowISO();
  if (!row.updated_at) row.updated_at = row.created_at;
  return row;
}
// Bring a server row into the phone's store. The newer updated_at wins unless force is set.
function mergeRow(table, row, force) {
  const r = Object.assign({}, row);
  TS.forEach(k => { if (r[k]) r[k] = new Date(r[k]).toISOString(); });
  const cur = state[table].get(r.id);
  if (cur && !force && Date.parse(cur.updated_at || 0) >= Date.parse(r.updated_at)) return false;
  r._dirty = 0;
  state[table].set(r.id, r);
  persist(table, r);
  return true;
}
const dirtyCount = () => PUSH_ORDER.reduce((n, t) => n + [...state[t].values()].filter(r => r._dirty).length, 0);

async function pushTable(table) {
  const dirty = [...state[table].values()].filter(r => r._dirty);
  let failed = 0;
  for (let i = 0; i < dirty.length; i += 200) {
    const batch = dirty.slice(i, i + 200).map(r => toRow(table, r));
    const skipped = [];
    const send = async rows => {
      const written = await api(`/rest/v1/${table}?on_conflict=id&select=id,updated_at`, { method: 'POST', body: rows,
        headers: { Prefer: 'resolution=merge-duplicates,return=representation' } });
      const ok = new Set((written || []).map(w => w.id));
      rows.forEach(row => {
        const cur = state[table].get(row.id);
        if (ok.has(row.id)) { if (cur && cur.updated_at === row.updated_at) { cur._dirty = 0; persist(table, cur); } }
        else skipped.push(row.id); // the server already had a newer edit
      });
    };
    try { await send(batch); }
    catch (e) {
      if (e.kind !== 'server') throw e;
      if (e.code === 'PGRST106' || e.code === 'PGRST205') throw new SyncError('Supabase isn’t sharing the gym tables yet (Data API settings)', 'server');
      // One bad record shouldn't block the rest: send them one at a time and leave any failures dirty for next time.
      for (const row of batch) {
        try { await send([row]); } catch (e2) { if (e2.kind !== 'server') throw e2; failed++; console.warn('Sync rejected', table, row.id, e2.message); }
      }
    }
    if (skipped.length) {
      const rows = await api(`/rest/v1/${table}?select=*&id=in.(${skipped.join(',')})`);
      (rows || []).forEach(r => mergeRow(table, r, true));
    }
  }
  return failed;
}
async function pullTable(table) {
  let cursor = meta.get('pull:' + table) || '1970-01-01T00:00:00.000Z';
  // Look back 2 minutes past the cursor so a row committed slightly late is never missed. Repeats merge harmlessly.
  const since = new Date(Date.parse(cursor) - 120000).toISOString();
  let changed = 0, offset = 0;
  for (;;) {
    const rows = await api(`/rest/v1/${table}?select=*&synced_at=gt.${encodeURIComponent(since)}&order=synced_at.asc,id.asc&limit=1000&offset=${offset}`);
    (rows || []).forEach(r => { if (mergeRow(table, r)) changed++; if (Date.parse(r.synced_at) > Date.parse(cursor)) cursor = new Date(r.synced_at).toISOString(); });
    if (!rows || rows.length < 1000) break;
    offset += 1000;
  }
  setMeta('pull:' + table, cursor);
  return changed;
}

async function syncNow({ manual = false } = {}) {
  clearTimeout(sync.timer);
  if (!getAuth() || getAuth().expired) { if (manual) toast('Sign in first'); updateSyncUI(); return; }
  if (!navigator.onLine) { if (manual) toast('No signal — your changes are safe on this phone'); updateSyncUI(); return; }
  if (sync.busy) { sync.again = true; return; }
  sync.busy = true; updateSyncUI();
  let changed = 0;
  try {
    let failed = 0;
    for (const t of PUSH_ORDER) failed += await pushTable(t);
    for (const t of TABLES) changed += await pullTable(t);
    if (changed && dedupeExercises()) { changed++; for (const t of PUSH_ORDER) failed += await pushTable(t); }
    sync.failedRows = failed; sync.retries = 0;
    sync.error = failed ? `${failed} change${failed === 1 ? '' : 's'} couldn’t upload` : null;
    sync.lastOk = nowISO(); setMeta('lastSync', sync.lastOk);
    if (manual) toast(failed ? sync.error : 'All synced');
  } catch (e) {
    sync.error = e.message || 'Sync failed';
    if (e.kind === 'network') {
      const wait = navigator.onLine && RETRY_MS[sync.retries++];
      sync.error = wait ? 'Couldn’t reach the server · trying again' : 'Couldn’t reach the server';
      if (wait) syncSoon(wait); else sync.retries = 0;
    }
    if (manual) toast(sync.error);
  } finally {
    sync.busy = false;
    updateSyncUI();
    if (changed) refreshAfterPull();
    if (sync.again) { sync.again = false; syncSoon(1000); }
  }
}
// A fresh install adds starter exercises before its first pull, so the same name can arrive twice.
// Keep the one with history (or the oldest) and soft-delete copies that were never used.
function dedupeExercises() {
  const used = new Set(live('session_exercises').map(se => se.exercise_id));
  const byName = new Map();
  live('exercises').forEach(e => { const k = e.name.trim().toLowerCase(); byName.set(k, [...(byName.get(k) || []), e]); });
  let n = 0;
  byName.forEach(list => {
    if (list.length < 2) return;
    list.sort((a, b) => (used.has(b.id) - used.has(a.id)) || (a.created_at || '').localeCompare(b.created_at || ''));
    list.slice(1).filter(e => !used.has(e.id)).forEach(e => { remove('exercises', e.id); n++; });
  });
  return n;
}
function syncSoon(ms = 1500) { clearTimeout(sync.timer); sync.timer = setTimeout(() => syncNow(), ms); }
// After an edit, sync once things go quiet (not on every tap). With no signal this does nothing.
function syncAfterEdit() { updateSyncUI(); if (getAuth() && navigator.onLine) syncSoon(20000); }
// Don't redraw under someone who is typing or has a pop-up open.
function refreshAfterPull() {
  const a = document.activeElement;
  if ((a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)) || $('#sheet-root').children.length) return;
  rerender();
}

function syncStatus() {
  const n = dirtyCount(), a = getAuth();
  const waiting = `${n} change${n === 1 ? '' : 's'} waiting`;
  if (!a) return { tone: 'off', text: 'Not syncing', detail: n ? `${waiting} · sign in to back them up` : 'Sign in to back up your data' };
  if (a.expired) return { tone: 'bad', text: 'Sign in again', detail: n ? waiting : 'Your sign-in has run out' };
  if (sync.busy) return { tone: 'busy', text: 'Syncing…', detail: n ? waiting : '' };
  if (!navigator.onLine) return { tone: 'wait', text: 'Offline', detail: n ? `${waiting} · saved on this phone` : 'Everything is saved on this phone' };
  if (sync.error) return { tone: 'bad', text: 'Sync problem', detail: sync.error + (n && !sync.failedRows ? ` · ${waiting}` : sync.failedRows ? ' · it’ll keep trying' : '') };
  if (n) return { tone: 'wait', text: waiting, detail: 'They’ll upload shortly' };
  return { tone: 'ok', text: 'All synced', detail: sync.lastOk ? `Last synced ${daysAgo(sync.lastOk) === 'today' ? fmtTime(sync.lastOk) : fmtDate(sync.lastOk)}` : '' };
}
function syncCardHtml() {
  const s = syncStatus();
  return `<div class="sync-state" data-tone="${s.tone}"><div class="lead">${esc(s.text)}</div>${s.detail ? `<div class="sub small" style="margin-top:4px">${esc(s.detail)}</div>` : ''}</div>`;
}
const syncLineHtml = () => { const s = syncStatus(); return `<a class="sync-line" id="sync-line" href="#/more" data-tone="${s.tone}"><span>${esc(s.text)}</span></a>`; };
function updateSyncUI() {
  const s = syncStatus();
  const dot = $('#tabs [data-tab="more"] .ti');
  if (dot) dot.dataset.sync = s.tone;
  const line = $('#sync-line');
  if (line) { line.dataset.tone = s.tone; line.querySelector('span').textContent = s.text; }
  const card = $('#sync-card');
  if (card) card.innerHTML = syncCardHtml();
}
window.addEventListener('online', () => { updateSyncUI(); syncSoon(500); });
window.addEventListener('offline', updateSyncUI);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (dirtyCount() || !sync.lastOk || Date.now() - Date.parse(sync.lastOk) > 5 * 60000) syncSoon(800);
});

/* ---------- Queries ---------- */
const exercises = () => live('exercises').sort((a, b) => a.name.localeCompare(b.name));
const sessionsDesc = () => live('sessions').sort((a, b) => b.started_at.localeCompare(a.started_at));
const activeSession = () => sessionsDesc().find(s => !s.ended_at) || null;
const sesForSession = sid => live('session_exercises').filter(x => x.session_id === sid).sort((a, b) => a.position - b.position);
const setsFor = seId => live('sets').filter(x => x.session_exercise_id === seId).sort((a, b) => a.set_number - b.set_number);
const sessionById = id => { const s = state.sessions.get(id); return s && !s.deleted_at ? s : null; };

// All past entries for one exercise, newest first: [{se, session, sets}]
function exerciseHistory(exId, excludeSessionId) {
  return live('session_exercises')
    .filter(se => se.exercise_id === exId && se.session_id !== excludeSessionId)
    .map(se => ({ se, session: sessionById(se.session_id), sets: setsFor(se.id) }))
    .filter(h => h.session)
    .sort((a, b) => b.session.started_at.localeCompare(a.session.started_at));
}
function lastTime(exId, excludeSessionId) {
  return exerciseHistory(exId, excludeSessionId).find(h => h.sets.some(s => s.completed)) || null;
}
function usage(exId) {
  const h = exerciseHistory(exId);
  return { count: h.length, last: h[0] ? h[0].session.started_at : null };
}
function sessionStats(sid) {
  let sets = 0, volume = 0, cardioMin = 0;
  const ses = sesForSession(sid);
  ses.forEach(se => setsFor(se.id).forEach(s => {
    if (s.completed) { sets++; volume += (Number(s.weight_kg) || 0) * (Number(s.reps) || 0); cardioMin += Number(s.duration_min) || 0; }
  }));
  return { exercises: ses.length, sets, volume, cardioMin };
}

/* ---------- Progress (Milestone 3) ----------
   Everything here is worked out from the phone's own data each time a screen draws. Nothing is stored or synced. */
const round2 = n => Math.round(n * 100) / 100;
// One point per finished session that has completed sets, oldest first.
// Weights: top = heaviest completed weight, topSets = the completed sets at that weight, volume = kg moved.
function progressPoints(ex, { before } = {}) {
  return exerciseHistory(ex.id)
    .filter(h => h.session.ended_at && (!before || h.session.started_at < before))
    .map(h => {
      const done = h.sets.filter(s => s.completed);
      if (!done.length) return null;
      const p = { at: h.session.started_at, effort: h.se.effort || null };
      if (isCardio(ex)) {
        p.duration = done.reduce((a, s) => a + (Number(s.duration_min) || 0), 0);
        p.distance = done.reduce((a, s) => a + (Number(s.distance_m) || 0), 0);
        return p;
      }
      p.top = Math.max(...done.map(s => Number(s.weight_kg) || 0));
      p.topSets = done.filter(s => (Number(s.weight_kg) || 0) === p.top);
      p.topReps = Math.max(...p.topSets.map(s => Number(s.reps) || 0));
      p.volume = done.reduce((a, s) => a + (Number(s.weight_kg) || 0) * (Number(s.reps) || 0), 0);
      return p;
    })
    .filter(Boolean)
    .reverse();
}
// Heaviest completed set (most reps at that weight) from earlier finished sessions.
function bestSet(points) {
  let best = null;
  points.forEach(p => { if (p.top > 0 && (!best || p.top > best.w || (p.top === best.w && p.topReps > best.r))) best = { w: p.top, r: p.topReps, at: p.at }; });
  return best;
}
// Progression nudge: judged on the top weight only (lighter back-off sets are ignored). If every set at the
// latest top weight reached the target reps in 2 of the last 3 sessions, and effort wasn't max, suggest one step up.
function progressionNudge(ex, points) {
  const target = Number(ex.default_reps) || 0;
  if (isCardio(ex) || !target || !points.length) return null;
  const w = points[points.length - 1].top;
  if (!(w > 0)) return null;
  const hits = points.slice(-3).filter(p => p.top === w && p.effort !== 'max' && p.topSets.every(s => (Number(s.reps) || 0) >= target)).length;
  if (hits < 2) return null;
  const step = Number(ex.weight_step_kg) || 2.5;
  return { from: w, to: round2(w + step), target };
}
// Plateau: same top weight for 4+ sessions in a row, counting back from the latest.
function plateau(ex, points) {
  if (isCardio(ex) || points.length < 4) return null;
  const w = points[points.length - 1].top;
  if (!(w > 0)) return null;
  let n = 0;
  for (let i = points.length - 1; i >= 0 && points[i].top === w; i--) n++;
  return n >= 4 ? { w, n } : null;
}
// Does any completed set in this session beat the best from earlier sessions? Needs some history first.
function newBestIn(seId, ex, prior) {
  if (isCardio(ex)) return null;
  const best = bestSet(prior);
  if (!best) return null;
  let hit = null;
  setsFor(seId).filter(s => s.completed).forEach(s => {
    const w = Number(s.weight_kg) || 0, r = Number(s.reps) || 0;
    if (w > best.w || (w === best.w && w > 0 && r > best.r)) { if (!hit || w > hit.w || (w === hit.w && r > hit.r)) hit = { w, r }; }
  });
  return hit;
}

/* ---------- Formatting ---------- */
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtW = w => (w === null || w === undefined || w === '') ? '–' : String(Math.round(Number(w) * 100) / 100);
const fmtNum = n => Math.round(n).toLocaleString('en-GB');
const fmtDate = iso => new Date(iso).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
const fmtDateYear = iso => new Date(iso).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
const fmtTime = iso => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
function fmtDur(ms) { const m = Math.max(0, Math.round(ms / 60000)); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`; }
function daysAgo(iso) {
  if (!iso) return 'never';
  const a = new Date(); a.setHours(0, 0, 0, 0);
  const b = new Date(iso); b.setHours(0, 0, 0, 0);
  const d = Math.round((a - b) / 86400000);
  return d === 0 ? 'today' : d === 1 ? 'yesterday' : `${d} days ago`;
}
const fmtKm = m => String(Math.round(Number(m) / 10) / 100);
function fmtDist(m, ex) {
  if (m === null || m === undefined || m === '') return null;
  return metricsOf(ex).includes('distance_m') ? `${fmtNum(m)} m` : `${fmtKm(m)} km`;
}
function summariseCardio(sets, ex) {
  const done = sets.filter(s => s.completed);
  if (!done.length) return 'Not ticked';
  const has = v => v !== null && v !== undefined && v !== '';
  return done.map(s => [s.preset, has(s.duration_min) ? `${fmtW(s.duration_min)} min` : null, fmtDist(s.distance_m, ex),
    has(s.speed_kmh) ? `${fmtW(s.speed_kmh)} km/h` : null, has(s.incline) ? `incline ${fmtW(s.incline)}` : null].filter(Boolean).join(' · ') || 'Done').join(', ');
}
function summariseSets(sets, ex) {
  if (isCardio(ex)) return summariseCardio(sets, ex);
  const done = sets.filter(s => s.completed);
  if (!done.length) return 'No sets ticked';
  const same = done.every(s => s.weight_kg == done[0].weight_kg && s.reps == done[0].reps);
  if (same) return `${done.length} × ${done[0].reps ?? '–'} @ ${fmtW(done[0].weight_kg)} kg`;
  return done.map(s => `${fmtW(s.weight_kg)}×${s.reps ?? '–'}`).join(', ') + ' kg';
}

/* ---------- UI helpers ---------- */
const $ = (sel, el = document) => el.querySelector(sel);
let toastTimer;
function toast(msg, ms = 2200) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), ms);
}
function openSheet(html, { full = false, onMount } = {}) {
  closeSheet();
  const root = $('#sheet-root');
  root.innerHTML = `<div class="sheet-backdrop"></div><div class="sheet${full ? ' full' : ''}"><div class="grab"></div>${html}</div>`;
  $('.sheet-backdrop', root).onclick = closeSheet;
  const sheet = $('.sheet', root);
  if (onMount) onMount(sheet);
  return sheet;
}
function closeSheet() { $('#sheet-root').innerHTML = ''; }
function confirmSheet(title, body, okLabel, okClass = 'primary') {
  return new Promise(resolve => {
    const s = openSheet(`<div class="sheet-top"><h3>${esc(title)}</h3></div>
      ${body ? `<p class="sub">${body}</p>` : ''}
      <div class="actions"><button class="btn ${okClass}" data-ok style="text-align:center">${esc(okLabel)}</button>
      <button class="btn ghost" data-no style="text-align:center">Cancel</button></div>`);
    $('[data-ok]', s).onclick = () => { closeSheet(); resolve(true); };
    $('[data-no]', s).onclick = () => { closeSheet(); resolve(false); };
  });
}

/* ---------- Router ---------- */
const routes = [
  [/^#\/session$/, () => renderSessionTab()],
  [/^#\/session\/(.+)$/, m => renderSessionView(m[1])],
  [/^#\/library$/, () => renderLibrary()],
  [/^#\/exercise\/(.+)$/, m => renderExercise(m[1])],
  [/^#\/history$/, () => renderHistory()],
  [/^#\/more$/, () => renderMore()],
  [/^#\/reviews$/, () => renderReviews()],
  [/^#\/review\/(.+)$/, m => renderReviews(m[1])],
];
let tickTimer;
function render({ keepScroll = false } = {}) {
  const sc = $('#scroller');
  const y = sc.scrollTop;
  clearInterval(tickTimer);
  const hash = location.hash || '#/session';
  let matched = false;
  for (const [re, fn] of routes) { const m = hash.match(re); if (m) { fn(m); matched = true; break; } }
  if (!matched) { location.hash = '#/session'; return; }
  const tab = hash.split('/')[1];
  const tabFor = { session: 'session', library: 'library', exercise: 'library', history: 'history', more: 'more', reviews: 'session', review: 'session' }[tab];
  const viewingPast = tab === 'session' && hash.split('/').length > 2;
  document.querySelectorAll('#tabs a').forEach(a => a.classList.toggle('on', a.dataset.tab === (viewingPast ? 'history' : tabFor)));
  sc.scrollTop = keepScroll ? y : 0;
}
window.addEventListener('hashchange', () => { closeSheet(); render(); });
const rerender = () => render({ keepScroll: true });

/* ---------- Session tab ---------- */
function renderSessionTab() {
  const active = activeSession();
  if (active) return renderSessionEditor(active, true);
  const last = sessionsDesc().find(s => s.ended_at);
  let html = `<div class="top"><div><h1>Gym Log</h1><div class="sub">${fmtDateYear(nowISO())}</div>${syncLineHtml()}</div></div>
    <button class="btn primary big" id="start" style="margin-top:14px">Start session</button>`;
  const review = reviewsDesc()[0];
  if (review) html += `<h2>This week’s review</h2>${reviewCardHtml(review)}`;
  if (last) {
    const st = sessionStats(last.id);
    const names = sesForSession(last.id).map(se => state.exercises.get(se.exercise_id)?.name).filter(Boolean);
    html += `<h2>Last session</h2><a class="card" href="#/session/${last.id}" style="display:block;text-decoration:none;color:inherit">
      <div class="row"><strong>${fmtDate(last.started_at)}</strong><span class="spacer"></span><span class="sub">${daysAgo(last.started_at)}</span></div>
      <div class="sub" style="margin-top:4px">${st.exercises} exercises · ${st.sets} sets · ${fmtNum(st.volume)} kg moved</div>
      <div class="small sub ellipsis" style="margin-top:6px">${esc(names.join(' · '))}</div></a>`;
  }
  const stale = neglectedGroups();
  if (last && stale.length) {
    html += `<h2>Not trained lately</h2><div class="card small sub">${stale.map(g => `${esc(g.group)} <span class="badge">${g.days === null ? 'never' : g.days + ' days'}</span>`).join(' &nbsp; ')}</div>`;
  }
  if (!exercises().some(e => !isCardio(e))) {
    html += `<div class="empty-state">You have no weights exercises yet. You can add exercises as you go during a session,
      or start from a set of common machines and edit them.<br><br>
      <button class="btn" id="seed">Add 10 common machines</button></div>`;
  }
  $('#view').innerHTML = html;
  $('#start').onclick = () => {
    const s = insert('sessions', { started_at: nowISO(), ended_at: null, notes: null });
    location.hash = '#/session'; render();
    toast('Session started');
    void s;
  };
  const seed = $('#seed');
  if (seed) seed.onclick = () => { seedStarter(); toast('Added 10 exercises'); rerender(); };
}
function neglectedGroups() {
  const lastByGroup = {};
  live('session_exercises').forEach(se => {
    const ex = state.exercises.get(se.exercise_id); const s = sessionById(se.session_id);
    if (!ex || !s || !ex.muscle_group) return;
    if (!lastByGroup[ex.muscle_group] || lastByGroup[ex.muscle_group] < s.started_at) lastByGroup[ex.muscle_group] = s.started_at;
  });
  // Cardio isn't a muscle group to balance, and archived exercises don't count as something you train.
  const used = new Set(exercises().filter(e => !e.archived && !isCardio(e) && e.muscle_group !== 'Cardio').map(e => e.muscle_group).filter(Boolean));
  return [...used].map(g => ({ group: g, days: lastByGroup[g] ? Math.floor((Date.now() - new Date(lastByGroup[g])) / 86400000) : null }))
    .filter(g => g.days === null || g.days >= 14).sort((a, b) => (b.days ?? 999) - (a.days ?? 999));
}
function seedStarter() {
  STARTER.forEach(([name, kind, group]) => {
    if (!exercises().some(e => e.name.toLowerCase() === name.toLowerCase()))
      insert('exercises', { name, kind, muscle_group: group, notes: null, default_sets: 3, default_reps: 10, default_weight_kg: null, weight_step_kg: kind === 'machine' || kind === 'cable' ? 5 : 2.5, archived: false, metrics: null });
  });
  seedCardio();
}
function seedCardio() {
  let n = 0;
  CARDIO_STARTER.forEach(([name, metrics]) => {
    if (!exercises().some(e => e.name.toLowerCase() === name.toLowerCase())) {
      insert('exercises', { name, kind: 'cardio', muscle_group: 'Cardio', notes: null, metrics, default_sets: 1, default_reps: null, default_weight_kg: null, weight_step_kg: null, archived: false });
      n++;
    }
  });
  return n;
}

/* ---------- Reviews (Milestone 4) ----------
   Claude's Monday review writes one gym.reviews row per week (period_start = the Monday of the week reviewed).
   The phone only ever reads these rows: they arrive by the normal pull and are never pushed back.
   suggestions (jsonb) carries the structured parts; summary_md carries the prose. Any field may be missing. */
const REVIEW_STATUS = {
  building: { label: 'Building', tone: 'ok' },
  steady: { label: 'Steady', tone: 'steady' },
  slipping: { label: 'Slipping', tone: 'bad' },
  quiet: { label: 'Quiet week', tone: 'wait' },
  early: { label: 'Too early to tell', tone: 'muted' },
};
const WEIGHT_STATUS = { ahead: 'Ahead of plan', ontrack: 'On track', behind: 'Behind plan', reassess: 'Time to reassess', paused: 'Not enough weigh-ins' };
const reviewsDesc = () => live('reviews').sort((a, b) => (b.period_start || b.created_at || '').localeCompare(a.period_start || a.created_at || ''));
const reviewInfo = r => (r && r.suggestions && typeof r.suggestions === 'object') ? r.suggestions : {};
const reviewIsNew = r => !!r && meta.get('seenReview') !== r.id;
function reviewWeek(r) {
  if (!r.period_start) return fmtDate(r.created_at);
  const s = new Date(r.period_start + 'T12:00:00'), e = r.period_end ? new Date(r.period_end + 'T12:00:00') : null;
  const d = x => x.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
  if (!e) return 'Week of ' + d(s);
  return 'Week of ' + (s.getMonth() === e.getMonth() ? s.getDate() + '–' + d(e) : d(s) + ' – ' + d(e));
}
// A deliberately small Markdown subset: paragraphs, "- " bullets, **bold**. Everything is escaped first.
function miniMarkdown(md) {
  const inline = t => esc(t).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  return String(md || '').trim().split(/\n\s*\n/).map(block => {
    const lines = block.split('\n').map(l => l.trim()).filter(Boolean);
    if (lines.length && lines.every(l => /^[-*•]\s+/.test(l)))
      return '<ul>' + lines.map(l => `<li>${inline(l.replace(/^[-*•]\s+/, ''))}</li>`).join('') + '</ul>';
    return `<p>${inline(lines.join(' '))}</p>`;
  }).join('');
}
function reviewStatusHtml(r) {
  const st = REVIEW_STATUS[reviewInfo(r).status];
  return st ? `<span class="rv-status" data-tone="${st.tone}">${st.label}</span>` : '';
}
function reviewCardHtml(r) {
  const info = reviewInfo(r);
  const isNew = reviewIsNew(r);
  return `<a class="card rv-card" id="review-card" href="#/reviews">
    <div class="row"><span class="sub small">${esc(reviewWeek(r))}</span><span class="spacer"></span>${isNew ? '<span class="pb-badge rv-new">New</span>' : ''}</div>
    <div class="rv-headline">${esc(info.headline || 'Your weekly review')}</div>
    <div class="row" style="margin-top:6px">${reviewStatusHtml(r)}<span class="spacer"></span><span class="chev">›</span></div></a>`;
}
function reviewStatsHtml(info) {
  const s = info.stats || {};
  const cells = [];
  if (s.sessions != null) cells.push([s.sessions, s.sessions === 1 ? 'session' : 'sessions']);
  if (s.cardio_min != null) cells.push([Math.round(s.cardio_min), 'cardio min']);
  if (s.sets != null) cells.push([s.sets, 'sets']);
  if (!cells.length) return '';
  return `<div class="rv-stats">${cells.map(([v, l]) => `<div><strong>${esc(v)}</strong><span>${esc(l)}</span></div>`).join('')}</div>`;
}
function reviewFullHtml(r) {
  const info = reviewInfo(r);
  const w = info.weight && typeof info.weight === 'object' ? info.weight : null;
  const lifts = Array.isArray(info.lifts) ? info.lifts.filter(l => l && l.name) : [];
  let html = `<div class="card rv-full">
    <div class="sub small">${esc(reviewWeek(r))}</div>
    <div class="rv-headline big">${esc(info.headline || 'Your weekly review')}</div>
    <div style="margin:8px 0 2px">${reviewStatusHtml(r)}</div>
    ${reviewStatsHtml(info)}
    <div class="rv-body">${miniMarkdown(r.summary_md)}</div>`;
  if (info.action) html += `<div class="nudge rv-action"><span><strong>This week:</strong> ${esc(info.action)}</span></div>`;
  if (lifts.length) html += `<h3 class="rv-sub">Lifts</h3><div class="rv-lifts">${lifts.map(l =>
    `<div class="row"><span>${esc(l.name)}</span><span class="spacer"></span><span class="sub small">${esc(l.note || '')}</span></div>`).join('')}</div>`;
  if (w) {
    const bits = [];
    if (w.trend != null) bits.push(`trend ${Number(w.trend).toFixed(1)} kg`);
    if (w.change != null) bits.push(`${w.change > 0 ? '+' : w.change < 0 ? '−' : '±'}${Math.abs(Number(w.change)).toFixed(1)} kg this week`);
    html += `<h3 class="rv-sub">Weight</h3><div class="sub">${esc(WEIGHT_STATUS[w.status] || w.headline || '')}${bits.length ? ` · ${esc(bits.join(' · '))}` : ''}</div>`;
  }
  if (info.links) html += `<h3 class="rv-sub">Weight and training together</h3><div class="sub">${esc(info.links)}</div>`;
  return html + '</div>';
}
function renderReviews(id) {
  const all = reviewsDesc();
  const shown = id ? all.find(r => r.id === id) : all[0];
  let html = `<div class="top"><div><a class="sub small" href="#/session">‹ Session</a><h1>Weekly reviews</h1></div></div>`;
  if (!all.length) {
    html += `<div class="empty-state">Claude writes a review of your training and weight every Monday morning.
      It appears here after the app syncs, and stays readable offline.${getAuth() ? '' : '<br><br>Sign in on the More tab so reviews can reach this phone.'}</div>`;
  } else if (!shown) {
    html += `<div class="empty-state">That review isn’t on this phone any more.<br><br><a class="btn" href="#/reviews">Latest review</a></div>`;
  } else {
    html += reviewFullHtml(shown);
    const past = all.filter(r => r.id !== shown.id);
    if (past.length) {
      html += `<h2>${shown === all[0] ? 'Earlier reviews' : 'Other reviews'}</h2><div class="list">` + past.map(r =>
        `<a class="item" href="#/review/${r.id}"><div class="main"><div class="row"><span class="name">${esc(reviewWeek(r))}</span><span class="spacer"></span>${reviewStatusHtml(r)}</div>
          <div class="sub small ellipsis">${esc(reviewInfo(r).headline || '')}</div></div><span class="chev">›</span></a>`).join('') + '</div>';
    }
    if (shown === all[0] && reviewIsNew(shown)) setMeta('seenReview', shown.id);
  }
  $('#view').innerHTML = html;
}

function renderSessionView(id) {
  const s = sessionById(id);
  if (!s) { $('#view').innerHTML = `<div class="empty-state">That session doesn’t exist any more.<br><br><a class="btn" href="#/history">Back to history</a></div>`; return; }
  if (!s.ended_at) { location.hash = '#/session'; return; }
  renderSessionEditor(s, false);
}

function renderSessionEditor(session, isActive) {
  const ses = sesForSession(session.id);
  const st = sessionStats(session.id);
  let html = '';
  if (isActive) {
    html += `<div class="top"><div><h1>Session</h1><div class="sub">Started ${fmtTime(session.started_at)} · <span id="elapsed">${fmtDur(Date.now() - new Date(session.started_at))}</span></div>${syncLineHtml()}</div>
      <button class="iconbtn" id="sess-menu" aria-label="Session options">⋯</button></div>`;
    const hours = (Date.now() - new Date(session.started_at)) / 3600000;
    if (hours > 5) html += `<div class="banner">This session started ${fmtDur(Date.now() - new Date(session.started_at))} ago. Forgot to finish it?
      <div style="margin-top:8px"><button class="btn small" id="autofinish">Finish it at the last ticked set</button></div></div>`;
  } else {
    html += `<div class="top"><div><a href="#/history" class="sub" style="text-decoration:none">‹ History</a><h1>${fmtDate(session.started_at)}</h1>
      <div class="sub">${fmtTime(session.started_at)}–${fmtTime(session.ended_at)} · ${fmtDur(new Date(session.ended_at) - new Date(session.started_at))}</div></div>
      <button class="iconbtn" id="sess-menu" aria-label="Session options">⋯</button></div>`;
  }
  html += `<div class="stat-row" style="margin:6px 0 14px"><div class="stat"><div class="v">${st.exercises}</div><div class="k">exercises</div></div>
    <div class="stat"><div class="v" id="stat-sets">${st.sets}</div><div class="k">sets ticked</div></div>
    <div class="stat"><div class="v" id="stat-vol">${fmtNum(st.volume)}</div><div class="k">kg moved</div></div></div>
    <div class="sub small" id="stat-cardio" style="margin:-6px 0 12px"${st.cardioMin ? '' : ' hidden'}>Plus ${fmtW(st.cardioMin)} min of cardio</div>`;
  if (!ses.length) html += `<div class="empty-state">${isActive ? 'Add your first exercise.' : 'No exercises in this session.'}</div>`;
  ses.forEach(se => { html += exerciseCard(se, session); });
  html += `<button class="btn primary big" id="add-ex" style="margin-top:4px">+ Add exercise</button>`;
  if (isActive) html += `<button class="btn ghost big" id="finish" style="margin-top:12px">Finish session</button>`;
  $('#view').innerHTML = html;
  bindSessionEditor(session, isActive);
  if (isActive) tickTimer = setInterval(() => { const e = $('#elapsed'); if (e) e.textContent = fmtDur(Date.now() - new Date(session.started_at)); }, 30000);
}

function exerciseCard(se, session) {
  const ex = state.exercises.get(se.exercise_id) || { name: '(deleted exercise)' };
  const sets = setsFor(se.id);
  const lt = lastTime(se.exercise_id, session.id);
  // only show "last time" from sessions before this one
  const prev = lt && lt.session.started_at < session.started_at ? lt : exerciseHistory(se.exercise_id, session.id).find(h => h.session.started_at < session.started_at && h.sets.some(s => s.completed));
  if (isCardio(ex)) return cardioCard(se, ex, sets, prev);
  const meta = [ex.muscle_group, KINDS[ex.kind]].filter(Boolean).join(' · ');
  let h = `<div class="card" data-se="${se.id}">
    <div class="ex-head"><div class="main"><h3>${esc(ex.name)}</h3><div class="sub small">${esc(meta)}</div></div>
    <button class="iconbtn" data-act="ex-menu" aria-label="Exercise options">⋯</button></div>
    <div class="note${ex.notes ? '' : ' empty'}" data-act="note">${ex.notes ? '📌 ' + esc(ex.notes) : '+ Add a setup note (seat height, pin position…)'}</div>
    <div class="last">${prev ? `Last time (${fmtDate(prev.session.started_at)}): ${esc(summariseSets(prev.sets, ex))}${prev.se.effort ? ' · ' + EFFORT[prev.se.effort].short : ''}` : 'First time logging this one'}</div>
    ${progressHintsHtml(se, ex, session, sets)}
    <div class="sethead"><span>Set</span><span>kg</span><span>Reps</span><span></span></div><div class="sets">`;
  sets.forEach(s => {
    h += `<div class="setrow${s.completed ? ' done' : ''}" data-set="${s.id}">
      <span class="num">${s.set_number}</span>
      <div class="stepper"><button data-act="w-" aria-label="Less weight">−</button><input data-f="weight_kg" inputmode="decimal" value="${s.weight_kg ?? ''}" placeholder="kg" aria-label="Weight kg"><button data-act="w+" aria-label="More weight">+</button></div>
      <div class="stepper"><button data-act="r-" aria-label="Fewer reps">−</button><input data-f="reps" inputmode="numeric" value="${s.reps ?? ''}" placeholder="reps" aria-label="Reps"><button data-act="r+" aria-label="More reps">+</button></div>
      <button class="tick" data-act="tick" aria-label="Tick set">✓</button></div>`;
  });
  h += `</div><button class="addset" data-act="add-set">+ Add set</button>
    <div class="effort"><div class="lbl">How did the last set feel?</div><div class="seg">
    ${Object.entries(EFFORT).map(([k, v]) => `<button data-act="effort" data-v="${k}" class="${se.effort === k ? 'on' : ''} ${k}">${v.short}</button>`).join('')}
    </div></div></div>`;
  return h;
}

// The nudge (active sessions only, until you've lifted above the old top weight) and the "New best" badge.
function progressHintsHtml(se, ex, session, sets) {
  if (!ex.id) return '';
  const prior = progressPoints(ex, { before: session.started_at });
  const pb = newBestIn(se.id, ex, prior);
  let h = `<div class="pb-badge" data-pb${pb ? '' : ' hidden'}>${pb ? pbText(pb) : ''}</div>`;
  const n = !session.ended_at && progressionNudge(ex, prior);
  if (n && !sets.some(s => s.completed && (Number(s.weight_kg) || 0) > n.from)) {
    h += `<div class="nudge"><span>Ready to go up: you hit ${n.target} reps at ${fmtW(n.from)} kg. Try ${fmtW(n.to)} kg.</span>
      <button class="btn small" data-act="nudge" data-from="${n.from}" data-to="${n.to}">Use ${fmtW(n.to)} kg</button></div>`;
  }
  return h;
}
const pbText = pb => `★ New best: ${fmtW(pb.w)} kg × ${pb.r}`;

function pastPresets(exId, excludeSessionId) {
  const seen = new Map();
  exerciseHistory(exId, excludeSessionId).forEach(h => h.sets.forEach(s => { if (s.preset && !seen.has(s.preset.toLowerCase())) seen.set(s.preset.toLowerCase(), s.preset); }));
  return [...seen.values()];
}
function cardioCard(se, ex, sets, prev) {
  const m = metricsOf(ex);
  const s = sets[0];
  let h = `<div class="card" data-se="${se.id}">
    <div class="ex-head"><div class="main"><h3>${esc(ex.name)}</h3><div class="sub small">Cardio</div></div>
    <button class="iconbtn" data-act="ex-menu" aria-label="Exercise options">⋯</button></div>
    <div class="note${ex.notes ? '' : ' empty'}" data-act="note">${ex.notes ? '📌 ' + esc(ex.notes) : '+ Add a setup note (incline, resistance…)'}</div>
    <div class="last">${prev ? `Last time (${fmtDate(prev.session.started_at)}): ${esc(summariseSets(prev.sets, ex))}${prev.se.effort ? ' · ' + EFFORT_CARDIO[prev.se.effort] : ''}` : 'First time logging this one'}</div>`;
  if (!s) {
    h += `<button class="addset" data-act="add-set">+ Log it</button>`;
  } else {
    const presets = pastPresets(ex.id, se.session_id);
    h += `<div class="cardiorow${s.completed ? ' done' : ''}" data-set="${s.id}"><div class="cardio-fields">`;
    m.forEach(k => {
      if (k === 'preset') h += `<label class="f wide"><span>Preset programme</span><input class="input" data-f="preset" value="${esc(s.preset || '')}" placeholder="e.g. Fat burn 2" autocomplete="off" enterkeyhint="done">
        ${presets.length ? `<div class="chips">${presets.map(p => `<button class="chip${p === s.preset ? ' on' : ''}" data-act="preset" data-v="${esc(p)}">${esc(p)}</button>`).join('')}</div>` : ''}</label>`;
      if (k === 'time') h += `<label class="f"><span>Minutes</span><div class="stepper"><button data-act="t-" aria-label="Less time">−</button><input data-f="duration_min" inputmode="decimal" value="${s.duration_min ?? ''}" placeholder="min" aria-label="Minutes"><button data-act="t+" aria-label="More time">+</button></div></label>`;
      if (k === 'distance_km') h += `<label class="f"><span>Distance km</span><div class="stepper"><button data-act="d-" aria-label="Less distance">−</button><input data-f="distance_km" inputmode="decimal" value="${s.distance_m != null && s.distance_m !== '' ? fmtKm(s.distance_m) : ''}" placeholder="km" aria-label="Distance km"><button data-act="d+" aria-label="More distance">+</button></div></label>`;
      if (k === 'speed') h += `<label class="f"><span>Speed km/h</span><div class="stepper"><button data-act="s-" aria-label="Slower">−</button><input data-f="speed_kmh" inputmode="decimal" value="${s.speed_kmh ?? ''}" placeholder="km/h" aria-label="Speed km/h"><button data-act="s+" aria-label="Faster">+</button></div></label>`;
      if (k === 'incline') h += `<label class="f"><span>Incline</span><div class="stepper"><button data-act="i-" aria-label="Less incline">−</button><input data-f="incline" inputmode="decimal" value="${s.incline ?? ''}" placeholder="level" aria-label="Incline"><button data-act="i+" aria-label="More incline">+</button></div></label>`;
      if (k === 'distance_m') h += `<label class="f"><span>Distance m</span><div class="stepper"><button data-act="d-" aria-label="Less distance">−</button><input data-f="distance_m" inputmode="numeric" value="${s.distance_m ?? ''}" placeholder="m" aria-label="Distance metres"><button data-act="d+" aria-label="More distance">+</button></div></label>`;
    });
    h += `</div><button class="tick wide" data-act="tick" aria-label="Mark done">✓ Done</button></div>`;
  }
  h += `<div class="effort"><div class="lbl">How hard was it?</div><div class="seg">
    ${Object.entries(EFFORT_CARDIO).map(([k, v]) => `<button data-act="effort" data-v="${k}" class="${se.effort === k ? 'on' : ''} ${k}">${v}</button>`).join('')}
    </div></div></div>`;
  return h;
}

function bindSessionEditor(session, isActive) {
  const view = $('#view');
  $('#add-ex').onclick = () => openAddExercise(session);
  const fin = $('#finish'); if (fin) fin.onclick = () => finishSession(session);
  const af = $('#autofinish'); if (af) af.onclick = () => autoFinish(session);
  $('#sess-menu').onclick = () => sessionMenu(session, isActive);

  view.onclick = e => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const card = btn.closest('[data-se]');
    const se = card && state.session_exercises.get(card.dataset.se);
    const row = btn.closest('[data-set]');
    const set = row && state.sets.get(row.dataset.set);
    const ex = se && state.exercises.get(se.exercise_id);
    switch (btn.dataset.act) {
      case 'w-': case 'w+': {
        const step = Number(ex?.weight_step_kg) || 2.5;
        const cur = Number(set.weight_kg) || 0;
        const v = Math.max(0, Math.round((cur + (btn.dataset.act === 'w+' ? step : -step)) * 100) / 100);
        const wasBlank = set.weight_kg === null || set.weight_kg === undefined || set.weight_kg === '';
        update('sets', set.id, { weight_kg: v });
        $('input[data-f="weight_kg"]', row).value = v;
        if (wasBlank) fillDown(set.id, 'weight_kg', v);
        refreshStats(session.id); if (set.completed) refreshBest(card, se, ex, session); break;
      }
      case 'r-': case 'r+': {
        const cur = Number(set.reps) || 0;
        const v = Math.max(0, cur + (btn.dataset.act === 'r+' ? 1 : -1));
        update('sets', set.id, { reps: v });
        $('input[data-f="reps"]', row).value = v;
        refreshStats(session.id); if (set.completed) refreshBest(card, se, ex, session); break;
      }
      case 't-': case 't+': {
        const v = Math.max(0, Math.round(((Number(set.duration_min) || 0) + (btn.dataset.act === 't+' ? 1 : -1)) * 100) / 100);
        update('sets', set.id, { duration_min: v });
        $('input[data-f="duration_min"]', row).value = v;
        refreshStats(session.id); break;
      }
      case 'd-': case 'd+': {
        const v = Math.max(0, (Number(set.distance_m) || 0) + (btn.dataset.act === 'd+' ? 100 : -100));
        update('sets', set.id, { distance_m: v });
        const km = $('input[data-f="distance_km"]', row), mm = $('input[data-f="distance_m"]', row);
        if (km) km.value = fmtKm(v); if (mm) mm.value = v;
        break;
      }
      case 's-': case 's+': case 'i-': case 'i+': {
        const f = btn.dataset.act[0] === 's' ? 'speed_kmh' : 'incline';
        const v = Math.max(0, Math.round(((Number(set[f]) || 0) + (btn.dataset.act[1] === '+' ? 0.5 : -0.5)) * 10) / 10);
        update('sets', set.id, { [f]: v });
        $(`input[data-f="${f}"]`, row).value = v;
        break;
      }
      case 'preset': {
        update('sets', set.id, { preset: btn.dataset.v });
        $('input[data-f="preset"]', row).value = btn.dataset.v;
        row.querySelectorAll('[data-act="preset"]').forEach(b => b.classList.toggle('on', b === btn));
        break;
      }
      case 'tick': {
        const done = !set.completed;
        update('sets', set.id, { completed: done });
        row.classList.toggle('done', done);
        if (done && navigator.vibrate) navigator.vibrate(15);
        refreshStats(session.id);
        refreshBest(card, se, ex, session);
        break;
      }
      case 'nudge': {
        // Move the unticked sets that are still at the old top weight up to the suggested weight. Back-off sets stay put.
        const from = Number(btn.dataset.from), to = Number(btn.dataset.to);
        const todo = setsFor(se.id).filter(s => !s.completed && (Number(s.weight_kg) || 0) === from);
        if (!todo.length) { toast(`No unticked sets at ${fmtW(from)} kg`); break; }
        todo.forEach(s => update('sets', s.id, { weight_kg: to }));
        toast(`${todo.length} set${todo.length > 1 ? 's' : ''} set to ${fmtW(to)} kg`);
        rerender(); break;
      }
      case 'add-set': {
        const sets = setsFor(se.id);
        const prev = sets[sets.length - 1];
        if (isCardio(ex)) { insert('sets', { session_exercise_id: se.id, set_number: sets.length + 1, preset: prev?.preset ?? null, duration_min: prev?.duration_min ?? null, distance_m: prev?.distance_m ?? null, speed_kmh: prev?.speed_kmh ?? null, incline: prev?.incline ?? null, weight_kg: null, reps: null, completed: false }); rerender(); break; }
        insert('sets', { session_exercise_id: se.id, set_number: sets.length + 1, weight_kg: prev ? prev.weight_kg : (ex?.default_weight_kg ?? null), reps: prev ? prev.reps : (ex?.default_reps ?? null), completed: false });
        rerender(); break;
      }
      case 'effort': {
        const v = btn.dataset.v;
        update('session_exercises', se.id, { effort: se.effort === v ? null : v });
        card.querySelectorAll('.seg button').forEach(b => b.classList.toggle('on', b.dataset.v === se.effort));
        break;
      }
      case 'note': openNoteEditor(ex); break;
      case 'ex-menu': exerciseMenu(se, session); break;
    }
  };
  view.onchange = e => {
    const input = e.target.closest('input[data-f]');
    if (!input) return;
    const row = input.closest('[data-set]');
    const f = input.dataset.f;
    if (f === 'preset') {
      update('sets', row.dataset.set, { preset: input.value.trim() || null });
      row.querySelectorAll('[data-act="preset"]').forEach(b => b.classList.toggle('on', b.dataset.v === input.value.trim()));
      return;
    }
    const raw = input.value.trim().replace(',', '.');
    let v = raw === '' ? null : Number(raw);
    if (v !== null && (isNaN(v) || v < 0)) { v = null; input.value = ''; }
    if (f === 'reps' && v !== null) { v = Math.round(v); input.value = v; }
    if (f === 'distance_km') { update('sets', row.dataset.set, { distance_m: v === null ? null : Math.round(v * 1000) }); return; }
    if (f === 'distance_m' && v !== null) { v = Math.round(v); input.value = v; }
    update('sets', row.dataset.set, { [f]: v });
    if (f === 'weight_kg' || f === 'reps') fillDown(row.dataset.set, f, v);
    refreshStats(session.id);
    const card = row.closest('[data-se]'), se = card && state.session_exercises.get(card.dataset.se);
    if (se) refreshBest(card, se, state.exercises.get(se.exercise_id), session);
  };
  view.onfocusin = e => { if (e.target.matches('input[data-f]') && e.target.dataset.f !== 'preset') e.target.select(); };
}
// Show or hide the "New best" badge after a tick, with a toast the moment a best first appears.
function refreshBest(card, se, ex, session) {
  const el = card && $('[data-pb]', card);
  if (!el || !ex) return;
  const pb = newBestIn(se.id, ex, progressPoints(ex, { before: session.started_at }));
  const text = pb ? pbText(pb) : '';
  if (pb && el.textContent !== text) toast(text);
  el.textContent = text; el.hidden = !pb;
  // Once you've ticked a set above the old top weight, the nudge has done its job.
  const nudge = $('.nudge [data-from]', card);
  if (nudge && setsFor(se.id).some(s => s.completed && (Number(s.weight_kg) || 0) > Number(nudge.dataset.from))) nudge.closest('.nudge').remove();
}
// When a weight or reps value is set, copy it down to later sets of the same exercise that are still blank.
function fillDown(setId, field, value) {
  const set = state.sets.get(setId);
  if (!set || value === null) return;
  setsFor(set.session_exercise_id).filter(x => x.set_number > set.set_number && !x.completed && (x[field] === null || x[field] === undefined || x[field] === ''))
    .forEach(x => {
      update('sets', x.id, { [field]: value });
      const inp = document.querySelector(`[data-set="${x.id}"] input[data-f="${field}"]`);
      if (inp) inp.value = value;
    });
}
function refreshStats(sid) {
  const st = sessionStats(sid);
  const a = $('#stat-sets'), b = $('#stat-vol');
  if (a) a.textContent = st.sets;
  if (b) b.textContent = fmtNum(st.volume);
  const c = $('#stat-cardio');
  if (c) { c.hidden = !st.cardioMin; c.textContent = `Plus ${fmtW(st.cardioMin)} min of cardio`; }
}

function addExerciseToSession(session, ex) {
  const ses = sesForSession(session.id);
  const se = insert('session_exercises', { session_id: session.id, exercise_id: ex.id, position: ses.length ? Math.max(...ses.map(x => x.position)) + 1 : 0, effort: null, notes: null });
  const prev = lastTime(ex.id, session.id);
  if (isCardio(ex)) {
    const p = prev && prev.sets.find(s => s.completed);
    insert('sets', { session_exercise_id: se.id, set_number: 1, preset: p?.preset ?? null, duration_min: p?.duration_min ?? null, distance_m: p?.distance_m ?? null, speed_kmh: p?.speed_kmh ?? null, incline: p?.incline ?? null, weight_kg: null, reps: null, completed: false });
    return se;
  }
  if (prev) {
    prev.sets.filter(s => s.completed).forEach((s, i) => insert('sets', { session_exercise_id: se.id, set_number: i + 1, weight_kg: s.weight_kg, reps: s.reps, completed: false }));
  } else {
    const n = ex.default_sets || 3;
    for (let i = 1; i <= n; i++) insert('sets', { session_exercise_id: se.id, set_number: i, weight_kg: ex.default_weight_kg ?? null, reps: ex.default_reps ?? null, completed: false });
  }
  return se;
}

function openAddExercise(session) {
  let group = 'All', q = '';
  const inSession = new Set(sesForSession(session.id).map(se => se.exercise_id));
  const sheet = openSheet(`<div class="sheet-top"><h3>Add exercise</h3><button class="iconbtn" data-close>✕</button></div>
    <input class="input" id="ex-q" placeholder="Search exercises" autocomplete="off">
    <div class="chips" id="ex-chips"></div>
    <div class="list" id="ex-list"></div>
    <button class="btn ghost big" id="ex-new" style="margin-top:12px">+ New exercise</button>`, { full: true });
  $('[data-close]', sheet).onclick = closeSheet;
  // "Not trained lately" sits next to All when any muscle group has gone 14+ days without a session.
  const LATELY = 'Not trained lately';
  const stale = new Set(neglectedGroups().map(g => g.group));
  const groups = ['All', ...(stale.size ? [LATELY] : []), ...MUSCLE_GROUPS.filter(g => exercises().some(e => e.muscle_group === g)), ...new Set(exercises().map(e => e.muscle_group).filter(g => g && !MUSCLE_GROUPS.includes(g)))];
  function draw() {
    $('#ex-chips', sheet).innerHTML = groups.map(g => `<button class="chip${g === group ? ' on' : ''}" data-g="${esc(g)}">${esc(g)}</button>`).join('');
    const list = exercises().filter(e => !e.archived)
      .filter(e => group === 'All' || (group === LATELY ? stale.has(e.muscle_group) && !isCardio(e) : e.muscle_group === group))
      .filter(e => !q || e.name.toLowerCase().includes(q))
      .map(e => ({ e, u: usage(e.id) }))
      .sort((a, b) => b.u.count - a.u.count || a.e.name.localeCompare(b.e.name));
    $('#ex-list', sheet).innerHTML = list.length ? list.map(({ e, u }) => `
      <div class="item" data-id="${e.id}" role="button" style="${inSession.has(e.id) ? 'opacity:.45' : ''}">
        <div class="main"><div class="name">${esc(e.name)}</div><div class="sub small">${esc(e.muscle_group || '')}${u.count ? ` · ${u.count}× · last ${daysAgo(u.last)}` : ' · not done yet'}</div></div>
        <span class="chev">${inSession.has(e.id) ? '✓' : '+'}</span></div>`).join('')
      : `<div class="empty-state">${q ? 'No match.' : 'No exercises yet.'} Tap “New exercise” to add one.</div>`;
  }
  draw();
  $('#ex-q', sheet).oninput = e => { q = e.target.value.trim().toLowerCase(); draw(); };
  $('#ex-chips', sheet).onclick = e => { const c = e.target.closest('[data-g]'); if (c) { group = c.dataset.g; draw(); } };
  $('#ex-list', sheet).onclick = e => {
    const it = e.target.closest('[data-id]'); if (!it) return;
    if (inSession.has(it.dataset.id)) { toast('Already in this session'); return; }
    const se = addExerciseToSession(session, state.exercises.get(it.dataset.id));
    closeSheet(); rerender(); revealCard(se.id);
  };
  $('#ex-new', sheet).onclick = () => openExerciseForm(null, ex => {
    const se = addExerciseToSession(session, ex); rerender(); revealCard(se.id);
  }, $('#ex-q', sheet).value.trim());
}

// Bring a newly added exercise card to the top of the screen so it's obvious where it went.
function revealCard(seId) {
  requestAnimationFrame(() => {
    const card = document.querySelector(`[data-se="${seId}"]`);
    if (!card) return;
    const sc = $('#scroller');
    sc.scrollTo({ top: card.getBoundingClientRect().top - sc.getBoundingClientRect().top + sc.scrollTop - 12, behavior: 'smooth' });
    card.animate([{ boxShadow: '0 0 0 2px var(--accent)' }, { boxShadow: '0 0 0 0 transparent' }], { duration: 1200 });
  });
}

function exerciseMenu(se, session) {
  const ses = sesForSession(session.id);
  const idx = ses.findIndex(x => x.id === se.id);
  const sets = setsFor(se.id);
  const s = openSheet(`<div class="sheet-top"><h3>${esc(state.exercises.get(se.exercise_id)?.name || '')}</h3></div><div class="actions">
    <button class="btn" data-a="edit">Edit exercise and setup note</button>
    <button class="btn" data-a="history">See its history</button>
    ${idx > 0 ? '<button class="btn" data-a="up">Move up</button>' : ''}
    ${idx < ses.length - 1 ? '<button class="btn" data-a="down">Move down</button>' : ''}
    ${sets.length ? '<button class="btn" data-a="dropset">Remove last set</button>' : ''}
    <button class="btn danger" data-a="remove">Remove from this session</button></div>`);
  s.onclick = async e => {
    const a = e.target.closest('[data-a]')?.dataset.a; if (!a) return;
    if (a === 'edit') return openExerciseForm(state.exercises.get(se.exercise_id), () => rerender());
    if (a === 'history') { closeSheet(); location.hash = '#/exercise/' + se.exercise_id; return; }
    if (a === 'up' || a === 'down') {
      const other = ses[idx + (a === 'up' ? -1 : 1)];
      const p = se.position; update('session_exercises', se.id, { position: other.position }); update('session_exercises', other.id, { position: p });
      if (se.position === other.position) update('session_exercises', se.id, { position: p + (a === 'up' ? -1 : 1) });
    }
    if (a === 'dropset') remove('sets', sets[sets.length - 1].id);
    if (a === 'remove') {
      closeSheet();
      if (!(await confirmSheet('Remove this exercise?', 'Its sets in this session will be removed too.', 'Remove', 'danger'))) return;
      sets.forEach(x => remove('sets', x.id)); remove('session_exercises', se.id);
    }
    closeSheet(); rerender();
  };
}

function sessionMenu(session, isActive) {
  const s = openSheet(`<div class="sheet-top"><h3>Session</h3></div><div class="actions">
    <button class="btn" data-a="note">${session.notes ? 'Edit' : 'Add'} session note</button>
    <button class="btn danger" data-a="delete">Delete this session</button></div>
    ${session.notes ? `<p class="sub">📝 ${esc(session.notes)}</p>` : ''}`);
  s.onclick = async e => {
    const a = e.target.closest('[data-a]')?.dataset.a; if (!a) return;
    if (a === 'note') {
      const t = openSheet(`<div class="sheet-top"><h3>Session note</h3></div><textarea class="input" id="sn">${esc(session.notes || '')}</textarea>
        <button class="btn primary big" id="sn-save" style="margin-top:10px">Save</button>`);
      $('#sn-save', t).onclick = () => { update('sessions', session.id, { notes: $('#sn', t).value.trim() || null }); closeSheet(); toast('Saved'); };
      return;
    }
    if (a === 'delete') {
      closeSheet();
      if (!(await confirmSheet('Delete this session?', 'Everything logged in it will be removed.', 'Delete', 'danger'))) return;
      sesForSession(session.id).forEach(se => { setsFor(se.id).forEach(x => remove('sets', x.id)); remove('session_exercises', se.id); });
      remove('sessions', session.id);
      toast('Session deleted');
      location.hash = isActive ? '#/session' : '#/history'; render();
    }
  };
}

async function finishSession(session) {
  const st = sessionStats(session.id);
  if (!st.sets) {
    if (!(await confirmSheet('No sets ticked', 'Nothing has been ticked off in this session. Discard it?', 'Discard session', 'danger'))) return;
    sesForSession(session.id).forEach(se => { setsFor(se.id).forEach(x => remove('sets', x.id)); remove('session_exercises', se.id); });
    remove('sessions', session.id);
    toast('Session discarded'); render(); return;
  }
  if (!(await confirmSheet('Finish session?', `${st.exercises} exercises · ${st.sets} sets · ${fmtNum(st.volume)} kg moved`, 'Finish'))) return;
  // drop unticked sets so history shows what was actually done
  sesForSession(session.id).forEach(se => setsFor(se.id).forEach(s => { if (!s.completed) remove('sets', s.id); }));
  update('sessions', session.id, { ended_at: nowISO() });
  toast('Session saved');
  location.hash = '#/session/' + session.id;
  syncSoon(1500);
}
function autoFinish(session) {
  let last = session.started_at;
  sesForSession(session.id).forEach(se => setsFor(se.id).forEach(s => { if (s.completed && s.updated_at > last) last = s.updated_at; }));
  if (last === session.started_at) last = new Date(new Date(session.started_at).getTime() + 3600000).toISOString();
  sesForSession(session.id).forEach(se => setsFor(se.id).forEach(s => { if (!s.completed) remove('sets', s.id); }));
  update('sessions', session.id, { ended_at: last });
  toast('Session finished');
  location.hash = '#/session/' + session.id;
}

/* ---------- Exercise form ---------- */
function openExerciseForm(ex, onSaved, presetName = '') {
  const isNew = !ex;
  const e = ex || { name: presetName, kind: 'machine', muscle_group: '', notes: '', default_sets: 3, default_reps: 10, default_weight_kg: null, weight_step_kg: 5 };
  const s = openSheet(`<div class="sheet-top"><h3>${isNew ? 'New exercise' : 'Edit exercise'}</h3><button class="iconbtn" data-close>✕</button></div>
    <label class="f"><span>Name</span><input class="input" id="f-name" value="${esc(e.name)}" placeholder="e.g. Leg press" autocomplete="off"></label>
    <div class="row" style="gap:8px">
      <label class="f" style="flex:1"><span>Type</span><select class="input" id="f-kind">${Object.entries(KINDS).map(([k, v]) => `<option value="${k}"${e.kind === k ? ' selected' : ''}>${v}</option>`).join('')}</select></label>
      <label class="f" style="flex:1"><span>Muscle group</span><input class="input" id="f-group" list="groups" value="${esc(e.muscle_group || '')}" placeholder="Choose or type"></label>
    </div>
    <datalist id="groups">${MUSCLE_GROUPS.map(g => `<option value="${g}">`).join('')}</datalist>
    <label class="f"><span>Setup note — shown every time you do this exercise</span><textarea class="input" id="f-notes" placeholder="e.g. Seat on 4, back pad at 2, handles in the middle hole">${esc(e.notes || '')}</textarea></label>
    <div id="f-cardio"${e.kind === 'cardio' ? '' : ' hidden'}>
      <label class="f"><span>What to record each time</span><select class="input" id="f-track">${Object.entries(CARDIO_TRACKS).map(([k, v]) => `<option value="${k}"${trackKeyOf(e) === k ? ' selected' : ''}>${v.label}</option>`).join('')}</select></label>
    </div>
    <div id="f-weights"${e.kind === 'cardio' ? ' hidden' : ''}>
    <div class="sub small" style="margin-bottom:6px">Starting point for the first time you log it</div>
    <div class="grid3">
      <label class="f"><span>Sets</span><input class="input" id="f-sets" inputmode="numeric" value="${e.default_sets ?? ''}"></label>
      <label class="f"><span>Reps</span><input class="input" id="f-reps" inputmode="numeric" value="${e.default_reps ?? ''}"></label>
      <label class="f"><span>Weight kg</span><input class="input" id="f-w" inputmode="decimal" value="${e.default_weight_kg ?? ''}"></label>
    </div>
    <label class="f"><span>Weight jumps (what the + and − buttons add), kg</span><input class="input" id="f-step" inputmode="decimal" value="${e.weight_step_kg ?? ''}"></label>
    </div>
    <button class="btn primary big" id="f-save">${isNew ? 'Add exercise' : 'Save'}</button>
    ${isNew ? '' : `<button class="btn ghost big" id="f-archive" style="margin-top:10px">${e.archived ? 'Restore to the library' : 'Archive (hide from the add list)'}</button>`}`, { full: true });
  $('[data-close]', s).onclick = closeSheet;
  $('#f-kind', s).onchange = ev => {
    const k = ev.target.value;
    if (isNew) $('#f-step', s).value = ['machine', 'cable'].includes(k) ? 5 : 2.5;
    $('#f-cardio', s).hidden = k !== 'cardio'; $('#f-weights', s).hidden = k === 'cardio';
    if (k === 'cardio' && !$('#f-group', s).value.trim()) $('#f-group', s).value = 'Cardio';
  };
  const num = (id, int) => { const v = $(id, s).value.trim().replace(',', '.'); if (v === '') return null; const n = Number(v); return isNaN(n) ? null : int ? Math.round(n) : n; };
  $('#f-save', s).onclick = () => {
    const name = $('#f-name', s).value.trim();
    if (!name) { toast('Give it a name'); return; }
    if (exercises().some(x => x.name.toLowerCase() === name.toLowerCase() && x.id !== ex?.id)) { toast('You already have one called that'); return; }
    const kind = $('#f-kind', s).value;
    const fields = kind === 'cardio' ? {
      name, kind, muscle_group: $('#f-group', s).value.trim() || 'Cardio', notes: $('#f-notes', s).value.trim() || null,
      metrics: CARDIO_TRACKS[$('#f-track', s).value].metrics, default_sets: 1, default_reps: null, default_weight_kg: null, weight_step_kg: null,
    } : {
      name, kind, muscle_group: $('#f-group', s).value.trim() || null, notes: $('#f-notes', s).value.trim() || null, metrics: null,
      default_sets: num('#f-sets', true), default_reps: num('#f-reps', true), default_weight_kg: num('#f-w'), weight_step_kg: num('#f-step') || 2.5,
    };
    const saved = isNew ? insert('exercises', Object.assign(fields, { archived: false })) : update('exercises', ex.id, fields);
    closeSheet(); toast(isNew ? 'Exercise added' : 'Saved');
    onSaved && onSaved(saved);
  };
  const arch = $('#f-archive', s);
  if (arch) arch.onclick = () => { update('exercises', ex.id, { archived: !ex.archived }); closeSheet(); toast(ex.archived ? 'Archived' : 'Restored'); onSaved && onSaved(ex); };
}
function openNoteEditor(ex) {
  const s = openSheet(`<div class="sheet-top"><h3>Setup note</h3><button class="iconbtn" data-close>✕</button></div>
    <div class="sub" style="margin-bottom:8px">${esc(ex.name)} — shown every time you do it</div>
    <textarea class="input" id="n-text" placeholder="e.g. Seat on 4, back pad at 2">${esc(ex.notes || '')}</textarea>
    <button class="btn primary big" id="n-save" style="margin-top:10px">Save note</button>`);
  $('[data-close]', s).onclick = closeSheet;
  $('#n-save', s).onclick = () => { update('exercises', ex.id, { notes: $('#n-text', s).value.trim() || null }); closeSheet(); rerender(); toast('Note saved'); };
}

/* ---------- Library ---------- */
let libQuery = '', libShowArchived = false;
function renderLibrary() {
  const all = exercises();
  const shown = all.filter(e => libShowArchived ? e.archived : !e.archived).filter(e => !libQuery || e.name.toLowerCase().includes(libQuery));
  const byGroup = {};
  shown.forEach(e => (byGroup[e.muscle_group || 'Other'] = byGroup[e.muscle_group || 'Other'] || []).push(e));
  const order = [...MUSCLE_GROUPS, ...Object.keys(byGroup).filter(g => !MUSCLE_GROUPS.includes(g))].filter(g => byGroup[g]);
  let html = `<div class="top"><h1>Exercises</h1><button class="btn primary small" id="lib-new">+ New</button></div>
    <input class="input" id="lib-q" placeholder="Search" value="${esc(libQuery)}" autocomplete="off">`;
  if (!all.some(e => !isCardio(e))) html += `<div class="empty-state">No weights exercises yet.<br><br><button class="btn" id="seed">Add 10 common machines</button></div>`;
  order.forEach(g => {
    html += `<h2>${esc(g)}</h2><div class="list">${byGroup[g].map(e => {
      const u = usage(e.id);
      return `<a class="item" href="#/exercise/${e.id}"><div class="main"><div class="name">${esc(e.name)}${e.notes ? ' <span class="small">📌</span>' : ''}</div>
        <div class="sub small">${KINDS[e.kind] || ''}${u.count ? ` · ${u.count}× · last ${daysAgo(u.last)}` : ' · not done yet'}</div></div><span class="chev">›</span></a>`;
    }).join('')}</div>`;
  });
  if (all.some(e => e.archived)) html += `<button class="btn ghost" id="lib-arch" style="width:100%;margin-top:18px">${libShowArchived ? 'Show active exercises' : 'Show archived exercises'}</button>`;
  $('#view').innerHTML = html;
  $('#lib-new').onclick = () => openExerciseForm(null, ex => { location.hash = '#/exercise/' + ex.id; });
  $('#lib-q').oninput = e => {
    libQuery = e.target.value.trim().toLowerCase();
    const pos = e.target.selectionStart; render({ keepScroll: true });
    const q = $('#lib-q'); q.focus(); q.setSelectionRange(pos, pos);
  };
  const seed = $('#seed'); if (seed) seed.onclick = () => { seedStarter(); toast('Added 10 exercises'); rerender(); };
  const arch = $('#lib-arch'); if (arch) arch.onclick = () => { libShowArchived = !libShowArchived; rerender(); };
}

// Small line chart of the last 12 sessions, drawn as SVG so it needs no library and works offline.
// Weights: top weight per session as the line, kg moved as faint bars behind it. Bodyweight (no weight): best reps.
// Cardio: distance, or time if the machine records no distance.
function progressChart(ex, points) {
  const pts = points.slice(-12);
  if (!pts.length) return '';
  let val, unit, fmt, bars = null;
  if (isCardio(ex)) {
    const km = metricsOf(ex).includes('distance_km');
    if (metricsOf(ex).some(m => m.startsWith('distance')) && pts.some(p => p.distance > 0)) {
      val = p => p.distance; unit = km ? 'Distance, km' : 'Distance, m'; fmt = v => km ? fmtKm(v) : fmtNum(v);
    } else { val = p => p.duration; unit = 'Time, min'; fmt = fmtW; }
  } else if (pts.some(p => p.top > 0)) {
    val = p => p.top; unit = 'Top weight, kg'; fmt = fmtW; bars = p => p.volume;
  } else { val = p => p.topReps; unit = 'Best reps'; fmt = v => String(v); }
  const W = 340, H = 150, L = 36, R = 10, T = 14, B = 22, pw = W - L - R, ph = H - T - B;
  const vs = pts.map(val);
  let lo = Math.min(...vs), hi = Math.max(...vs);
  if (lo === hi) { const pad = Math.max(1, Math.abs(hi) * 0.1); lo -= pad; hi += pad; }
  const x = i => pts.length === 1 ? L + pw / 2 : L + (i * pw) / (pts.length - 1);
  const y = v => T + ph - ((v - lo) / (hi - lo)) * ph;
  const bw = Math.min(18, pw / pts.length * 0.6);
  let svg = `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(unit)} over the last ${pts.length} sessions">`;
  svg += `<line class="axis" x1="${L}" y1="${T + ph}" x2="${W - R}" y2="${T + ph}"/>`;
  if (bars) {
    const bmax = Math.max(...pts.map(bars)) || 1;
    pts.forEach((p, i) => { const bh = (bars(p) / bmax) * ph * 0.45; svg += `<rect class="bar" x="${x(i) - bw / 2}" y="${T + ph - bh}" width="${bw}" height="${bh}" rx="2"/>`; });
  }
  svg += `<text class="lbl" x="${L - 6}" y="${y(Math.max(...vs)) + 4}" text-anchor="end">${esc(fmt(Math.max(...vs)))}</text>`;
  if (Math.min(...vs) !== Math.max(...vs)) svg += `<text class="lbl" x="${L - 6}" y="${y(Math.min(...vs)) + 4}" text-anchor="end">${esc(fmt(Math.min(...vs)))}</text>`;
  if (pts.length > 1) svg += `<polyline class="line" points="${pts.map((p, i) => `${x(i)},${y(val(p))}`).join(' ')}"/>`;
  const best = Math.max(...vs);
  pts.forEach((p, i) => { svg += `<circle class="dot${val(p) === best ? ' best' : ''}" cx="${x(i)}" cy="${y(val(p))}" r="${val(p) === best ? 4.5 : 3.5}"/>`; });
  const d = iso => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
  svg += `<text class="lbl" x="${x(0)}" y="${H - 6}" text-anchor="${pts.length === 1 ? 'middle' : 'start'}">${d(pts[0].at)}</text>`;
  if (pts.length > 1) svg += `<text class="lbl" x="${x(pts.length - 1)}" y="${H - 6}" text-anchor="end">${d(pts[pts.length - 1].at)}</text>`;
  svg += `</svg>`;
  const key = `${unit}${bars ? ' · bars show kg moved' : ''}${pts.length < points.length ? ` · last ${pts.length} sessions` : ''}`;
  return `<div class="chart-card"><div class="small sub">${esc(key)}</div>${svg}${pts.length === 1 ? '<div class="small sub" style="text-align:center">One session so far. The line starts after your next one.</div>' : ''}</div>`;
}

function renderExercise(id) {
  const ex = state.exercises.get(id);
  if (!ex || ex.deleted_at) { $('#view').innerHTML = `<div class="empty-state">Exercise not found.<br><br><a class="btn" href="#/library">Back</a></div>`; return; }
  const hist = exerciseHistory(id).filter(h => h.session.ended_at && h.sets.some(s => s.completed));
  let best = null, bestVol = 0;
  hist.forEach(h => h.sets.filter(s => s.completed).forEach(s => {
    const w = Number(s.weight_kg) || 0;
    if (!best || w > best.w || (w === best.w && (s.reps || 0) > best.r)) best = { w, r: s.reps || 0, at: h.session.started_at };
  }));
  hist.forEach(h => { const v = h.sets.filter(s => s.completed).reduce((a, s) => a + (Number(s.weight_kg) || 0) * (Number(s.reps) || 0), 0); if (v > bestVol) bestVol = v; });
  let statsHtml;
  if (isCardio(ex)) {
    const done = hist.flatMap(h => h.sets.filter(s => s.completed));
    const longest = Math.max(0, ...done.map(s => Number(s.duration_min) || 0));
    const furthest = Math.max(0, ...done.map(s => Number(s.distance_m) || 0));
    const total = done.reduce((a, s) => a + (Number(s.duration_min) || 0), 0);
    const hasDist = metricsOf(ex).some(m => m.startsWith('distance'));
    statsHtml = `<div class="stat"><div class="v">${hist.length}</div><div class="k">times logged</div></div>
      <div class="stat"><div class="v">${longest ? fmtW(longest) + '<span class="small"> min</span>' : '–'}</div><div class="k">longest</div></div>
      ${hasDist ? `<div class="stat"><div class="v">${furthest ? esc(fmtDist(furthest, ex)) : '–'}</div><div class="k">furthest</div></div>`
        : `<div class="stat"><div class="v">${total ? fmtW(total) + '<span class="small"> min</span>' : '–'}</div><div class="k">total time</div></div>`}`;
  } else {
    statsHtml = `<div class="stat"><div class="v">${hist.length}</div><div class="k">times logged</div></div>
      <div class="stat"><div class="v">${best ? fmtW(best.w) + '<span class="small"> kg</span>' : '–'}</div><div class="k">${best ? `heaviest (${best.r} reps)` : 'heaviest'}</div></div>
      <div class="stat"><div class="v">${bestVol ? fmtNum(bestVol) : '–'}</div><div class="k">best session kg</div></div>`;
  }
  const effortLabel = k => isCardio(ex) ? EFFORT_CARDIO[k] : EFFORT[k].short;
  let html = `<div class="top"><div><a href="#/library" class="sub" style="text-decoration:none">‹ Exercises</a><h1>${esc(ex.name)}</h1>
    <div class="sub">${esc([ex.muscle_group, KINDS[ex.kind]].filter(Boolean).join(' · '))}${ex.archived ? ' · archived' : ''}</div></div>
    <button class="btn small" id="ex-edit">Edit</button></div>
    <div class="note${ex.notes ? '' : ' empty'}" id="ex-note">${ex.notes ? '📌 ' + esc(ex.notes) : '+ Add a setup note (seat height, pin position…)'}</div>
    <div class="stat-row" style="margin-top:12px">${statsHtml}</div>`;
  const points = progressPoints(ex);
  const nudge = progressionNudge(ex, points), flat = !nudge && plateau(ex, points);
  if (nudge) html += `<div class="nudge" style="margin-top:12px"><span>Ready to go up: you’ve hit ${nudge.target} reps at ${fmtW(nudge.from)} kg. Try ${fmtW(nudge.to)} kg next time.</span></div>`;
  if (flat) html += `<div class="flat">Top weight has been ${fmtW(flat.w)} kg for ${flat.n} sessions. Holding steady is fine while you’re losing weight.</div>`;
  if (points.length) html += `<h2>Progress</h2>${progressChart(ex, points)}`;
  html += `<h2>History</h2>`;
  if (!hist.length) html += `<div class="empty-state">Not logged yet. Your progress chart starts after the first session with this one.</div>`;
  else html += `<div class="list">${hist.map(h => `<a class="item" href="#/session/${h.session.id}"><div class="main">
      <div class="row"><span class="name">${fmtDate(h.session.started_at)}</span>${h.se.effort ? `<span class="pill-effort ${h.se.effort}">${effortLabel(h.se.effort)}</span>` : ''}</div>
      <div class="histset">${esc(summariseSets(h.sets, ex))}</div></div><span class="chev">›</span></a>`).join('')}</div>`;
  $('#view').innerHTML = html;
  $('#ex-edit').onclick = () => openExerciseForm(ex, () => rerender());
  $('#ex-note').onclick = () => openNoteEditor(ex);
}

/* ---------- History ---------- */
function renderHistory() {
  const done = sessionsDesc().filter(s => s.ended_at);
  let html = `<div class="top"><h1>History</h1></div>`;
  if (!done.length) html += `<div class="empty-state">Finished sessions will appear here.</div>`;
  let month = '';
  let open = false;
  done.forEach(s => {
    const m = new Date(s.started_at).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
    if (m !== month) {
      if (open) html += '</div>';
      const count = done.filter(x => new Date(x.started_at).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' }) === m).length;
      html += `<h2>${m} <span class="badge">${count} session${count === 1 ? '' : 's'}</span></h2><div class="list">`;
      month = m; open = true;
    }
    const st = sessionStats(s.id);
    const groups = [...new Set(sesForSession(s.id).map(se => state.exercises.get(se.exercise_id)?.muscle_group).filter(Boolean))];
    html += `<a class="item" href="#/session/${s.id}"><div class="main">
      <div class="row"><span class="name">${fmtDate(s.started_at)}</span><span class="spacer"></span><span class="sub small">${fmtDur(new Date(s.ended_at) - new Date(s.started_at))}</span></div>
      <div class="sub small">${st.exercises} exercises · ${st.sets} sets · ${fmtNum(st.volume)} kg</div>
      ${groups.length ? `<div class="sub small ellipsis">${esc(groups.join(' · '))}</div>` : ''}</div><span class="chev">›</span></a>`;
  });
  if (open) html += '</div>';
  $('#view').innerHTML = html;
}

/* ---------- More ---------- */
async function renderMore() {
  const counts = { exercises: live('exercises').length, sessions: live('sessions').filter(s => s.ended_at).length, sets: live('sets').length };
  const a = getAuth();
  const signedIn = a && !a.expired;
  $('#view').innerHTML = `<div class="top"><h1>More</h1></div>
    <h2>Sync</h2><div class="card"><div id="sync-card">${syncCardHtml()}</div>
      ${signedIn ? `<div class="sub small" style="margin-top:8px">Signed in as ${esc(a.email || '')}</div>
        <div class="row" style="margin-top:12px"><button class="btn small" id="sync-now">Sync now</button><button class="btn small ghost" id="sign-out">Sign out</button></div>`
      : `<form id="sign-in" style="margin-top:12px" autocomplete="on">
        <label class="f"><span>Email</span><input class="input" id="si-email" type="email" autocomplete="username" autocapitalize="off" value="${esc(a?.email || '')}"></label>
        <label class="f"><span>Password</span><input class="input" id="si-pass" type="password" autocomplete="current-password"></label>
        <button class="btn primary" id="si-go" type="submit" style="width:100%">Sign in</button>
        <div class="sub small" style="margin-top:8px">Your logs stay on this phone either way. Signing in also backs them up online.</div></form>`}
    </div>
    <h2>Reviews</h2><a class="card row" id="more-reviews" href="#/reviews" style="text-decoration:none;color:inherit">
      <span>Weekly reviews</span><span class="spacer"></span><span class="sub small">${live('reviews').length || 'None yet'}</span><span class="chev">›</span></a>
    <h2>Your data</h2><div class="card"><div class="sub small">${counts.exercises} exercises · ${counts.sessions} sessions · ${counts.sets} sets</div>
      <div class="sub small" id="persist" style="margin-top:4px"></div>
      <div class="row" style="margin-top:12px"><button class="btn small" id="export">Export backup</button><button class="btn small ghost" id="import">Restore from backup</button></div>
      <input type="file" id="import-file" accept="application/json,.json" hidden></div>
    <h2>About</h2><div class="card sub small">Gym Log v${APP_VERSION}<br>Exercises, sessions, setup notes, sync, progress charts and Claude’s weekly reviews.
      <div style="margin-top:10px"><button class="btn small ghost" id="check-update">Check for update</button></div></div>`;
  if (navigator.storage && navigator.storage.persisted) {
    const p = await navigator.storage.persisted();
    const el = $('#persist'); if (el) el.textContent = p ? 'Storage is marked as permanent on this device.'
      : signedIn ? 'Your phone may clear this app’s storage if it goes unused for weeks. Sign in again and everything comes back from your backup.'
      : 'Your phone may clear this app’s storage if it goes unused for weeks. Sign in to sync, or export a backup now and then.';
  }
  const form = $('#sign-in');
  if (form) form.onsubmit = async e => {
    e.preventDefault();
    const email = $('#si-email').value.trim(), pass = $('#si-pass').value;
    if (!email || !pass) { toast('Enter your email and password'); return; }
    if (!navigator.onLine) { toast('No signal — sign in when you’re online'); return; }
    const btn = $('#si-go'); btn.disabled = true; btn.textContent = 'Signing in…';
    try {
      await signIn(email, pass);
      sync.error = null;
      document.activeElement && document.activeElement.blur();
      toast('Signed in'); rerender(); syncNow();
    } catch (err) {
      btn.disabled = false; btn.textContent = 'Sign in';
      toast(err.kind === 'network' ? 'Couldn’t reach the server — try again' : /invalid/i.test(err.message) ? 'Email or password not recognised' : err.message);
    }
  };
  const sn = $('#sync-now'); if (sn) sn.onclick = () => syncNow({ manual: true });
  const so = $('#sign-out'); if (so) so.onclick = async () => {
    const n = dirtyCount();
    if (!(await confirmSheet('Sign out?', `Everything stays on this phone.${n ? ` ${n} change${n === 1 ? '' : 's'} haven’t uploaded yet; they’ll go up when you sign in again.` : ''}`, 'Sign out'))) return;
    setAuth(null); sync.error = null; rerender(); updateSyncUI();
  };
  $('#export').onclick = exportData;
  $('#import').onclick = () => $('#import-file').click();
  $('#import-file').onchange = e => importData(e.target.files[0]);
  $('#check-update').onclick = checkForUpdate;
}
async function exportData() {
  const data = { app: 'gym-log', version: APP_VERSION, exported_at: nowISO() };
  TABLES.forEach(t => (data[t] = [...state[t].values()]));
  const name = `gym-log-backup-${new Date().toISOString().slice(0, 10)}.json`;
  const blob = new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' });
  const file = new File([blob], name, { type: 'application/json' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: 'Gym Log backup' }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
async function importData(file) {
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    if (data.app !== 'gym-log') throw new Error('not a backup');
    let n = 0;
    TABLES.forEach(t => (data[t] || []).forEach(r => {
      const cur = state[t].get(r.id);
      if (!cur || (r.updated_at || '') > (cur.updated_at || '')) { r._dirty = 1; state[t].set(r.id, r); persist(t, r); n++; }
    }));
    toast(`Restored ${n} records`); rerender();
  } catch (e) { toast('That file isn’t a Gym Log backup'); }
}

/* ---------- Service worker + updates ---------- */
// "Check for update" on the More tab. GitHub Pages can keep serving the old sw.js for up to 10 minutes after a
// release, so when the normal update check finds nothing, ask for a fresh copy (the query string skips that cache)
// and compare versions, rather than claiming you're up to date.
const newerVersion = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); return false; };
async function checkForUpdate() {
  const r = await navigator.serviceWorker?.getRegistration();
  if (!r) { toast('Updates need the installed app'); return; }
  if (!navigator.onLine) { toast('You’re offline. Check again when you have signal.', 3500); return; }
  toast('Checking…', 10000);
  try { await r.update(); } catch (e) { /* fall through to the version check */ }
  if (r.waiting || r.installing) { toast('Update found'); return; }
  let published = null;
  try {
    const res = await fetch('sw.js?check=' + Date.now(), { cache: 'no-store' });
    const m = res.ok && (await res.text()).match(/CACHE\s*=\s*'gym-log-v([\d.]+)'/);
    published = m ? m[1] : null;
  } catch (e) { /* no signal */ }
  if (!published) toast('Couldn’t reach the update server. Try again with better signal.', 3500);
  else if (newerVersion(published, APP_VERSION)) toast(`v${published} is out but hasn’t reached your phone yet. Try again in a few minutes.`, 5000);
  else toast(`You’re on the latest version (v${APP_VERSION})`, 3000);
}

function setupSW() {
  if (!('serviceWorker' in navigator)) return;
  const hadController = !!navigator.serviceWorker.controller; // false on first install: no "update" to offer
  navigator.serviceWorker.register('sw.js').then(reg => {
    const showBar = () => { if (hadController) $('#update-bar').hidden = false; };
    if (reg.waiting && navigator.serviceWorker.controller) showBar();
    reg.addEventListener('updatefound', () => {
      const nw = reg.installing;
      nw && nw.addEventListener('statechange', () => { if (nw.state === 'installed' && navigator.serviceWorker.controller) showBar(); });
    });
    $('#update-btn').onclick = () => {
      if (activeSession()) toast('Updating — your session is saved');
      (reg.waiting) ? reg.waiting.postMessage('skipWaiting') : location.reload();
    };
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') reg.update().catch(() => {}); });
  }).catch(() => {});
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (hadController && !reloaded) { reloaded = true; location.reload(); } });
}

/* ---------- iOS keyboard fix ----------
   The page itself should never be scrolled. iOS scrolls it to show a focused field and sometimes
   doesn't put it back when the keyboard closes, which strands the tab bar and sheets mid-screen. */
function resetWindowScroll() {
  const a = document.activeElement;
  if (a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)) return; // keyboard still up: leave iOS alone
  if (window.scrollY || window.scrollX || document.documentElement.scrollTop || document.body.scrollTop) {
    window.scrollTo(0, 0); document.documentElement.scrollTop = 0; document.body.scrollTop = 0;
  }
}
document.addEventListener('focusout', () => { setTimeout(resetWindowScroll, 60); setTimeout(resetWindowScroll, 350); });
window.addEventListener('scroll', () => setTimeout(resetWindowScroll, 60), { passive: true });
if (window.visualViewport) window.visualViewport.addEventListener('resize', () => setTimeout(resetWindowScroll, 60));

/* ---------- Boot ---------- */
(async function boot() {
  try {
    idb = await openDB();
    await loadAll();
  } catch (e) {
    $('#view').innerHTML = `<div class="empty-state">Couldn’t open storage on this device (${esc(e && e.message)}).</div>`;
    return;
  }
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  // v1.1.0: add the three cardio machines once, for existing and new installs
  try {
    if (!localStorage.getItem('gym-log-seed-cardio')) {
      const n = seedCardio(); localStorage.setItem('gym-log-seed-cardio', '1');
      if (n) setTimeout(() => toast('Added Treadmill, Rowing machine and Stairmaster'), 600);
    }
    // v1.1.1: Treadmill also records speed and incline
    if (!localStorage.getItem('gym-log-treadmill-v2')) {
      exercises().filter(e => e.name.toLowerCase() === 'treadmill' && isCardio(e) && metricsOf(e).join() === 'time,distance_km')
        .forEach(e => update('exercises', e.id, { metrics: CARDIO_TRACKS.treadmill.metrics }));
      localStorage.setItem('gym-log-treadmill-v2', '1');
    }
  } catch (e) { /* storage unavailable: skip */ }
  sync.lastOk = meta.get('lastSync') || null;
  if (!location.hash) location.hash = '#/session';
  render();
  updateSyncUI();
  setupSW();
  syncSoon(1500);
})();
