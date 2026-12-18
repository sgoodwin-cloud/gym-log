"""Milestone 3 progress views: the real app in headless Chrome at 390x844, loaded with a few weeks of history
(including the real 17 Dec 2026 session's shape), checking the chart, personal bests, progression nudge
(top weight only), plateau flag and neglect hints. No network: progress must work offline.
Run: python3 tests/progress_test.py <repo dir> <screenshot dir>"""
import sys, threading, functools, http.server, socketserver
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

# Builds history straight into the app's store. sess(daysAgo, [[exercise, effort, [[kg, reps], ...]], ...])
SEED = r"""
(() => {
  const ex = {};
  const mk = (name, group, kind, step, reps) => ex[name] = insert('exercises', { name, kind, muscle_group: group, notes: null,
    default_sets: 3, default_reps: reps, default_weight_kg: null, weight_step_kg: step, archived: false, metrics: kind === 'cardio' ? ['time', 'distance_km', 'speed', 'incline'] : null });
  mk('Chest press', 'Chest', 'machine', 5, 10);
  mk('Leg press', 'Legs', 'machine', 5, 10);
  mk('Shoulder press', 'Shoulders', 'machine', 5, 10);
  mk('Leg extension', 'Legs', 'machine', 5, 10);
  mk('Ab crunch', 'Core', 'machine', 5, 12);
  mk('Treadmill', 'Cardio', 'cardio', null, null);
  mk('Upper Back', 'Back', 'machine', 5, 10);
  const day = n => new Date(Date.now() - n * 86400000);
  const sess = (n, items) => {
    const start = day(n); start.setHours(19, 0, 0, 0);
    const s = insert('sessions', { started_at: start.toISOString(), ended_at: new Date(start.getTime() + 2400000).toISOString(), notes: null });
    items.forEach(([name, effort, sets], i) => {
      const se = insert('session_exercises', { session_id: s.id, exercise_id: ex[name].id, position: i, effort, notes: null });
      sets.forEach((st, j) => insert('sets', Object.assign({ session_exercise_id: se.id, set_number: j + 1, completed: true, weight_kg: null, reps: null },
        Array.isArray(st) ? { weight_kg: st[0], reps: st[1] } : st)));
    });
  };
  const x3 = (w, r) => [[w, r], [w, r], [w, r]];
  sess(30, [['Treadmill', 'moderate', [{ duration_min: 20, distance_m: 2500 }]]]);
  sess(22, [['Shoulder press', 'moderate', x3(10, 8)], ['Ab crunch', 'easy', x3(20, 12)], ['Treadmill', 'easy', [{ duration_min: 22, distance_m: 2900 }]]]);
  sess(21, [['Chest press', 'easy', x3(35, 10)], ['Shoulder press', 'moderate', x3(10, 8)], ['Leg extension', 'max', x3(35, 10)]]);
  sess(8, [['Chest press', 'easy', x3(40, 10)], ['Leg press', 'easy', [[100, 10], [80, 10], [80, 10]]], ['Shoulder press', 'moderate', x3(10, 8)],
           ['Treadmill', 'moderate', [{ duration_min: 25, distance_m: 3400 }]]]);
  // the real 17 Dec 2026 session's shape, as the latest
  sess(1, [['Leg extension', 'moderate', x3(35, 10)], ['Leg press', 'easy', [[100, 10], [80, 10], [80, 10]]],
           ['Chest press', 'easy', [[35, 10], [35, 10], [40, 10]]], ['Shoulder press', 'moderate', x3(10, 8)], ['Upper Back', 'moderate', [[25, 10], [30, 10], [35, 10]]]]);
  return Object.fromEntries(Object.entries(ex).map(([k, v]) => [k, v.id]));
})()
"""

with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/usr/bin/google-chrome', args=['--no-sandbox'])
    ctx = b.new_context(viewport={'width': 390, 'height': 844}, device_scale_factor=2, service_workers='block')
    ctx.route('https://tghcswpjfumozhzkmydj.supabase.co/**', lambda r: r.abort())  # offline for Supabase
    page = ctx.new_page()
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.on('console', lambda m: m.type == 'error' and 'Failed to load resource' not in m.text and errors.append(m.text))
    page.goto(BASE); page.wait_for_selector('#start')
    ev = page.evaluate
    shot = lambda n: page.screenshot(path=f'{SHOTS}/{n}.png', full_page=False)
    ids = ev(SEED)
    page.wait_for_timeout(1000)  # let IndexedDB finish writing before reloading
    page.reload(); page.wait_for_selector('#start')

    # --- rules, straight from the logic ---
    def rule(fn, name):
        return ev(f"(() => {{ const ex = state.exercises.get('{ids[name]}'); return {fn}(ex, progressPoints(ex)); }})()")
    n = rule('progressionNudge', 'Chest press')
    check('nudge: chest press 40 kg hit in 2 of last 3 -> try 45', n and n['from'] == 40 and n['to'] == 45, n)
    n = rule('progressionNudge', 'Leg press')
    check('nudge: leg press judged on top weight (100 then 80, 80) -> try 105', n and n['to'] == 105, n)
    check('nudge: shoulder press missing target reps -> none', rule('progressionNudge', 'Shoulder press') is None)
    check('nudge: leg extension, one of two hits was effort max -> none', rule('progressionNudge', 'Leg extension') is None)
    check('nudge: upper back, only one session -> none', rule('progressionNudge', 'Upper Back') is None)
    check('nudge: never for cardio', rule('progressionNudge', 'Treadmill') is None)
    pl = rule('plateau', 'Shoulder press')
    check('plateau: shoulder press 10 kg for 4 sessions', pl and pl['n'] == 4 and pl['w'] == 10, pl)
    check('plateau: chest press -> none', rule('plateau', 'Chest press') is None)
    stale = ev("neglectedGroups().map(g => g.group)")
    check('neglect: Core (22 days) listed', 'Core' in stale, stale)
    check('neglect: Cardio never listed', 'Cardio' not in stale, stale)
    check('neglect: Legs (trained yesterday) not listed', 'Legs' not in stale, stale)

    # --- Session tab and Add exercise filter ---
    page.goto(BASE + '#/session'); page.wait_for_selector('#start'); shot('m3-01-home')
    page.click('#start'); page.wait_for_selector('#add-ex')
    page.click('#add-ex'); page.wait_for_selector('#ex-chips')
    chips = ev("[...document.querySelectorAll('#ex-chips .chip')].map(c => c.textContent)")
    check('add sheet: "Not trained lately" chip next to All', chips[:2] == ['All', 'Not trained lately'], chips)
    page.click('#ex-chips [data-g="Not trained lately"]'); page.wait_for_timeout(100)
    names = ev("[...document.querySelectorAll('#ex-list .name')].map(n => n.textContent)")
    check('add sheet: filter shows only Core exercises', names == ['Ab crunch'], names)
    shot('m3-02-add-filter')
    page.click('#ex-chips [data-g="All"]')
    page.click(f'#ex-list [data-id="{ids["Chest press"]}"]'); page.wait_for_timeout(200)

    # --- nudge on the card, "Use 45 kg", then a new best ---
    card = f'[data-se] >> nth=0'
    check('card: nudge shown', page.locator('.nudge').count() == 1)
    shot('m3-03-card-nudge')
    page.click('[data-act="nudge"]'); page.wait_for_timeout(200)
    ws = ev("[...document.querySelectorAll('[data-se] input[data-f=weight_kg]')].map(i => i.value)")
    check('use: only the set at the old top weight moves up (35, 35, 45)', ws == ['35', '35', '45'], ws)
    check('card: no badge before ticking', ev("document.querySelector('[data-pb]').hidden"))
    page.click('[data-se] .setrow:nth-child(3) [data-act="tick"]'); page.wait_for_timeout(200)
    badge = ev("(() => { const b = document.querySelector('[data-pb]'); return b.hidden ? null : b.textContent; })()")
    check('tick 45 x 10: "New best" badge', badge == '★ New best: 45 kg × 10', badge)
    check('tick 45: nudge goes straight away', page.locator('.nudge').count() == 0)
    shot('m3-04-card-best')
    page.click('[data-se] .setrow:nth-child(3) [data-act="tick"]'); page.wait_for_timeout(200)
    check('untick: badge goes away', ev("document.querySelector('[data-pb]').hidden"))
    page.click('[data-se] .setrow:nth-child(3) [data-act="tick"]'); page.wait_for_timeout(100)
    ev("rerender()"); page.wait_for_timeout(100)
    check('nudge hides once you have lifted above the old top weight', page.locator('.nudge').count() == 0)
    # first time on an exercise: no badge, no nudge
    page.click('#add-ex'); page.wait_for_selector('#ex-list')
    ev(f"(() => {{ const ex = state.exercises.get('{ids['Upper Back']}'); }})()")
    page.click(f'#ex-list [data-id="{ids["Shoulder press"]}"]'); page.wait_for_timeout(200)
    check('shoulder press card: no nudge (missed reps)', page.locator(f'[data-se] >> nth=1').locator('.nudge').count() == 0)

    # --- exercise screens ---
    page.goto(BASE + f'#/exercise/{ids["Chest press"]}'); page.wait_for_selector('.chart')
    check('chest press screen: chart with 3 sessions', page.locator('.chart .dot').count() == 3)
    check('chest press screen: nudge line', page.locator('.nudge').count() == 1)
    check('chest press screen: no plateau', page.locator('.flat').count() == 0)
    shot('m3-05-chest-detail')
    page.goto(BASE + f'#/exercise/{ids["Shoulder press"]}'); page.wait_for_selector('.chart')
    check('shoulder press screen: plateau line', page.locator('.flat').count() == 1)
    shot('m3-06-shoulder-plateau')
    page.goto(BASE + f'#/exercise/{ids["Upper Back"]}'); page.wait_for_selector('.chart')
    check('upper back: single-session chart note', 'One session so far' in page.inner_text('.chart-card'))
    shot('m3-07-single')
    page.goto(BASE + f'#/exercise/{ids["Treadmill"]}'); page.wait_for_selector('.chart')
    check('treadmill: distance chart in km', 'Distance, km' in page.inner_text('.chart-card'))
    shot('m3-08-treadmill')
    page.goto(BASE + f'#/exercise/{ids["Leg press"]}'); page.wait_for_selector('.chart')
    shot('m3-09-legpress')

    # --- iOS shell rule: the page itself never scrolls ---
    check('page never scrolls (only #scroller)', ev("document.scrollingElement.scrollHeight <= window.innerHeight + 1"))
    check('no console errors', not errors, errors)
    b.close()

failed = [n for n, ok in results if not ok]
print(f'\n{len(results) - len(failed)}/{len(results)} passed')
sys.exit(1 if failed else 0)
