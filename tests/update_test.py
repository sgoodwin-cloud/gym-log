"""'Check for update' on the More tab, with the service worker running: up to date, a new release that GitHub's
cache is still hiding from the phone, a new release the phone can see, and offline.
Run: python3 tests/update_test.py <repo dir> <screenshot dir>"""
import re, sys, threading, functools, http.server, socketserver
from playwright.sync_api import sync_playwright

APP_DIR, SHOTS = sys.argv[1], sys.argv[2]
class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass
srv = socketserver.TCPServer(('127.0.0.1', 0), functools.partial(Quiet, directory=APP_DIR))
threading.Thread(target=srv.serve_forever, daemon=True).start()
BASE = f'http://127.0.0.1:{srv.server_address[1]}/index.html'
SW = open(f'{APP_DIR}/sw.js').read()
NEXT = re.sub(r"gym-log-v[\d.]+", 'gym-log-v9.0.0', SW)

results = []
def check(name, ok, info=''):
    results.append(bool(ok)); print(('PASS ' if ok else 'FAIL ') + name + (f'  [{info}]' if not ok else ''))

with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/usr/bin/google-chrome', args=['--no-sandbox'])
    ctx = b.new_context(viewport={'width': 390, 'height': 844}, device_scale_factor=2)
    ctx.route('https://tghcswpjfumozhzkmydj.supabase.co/**', lambda r: r.abort())
    page = ctx.new_page()
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto(BASE); page.wait_for_function('navigator.serviceWorker.controller !== null', timeout=15000)
    page.goto(BASE + '#/more'); page.reload(); page.wait_for_selector('#check-update')  # like an installed app: opened with the worker in charge
    page.wait_for_timeout(2500)  # let first-run toasts clear

    def ask():
        page.evaluate("document.querySelector('#toast').textContent = ''")
        page.click('#check-update')
        page.wait_for_function("document.querySelector('#toast').textContent !== ''", timeout=15000)
        page.wait_for_function("!/Checking/.test(document.querySelector('#toast').textContent)", timeout=15000)
        return page.inner_text('#toast')

    t = ask()
    check('up to date: says so, with the version', t == f"You’re on the latest version (v{page.evaluate('APP_VERSION')})", t)

    # GitHub's cache still hands out the old sw.js, but the fresh copy is newer
    ctx.route('**/sw.js?check=*', lambda r: r.fulfill(status=200, content_type='text/javascript', body=NEXT))
    t = ask()
    check('stale cache: says the new version is out but not here yet', t.startswith('v9.0.0 is out but hasn’t reached your phone yet'), t)
    page.screenshot(path=f'{SHOTS}/upd-01-stale.png')
    ctx.unroute('**/sw.js?check=*')

    ctx.set_offline(True)
    t = ask() if False else (page.click('#check-update'), page.wait_for_timeout(200), page.inner_text('#toast'))[2]
    check('offline: says so instead of claiming up to date', t.startswith('You’re offline'), t)
    ctx.set_offline(False)

    # the new release really is visible: normal path, update bar appears
    open(f'{APP_DIR}/sw.js', 'w').write(NEXT)
    try:
        t = ask()
        check('new release visible: "Update found"', t == 'Update found', t)
        page.wait_for_selector('#update-bar:not([hidden])', timeout=10000)
        check('update bar appears', True)
    finally:
        open(f'{APP_DIR}/sw.js', 'w').write(SW)
    check('no page errors', not errors, errors)
    b.close()
print(f'\n{sum(results)}/{len(results)} passed'); sys.exit(0 if all(results) else 1)
