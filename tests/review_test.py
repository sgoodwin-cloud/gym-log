"""Milestone 4 reviews: the real app in headless Chrome at 390x844 with Supabase blocked (offline).
Review rows are merged in exactly as a pull would deliver them, then the Session-tab card, the Reviews
screen, the earlier-reviews list, "New" handling, Markdown escaping and the read-only rule are checked.
Run: python3 tests/review_test.py <repo dir> <screenshot dir>"""
import sys, json, threading, functools, http.server, socketserver
from playwright.sync_api import sync_playwright

APP_DIR, SHOTS = sys.argv[1], sys.argv[2]

class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass
srv = socketserver.TCPServer(('127.0.0.1', 0), functools.partial(Quiet, directory=APP_DIR))
threading.Thread(target=srv.serve_forever, daemon=True).start()
BASE = f'http://127.0.0.1:{srv.server_address[1]}/index.html'

results = []
def check(name, ok, info=''):
    results.append((name, bool(ok)))
    print(('PASS ' if ok else 'FAIL ') + name + (f'  [{info}]' if info and not ok else ''))

T = '2026-12-21T08:45:00.000Z'
def row(rid, start, end, md, sugg):
    return {'id': rid, 'user_id': 'u1', 'period_start': start, 'period_end': end, 'summary_md': md, 'suggestions': sugg,
            'created_at': T, 'updated_at': T, 'deleted_at': None, 'synced_at': T}

LATEST = row('11111111-1111-4111-8111-111111111111', '2026-12-14', '2026-12-20',
  "Two sessions this week, both full-body, with **leg press** holding at 100 kg.\n\n- Legs and chest covered twice\n- Back only once\n\n<script>window.pwned=1</script>",
  {'status': 'building', 'headline': 'Two solid sessions, legs moving up', 'action': 'Add a third short session on Saturday.',
   'stats': {'sessions': 2, 'cardio_min': 45, 'sets': 31},
   'lifts': [{'name': 'Leg press', 'note': '100 kg, up 5'}, {'name': 'Chest press', 'note': 'steady at 40 kg'}],
   'weight': {'status': 'ontrack', 'trend': 97.4, 'change': -0.6},
   'links': 'Too early to tell: about 8 weeks of both are needed.'})
OLDER = row('22222222-2222-4222-8222-222222222222', '2026-12-07', '2026-12-13', 'A quiet week.', {'status': 'quiet', 'headline': 'Only one session'})
BARE = row('33333333-3333-4333-8333-333333333333', '2026-11-30', '2026-12-06', 'Plain text only, no structured parts.', None)

with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/usr/bin/google-chrome', args=['--no-sandbox'])
    ctx = b.new_context(viewport={'width': 390, 'height': 844}, device_scale_factor=2, service_workers='block')
    ctx.route('https://tghcswpjfumozhzkmydj.supabase.co/**', lambda r: r.abort())
    page = ctx.new_page()
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.on('console', lambda m: m.type == 'error' and 'Failed to load resource' not in m.text and errors.append(m.text))
    page.goto(BASE); page.wait_for_selector('#start')
    ev = page.evaluate
    shot = lambda n: page.screenshot(path=f'{SHOTS}/{n}.png', full_page=False)

    check('no review card before any review', page.locator('#review-card').count() == 0)
    page.goto(BASE + '#/reviews'); page.wait_for_selector('h1')
    check('empty Reviews screen explains Mondays', 'every Monday' in page.inner_text('#view'))
    shot('rv-00-empty')

    # deliver three reviews the way a pull does (mergeRow), oldest first
    for r in (BARE, OLDER, LATEST):
        ev(f'(r => {{ mergeRow("reviews", r); persist("reviews", state.reviews.get(r.id)); }})({json.dumps(r)})')
    page.wait_for_timeout(1000)
    page.goto(BASE + '#/session'); page.reload(); page.wait_for_selector('#start')

    card = page.locator('#review-card')
    check('card shows after reload (stored offline)', card.count() == 1)
    t = card.inner_text() if card.count() else ''
    check('card: latest headline', 'Two solid sessions' in t, t)
    check('card: status label', 'Building' in t, t)
    check('card: New badge', 'New' in t, t)
    check('card: week range', 'Week of 14–20 Dec' in t, t)
    shot('rv-01-session-card')

    card.click(); page.wait_for_selector('.rv-full')
    v = page.inner_text('#view')
    check('screen: headline', 'Two solid sessions, legs moving up' in v)
    check('screen: stats', '45' in v and 'cardio min' in v and '31' in v)
    check('screen: bullets rendered', page.locator('.rv-body li').count() == 2)
    check('screen: bold rendered', page.locator('.rv-body strong').inner_text() == 'leg press')
    check('screen: script escaped, not run', ev('!window.pwned') and '<script>' in v)
    check('screen: action', 'Add a third short session' in v)
    check('screen: lifts', 'Leg press' in v and '100 kg, up 5' in v)
    check('screen: weight line', 'On track' in v and '97.4' in v and '−0.6 kg this week' in v)
    check('screen: too early line', 'Too early to tell' in v)
    check('screen: earlier reviews listed', page.locator('a[href^="#/review/"]').count() == 2)
    check('tab bar highlights Session', page.locator('#tabs a.on').get_attribute('data-tab') == 'session')
    shot('rv-02-screen-top')
    page.locator('#scroller').evaluate('e => e.scrollTop = e.scrollHeight'); page.wait_for_timeout(100)
    shot('rv-03-screen-bottom')

    page.goto(BASE + '#/session'); page.wait_for_selector('#start')
    check('New badge gone once read', 'New' not in page.locator('#review-card').inner_text())

    page.goto(BASE + '#/review/' + BARE['id']); page.wait_for_selector('.rv-full')
    v = page.inner_text('#view')
    check('week across months', 'Week of 30 Nov – 6 Dec' in page.inner_text('#view'))
    check('bare review (no suggestions) opens', 'Plain text only' in v and 'Your weekly review' in v)
    check('bare review: other reviews listed', page.locator('a[href^="#/review/"]').count() == 2)
    shot('rv-04-bare')

    page.goto(BASE + '#/review/nope'); page.wait_for_selector('h1')
    check('missing review handled', 'isn’t on this phone' in page.inner_text('#view'))

    page.goto(BASE + '#/more'); page.wait_for_selector('#more-reviews')
    check('More tab links to reviews with count', '3' in page.inner_text('#more-reviews'))
    check('About text updated', 'weekly reviews.' in page.inner_text('#view'))

    check('reviews never marked to upload', ev('[...state.reviews.values()].every(r => !r._dirty)'))
    check('reviews not in push order', ev('!PUSH_ORDER.includes("reviews")'))

    # a newer review arriving later becomes the card and is New again
    newer = row('44444444-4444-4444-8444-444444444444', '2026-12-21', '2026-12-27', 'Christmas week.', {'status': 'early', 'headline': 'Holding steady over Christmas'})
    ev(f'(r => {{ mergeRow("reviews", r); persist("reviews", state.reviews.get(r.id)); }})({json.dumps(newer)})')
    page.goto(BASE + '#/session'); page.wait_for_selector('#review-card')
    t = page.locator('#review-card').inner_text()
    check('newer review takes the card and is New', 'Holding steady over Christmas' in t and 'New' in t and 'Too early to tell' in t, t)

    # soft-deleted review disappears
    ev(f'mergeRow("reviews", Object.assign({json.dumps(newer)}, {{deleted_at: "2026-12-28T09:00:00.000Z", updated_at: "2026-12-28T09:00:00.000Z"}}))')
    page.goto(BASE + '#/more'); page.goto(BASE + '#/session'); page.wait_for_selector('#review-card')
    check('soft-deleted review hidden', 'Two solid sessions' in page.locator('#review-card').inner_text())

    check('no console errors', not errors, errors)
    b.close()

passed = sum(ok for _, ok in results)
print(f'{passed}/{len(results)} passed')
sys.exit(0 if passed == len(results) else 1)
