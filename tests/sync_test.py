"""End-to-end sync test: the real app in headless Chrome at 390x844, Supabase replaced by an in-memory mock
that follows the same rules as the live database (RLS by user, FK checks, NOT NULL, check constraints, and the
gym.sync_stamp trigger: stale edits skipped, synced_at stamped by the server)."""
import json, sys, threading, time, uuid, functools, http.server, socketserver
from datetime import datetime, timezone, timedelta
from urllib.parse import urlparse, parse_qs, unquote
from playwright.sync_api import sync_playwright

APP_DIR = sys.argv[1]
SHOTS = sys.argv[2]
EMAIL, PASSWORD, USER = 'stuart@example.com', 'correct-horse', str(uuid.uuid4())
TABLES = ['exercises', 'sessions', 'session_exercises', 'sets', 'reviews']
db = {t: {} for t in TABLES}
calls = []
clock_skew = [0.0]
asleep = [0]  # answer this many requests as a sleeping database does, then wake up
reject_reps_over = [None]  # make the server reject sets with reps above this, to test partial failure
tokens = {}

def now():
    return datetime.now(timezone.utc) + timedelta(seconds=clock_skew[0])
def iso(dt):
    return dt.isoformat(timespec='microseconds')  # like Postgres: 2026-12-17T20:00:00.123456+00:00
def parse(s):
    return datetime.fromisoformat(s.replace('Z', '+00:00'))

FK = {'session_exercises': [('session_id', 'sessions'), ('exercise_id', 'exercises')], 'sets': [('session_exercise_id', 'session_exercises')]}
NN = {'exercises': ['name', 'kind', 'archived'], 'sessions': ['started_at'], 'session_exercises': ['session_id', 'exercise_id', 'position'], 'sets': ['session_exercise_id', 'set_number', 'completed']}
KINDS = {'machine', 'free_weight', 'cable', 'bodyweight', 'cardio', 'other'}
COLS = {
  'exercises': ['id','user_id','name','kind','muscle_group','notes','default_sets','default_reps','default_weight_kg','weight_step_kg','archived','created_at','updated_at','deleted_at','metrics','synced_at'],
  'sessions': ['id','user_id','started_at','ended_at','notes','created_at','updated_at','deleted_at','synced_at'],
  'session_exercises': ['id','user_id','session_id','exercise_id','position','effort','notes','created_at','updated_at','deleted_at','synced_at'],
  'sets': ['id','user_id','session_exercise_id','set_number','weight_kg','reps','completed','created_at','updated_at','deleted_at','duration_min','distance_m','preset','speed_kmh','incline','synced_at'],
  'reviews': ['id','user_id','period_start','period_end','summary_md','suggestions','created_at','updated_at','deleted_at','synced_at'],
}

class PgError(Exception):
    def __init__(self, status, code, msg): self.status, self.code, self.msg = status, code, msg

def upsert(table, row, uid):
    unknown = [k for k in row if k not in COLS[table]]
    if unknown: raise PgError(400, 'PGRST204', f'Could not find the {unknown[0]} column')
    for c in NN.get(table, []):
        if row.get(c) is None: raise PgError(400, '23502', f'null value in column "{c}"')
    if table == 'exercises' and row['kind'] not in KINDS: raise PgError(400, '23514', 'kind check')
    if table == 'session_exercises' and row.get('effort') not in (None, 'easy', 'moderate', 'max'): raise PgError(400, '23514', 'effort check')
    if table == 'sets' and reject_reps_over[0] is not None and (row.get('reps') or 0) > reject_reps_over[0]: raise PgError(400, '23514', 'reps check (test)')
    for col, parent in FK.get(table, []):
        p = db[parent].get(row[col])
        if not p or p['user_id'] != uid: raise PgError(409, '23503', f'violates foreign key {col}')
    old = db[table].get(row['id'])
    if old and old['user_id'] != uid: raise PgError(403, '42501', 'row-level security')
    new = dict(old or {c: None for c in COLS[table]})
    new.update(row); new['user_id'] = uid
    if old:
        if parse(new['updated_at']) < parse(old['updated_at']): return None  # trigger returns null: skipped
        if parse(new['updated_at']) == parse(old['updated_at']): new['updated_at'] = iso(now())
    new['synced_at'] = iso(now())
    return new

def json_resp(route, status, body, headers=None):
    route.fulfill(status=status, content_type='application/json', body=json.dumps(body), headers=headers or {})

def handle(route, request):
    u = urlparse(request.url); q = parse_qs(u.query, keep_blank_values=True); path = u.path
    calls.append((request.method, path, u.query))
    if asleep[0] > 0:
        asleep[0] -= 1
        return json_resp(route, 540, {'message': 'Project paused'})
    h = request.headers
    if h.get('apikey') != 'sb_publishable_tf375w2WljNuuKg0uyQIkQ_MUpS_Olz': return json_resp(route, 401, {'message': 'No API key'})
    if path == '/auth/v1/token':
        body = json.loads(request.post_data or '{}')
        if q['grant_type'][0] == 'password':
            if body.get('email') != EMAIL or body.get('password') != PASSWORD:
                return json_resp(route, 400, {'error': 'invalid_grant', 'error_description': 'Invalid login credentials', 'msg': 'Invalid login credentials'})
        elif q['grant_type'][0] == 'refresh_token':
            if body.get('refresh_token') not in tokens.values() and body.get('refresh_token') not in [t for t in tokens if t.startswith('r-')]:
                pass
            if not body.get('refresh_token', '').startswith('r-'): return json_resp(route, 400, {'error': 'invalid_grant', 'msg': 'Invalid Refresh Token'})
        acc, ref = 'a-' + uuid.uuid4().hex, 'r-' + uuid.uuid4().hex
        tokens[acc] = time.time() + 3600
        return json_resp(route, 200, {'access_token': acc, 'refresh_token': ref, 'expires_in': 3600, 'expires_at': int(time.time()) + 3600, 'token_type': 'bearer', 'user': {'id': USER, 'email': EMAIL}})
    if path.startswith('/rest/v1/'):
        table = path.split('/')[-1]
        auth = h.get('authorization', '')
        tok = auth.replace('Bearer ', '')
        if tok not in tokens or tokens[tok] < time.time(): return json_resp(route, 401, {'code': 'PGRST303', 'message': 'JWT expired'})
        uid = USER
        if request.method == 'GET':
            if h.get('accept-profile') != 'gym': return json_resp(route, 404, {'code': 'PGRST205', 'message': 'not found in public'})
            rows = [r for r in db[table].values() if r['user_id'] == uid]
            if 'synced_at' in q:
                since = parse(unquote(q['synced_at'][0][3:]))
                rows = [r for r in rows if parse(r['synced_at']) > since]
            if 'id' in q:
                ids = q['id'][0][4:-1].split(',')
                rows = [r for r in rows if r['id'] in ids]
            rows.sort(key=lambda r: (r['synced_at'], r['id']))
            off = int(q.get('offset', ['0'])[0]); lim = int(q.get('limit', ['100000'])[0])
            return json_resp(route, 200, rows[off:off + lim])
        if request.method == 'POST':
            if h.get('content-profile') != 'gym': return json_resp(route, 404, {'code': 'PGRST205', 'message': 'not found in public'})
            rows = json.loads(request.post_data)
            keys = set(rows[0].keys())
            if any(set(r.keys()) != keys for r in rows): return json_resp(route, 400, {'code': 'PGRST102', 'message': 'All object keys must match'})
            staged = {}
            try:
                out = []
                for r in rows:
                    saved = db[table]; db[table] = {**saved, **staged}
                    try: n = upsert(table, r, uid)
                    finally: db[table] = saved
                    if n: staged[n['id']] = n; out.append({'id': n['id'], 'updated_at': n['updated_at']})
            except PgError as e:
                return json_resp(route, e.status, {'code': e.code, 'message': e.msg})
            db[table].update(staged)  # all-or-nothing, like one transaction
            return json_resp(route, 201, out)
    return json_resp(route, 404, {'message': 'unknown'})

class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass
srv = socketserver.TCPServer(('127.0.0.1', 0), functools.partial(Quiet, directory=APP_DIR))
port = srv.server_address[1]
threading.Thread(target=srv.serve_forever, daemon=True).start()
BASE = f'http://127.0.0.1:{port}/index.html'

results = []
def check(name, ok, info=''):
    results.append((name, bool(ok), info))
    print(('PASS ' if ok else 'FAIL ') + name + (f'  [{info}]' if info and not ok else ''))

with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/usr/bin/google-chrome', args=['--no-sandbox'])
    ctx = b.new_context(viewport={'width': 390, 'height': 844}, device_scale_factor=2, service_workers='block')
    ctx.route('https://tghcswpjfumozhzkmydj.supabase.co/**', handle)
    page = ctx.new_page()
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.on('console', lambda m: m.type == 'error' and 'Failed to load resource' not in m.text and errors.append(m.text))
    page.goto(BASE); page.wait_for_selector('#start')
    ev = page.evaluate
    shot = lambda n: page.screenshot(path=f'{SHOTS}/{n}.png')

    # --- 1. Log a session while signed out
    page.click('#seed'); page.click('#start')
    page.click('#add-ex'); page.click('#ex-list .item >> nth=0'); page.wait_for_timeout(300)
    page.fill('[data-set] input[data-f="weight_kg"] >> nth=0', '40'); page.keyboard.press('Tab')
    page.fill('[data-set] input[data-f="reps"] >> nth=0', '10'); page.keyboard.press('Tab')
    for i in range(3): page.click(f'[data-act="tick"] >> nth={i}')
    page.click('[data-act="effort"][data-v="moderate"]')
    page.click('#add-ex'); page.fill('#ex-q', 'tread'); page.click('#ex-list .item >> nth=0'); page.wait_for_timeout(300)
    page.fill('input[data-f="duration_min"]', '20'); page.keyboard.press('Tab')
    page.fill('input[data-f="distance_km"]', '2.5'); page.keyboard.press('Tab')
    page.click('.cardiorow [data-act="tick"]')
    shot('01-session-signed-out')
    check('Session tab shows status while signed out', 'Not syncing' in page.inner_text('#sync-line'))
    page.click('#finish'); page.click('[data-ok]'); page.wait_for_timeout(500)
    dirty = ev('dirtyCount()')
    check('Edits are waiting while signed out', dirty > 10, dirty)
    check('No server calls while signed out', not [c for c in calls if c[1].startswith('/rest')])

    # --- 2. Sign in: wrong password, then right
    page.goto(BASE + '#/more'); page.wait_for_selector('#sign-in')
    shot('02-more-signed-out')
    page.fill('#si-email', EMAIL); page.fill('#si-pass', 'wrong'); page.click('#si-go'); page.wait_for_timeout(400)
    check('Wrong password message', 'not recognised' in page.inner_text('#toast'), page.inner_text('#toast'))
    page.fill('#si-pass', PASSWORD); page.click('#si-go')
    page.wait_for_function('document.querySelector("#sync-card") && document.querySelector("#sync-card").innerText.includes("All synced")', timeout=8000)
    shot('03-more-synced')
    check('Everything pushed', ev('dirtyCount()') == 0)
    local_n = ev("['exercises','sessions','session_exercises','sets'].reduce((n,t)=>n+state[t].size,0)")
    server_n = sum(len(db[t]) for t in ['exercises', 'sessions', 'session_exercises', 'sets'])
    check('Server has every local record', local_n == server_n, f'{local_n} vs {server_n}')
    s = next(r for r in db['sets'].values() if r['weight_kg'] == 40)
    check('Weights set arrived intact', s['reps'] == 10 and s['completed'] is True)
    c = next(r for r in db['sets'].values() if r['duration_min'] == 20)
    check('Cardio set arrived intact (2.5 km stored as metres)', c['distance_m'] == 2500)
    se = next(r for r in db['session_exercises'].values() if r['effort'] == 'moderate')
    check('Effort arrived', se is not None)
    pushes = [c for c in calls if c[0] == 'POST' and c[1].startswith('/rest')]
    order = [c[1].split('/')[-1] for c in pushes]
    check('Pushed parents before children', order.index('exercises') < order.index('sessions') < order.index('session_exercises') < order.index('sets'), order)

    # --- 3. Changes made on the server (a Claude review, an edited note) come down
    rid = str(uuid.uuid4()); t = iso(now())
    db['reviews'][rid] = {'id': rid, 'user_id': USER, 'period_start': '2026-12-14', 'period_end': '2026-12-20', 'summary_md': 'Good week', 'suggestions': None, 'created_at': t, 'updated_at': t, 'deleted_at': None, 'synced_at': t}
    ex_id = next(k for k, v in db['exercises'].items() if v['name'] == 'Leg press')
    db['exercises'][ex_id] = dict(db['exercises'][ex_id], notes='Seat 4', updated_at=iso(now()), synced_at=iso(now()))
    page.click('#sync-now'); page.wait_for_timeout(1200)
    check('Review pulled', ev(f'!!state.reviews.get("{rid}")'))
    check('Server edit pulled', ev(f'state.exercises.get("{ex_id}").notes') == 'Seat 4')
    check('Pulled timestamps normalised to phone format', ev(f'state.exercises.get("{ex_id}").updated_at').endswith('Z'))

    # --- 4. Offline at the gym, then signal returns
    ctx.set_offline(True)
    page.goto(BASE + '#/session'); page.wait_for_selector('#start')
    page.click('#start'); page.click('#add-ex'); page.click('#ex-list .item >> nth=0'); page.wait_for_timeout(300)
    for i in range(2): page.click(f'[data-act="tick"] >> nth={i}')
    page.wait_for_timeout(300)
    line = page.inner_text('#sync-line')
    shot('04-offline-session')
    check('Shows Offline with no signal', 'Offline' in line, line)
    page.click('#finish'); page.click('[data-ok]'); page.wait_for_timeout(2500)
    waiting = ev('dirtyCount()')
    check('Offline edits wait on the phone', waiting > 0, waiting)
    n_before = len(calls)
    ctx.set_offline(False)
    page.wait_for_function('dirtyCount() === 0', timeout=8000)
    check('Back online: uploaded without a tap', ev('dirtyCount()') == 0 and len(calls) > n_before)

    # --- 5. Conflict: the server already has a newer edit of the same record
    ex = db['exercises'][ex_id]
    future = iso(now() + timedelta(minutes=5))
    db['exercises'][ex_id] = dict(ex, notes='Seat 5 (newer, from elsewhere)', updated_at=future, synced_at=iso(now()))
    ev(f'update("exercises", "{ex_id}", {{ notes: "Seat 3 (older)" }})')
    ev('syncNow()'); page.wait_for_timeout(1200)
    check('Server keeps the newer edit', db['exercises'][ex_id]['notes'].startswith('Seat 5'))
    check('Phone takes the newer edit and is clean', ev(f'state.exercises.get("{ex_id}").notes').startswith('Seat 5') and ev('dirtyCount()') == 0)

    # --- 6. Newer phone edit wins over the server
    ev(f'state.exercises.get("{ex_id}").updated_at = "{future.replace("+00:00", "Z")}"')
    ev(f'update("exercises", "{ex_id}", {{ notes: "Seat 6 (newest, phone)" }})')
    ev('syncNow()'); page.wait_for_timeout(1000)
    check('Newer phone edit reaches the server', db['exercises'][ex_id]['notes'].startswith('Seat 6'))

    # --- 7. One record the server rejects doesn't block the rest
    reject_reps_over[0] = 50
    sid = ev('activeSession() ? activeSession().id : null')
    se_id = ev('live("session_exercises")[0].id')
    bad = ev(f'insert("sets", {{ session_exercise_id: "{se_id}", set_number: 9, weight_kg: 10, reps: 99, completed: true }}).id')
    good = ev(f'insert("sets", {{ session_exercise_id: "{se_id}", set_number: 10, weight_kg: 10, reps: 8, completed: true }}).id')
    ev('syncNow()'); page.wait_for_timeout(1200)
    check('Good record uploaded beside a rejected one', good in db['sets'] and bad not in db['sets'])
    check('Rejected record stays waiting, and says so', ev(f'state.sets.get("{bad}")._dirty') == 1 and 'couldn' in ev('syncStatus().detail'), ev('syncStatus().detail'))
    page.goto(BASE + '#/more'); page.wait_for_timeout(300); shot('05-more-problem')
    reject_reps_over[0] = None
    ev('syncNow()'); page.wait_for_timeout(1000)
    check('Retried and cleared once the server accepts it', bad in db['sets'] and ev('dirtyCount()') == 0)

    # --- 8. Expired token is refreshed silently
    ev('(() => { const a = getAuth(); a.expires_at = 1; setAuth(a); })()')
    n = len([c for c in calls if 'refresh_token' in c[2]])
    ev(f'update("exercises", "{ex_id}", {{ notes: "Seat 7" }})')
    ev('syncNow()'); page.wait_for_timeout(1000)
    check('Token refreshed and sync carried on', len([c for c in calls if 'refresh_token' in c[2]]) == n + 1 and db['exercises'][ex_id]['notes'] == 'Seat 7')

    # --- 9. Token rejected early by the server: refresh once and retry
    ev('(() => { const a = getAuth(); a.access_token = "a-revoked"; setAuth(a); })()')
    ev(f'update("exercises", "{ex_id}", {{ notes: "Seat 8" }})')
    ev('syncNow()'); page.wait_for_timeout(1000)
    check('Rejected token: refreshed and retried', db['exercises'][ex_id]['notes'] == 'Seat 8')

    # --- 10. Deletions sync as soft deletes
    victim = ev('live("sets")[0].id')
    ev(f'remove("sets", "{victim}")'); ev('syncNow()'); page.wait_for_timeout(1000)
    check('Delete synced as deleted_at, row kept', db['sets'][victim]['deleted_at'] is not None)

    # --- 11. Sleeping database: one request per try, sign-in kept, and it retries without a tap
    ev('RETRY_MS.splice(0, 4, 1500, 1500, 1500, 1500)')  # same behaviour, shorter waits
    ev('live("exercises").slice(0, 3).forEach(e => update("exercises", e.id, { muscle_group: "Asleep test" }))')
    asleep[0] = 2; n = len(calls)
    ev('syncNow()'); page.wait_for_timeout(600)
    check('Asleep: stops after one request, not one per record', len(calls) == n + 1, len(calls) - n)
    check('Asleep: says it is trying again, nothing lost', 'trying again' in ev('syncStatus().detail') and ev('dirtyCount()') == 3, ev('syncStatus().detail'))
    page.wait_for_function('dirtyCount() === 0 && !sync.error', timeout=8000)
    check('Awake: uploaded without a tap', len([e for e in db['exercises'].values() if e['muscle_group'] == 'Asleep test']) == 3)
    ev('(() => { const a = getAuth(); a.expires_at = 1; setAuth(a); })()')
    asleep[0] = 1
    ev('syncNow()'); page.wait_for_timeout(600)
    check('Asleep during token refresh: still signed in', ev('!!getAuth() && !getAuth().expired'))
    page.wait_for_function('!sync.busy && !sync.error', timeout=8000)
    asleep[0] = 10**6; n = len(calls)
    ev('syncNow()'); page.wait_for_function("sync.error === 'Couldn’t reach the server'", timeout=12000)
    page.wait_for_timeout(2500)
    check('Never wakes: gives up after 5 tries', len(calls) == n + 5, len(calls) - n)
    asleep[0] = 0
    ev('syncNow()'); page.wait_for_function('!sync.busy && !sync.error', timeout=8000)

    # --- 12. Phone wiped (iOS cleared storage): sign in again and everything comes back
    snapshot = {t: len([r for r in db[t].values()]) for t in TABLES}
    page.evaluate('localStorage.clear()')
    page.evaluate("new Promise(r => { idb.close(); const q = indexedDB.deleteDatabase('gym-log'); q.onsuccess = q.onerror = q.onblocked = () => r(); })")
    page.goto(BASE + '#/more'); page.reload(); page.wait_for_selector('#sign-in')
    check('Wiped phone starts empty', ev('state.sessions.size') == 0)
    page.fill('#si-email', EMAIL); page.fill('#si-pass', PASSWORD); page.click('#si-go')
    page.wait_for_function('document.querySelector("#sync-card") && document.querySelector("#sync-card").innerText.includes("All synced")', timeout=8000)
    restored = {t: ev(f'live("{t}").length') for t in TABLES}
    live_snapshot = {t: len([r for r in db[t].values() if not r['deleted_at']]) for t in TABLES}
    check('Fresh phone restored every record from the server', restored == live_snapshot, f'{restored} vs {live_snapshot}')
    names = ev('live("exercises").map(e => e.name.toLowerCase())')
    check('No duplicate exercises after a restore', len(names) == len(set(names)), sorted(names))
    check('Library the same size as before the wipe', len(names) == len([r for r in db['exercises'].values() if not r['deleted_at']]) and len(names) == 13, len(names))
    check('Restored notes intact', ev(f'state.exercises.get("{ex_id}").notes') == 'Seat 8')
    check('Nothing pushed back after a restore', ev('dirtyCount()') == 0)
    page.goto(BASE + '#/history'); page.wait_for_timeout(300); shot('06-history-restored')
    hist = page.inner_text('#view')
    check('History shows the restored sessions', hist.count('exercises') >= 2, hist[:200])

    # --- 13. Sign out keeps data
    page.goto(BASE + '#/more'); page.wait_for_selector('#sign-out'); page.click('#sign-out'); page.click('[data-ok]'); page.wait_for_timeout(300)
    check('Signed out, data still on the phone', ev('live("sessions").length') >= 2 and page.query_selector('#sign-in') is not None)
    page.goto(BASE + '#/session'); page.wait_for_timeout(300); shot('07-home-signed-out')

    # --- layout and errors
    check('Page itself never scrolls', ev('document.scrollingElement.scrollHeight <= innerHeight + 1'))
    check('No JavaScript errors', not errors, errors[:3])
    b.close()

print(f"\n{sum(r[1] for r in results)}/{len(results)} passed")
sys.exit(0 if all(r[1] for r in results) else 1)
