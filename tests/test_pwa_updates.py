"""Actual Chromium worker lifecycle on localhost; external Firebase is blocked.
Run python tests/test_pwa_updates.py (requires Playwright and Chromium).
"""
from pathlib import Path
from functools import partial
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from threading import Thread
import json, os, shutil, subprocess, sys, tempfile
from playwright.sync_api import sync_playwright
ROOT=Path(__file__).resolve().parents[1]
class Handler(SimpleHTTPRequestHandler):
    def log_message(self,*args): pass
    def end_headers(self):
        self.send_header('Cache-Control','no-store')
        super().end_headers()
    extensions_map={**SimpleHTTPRequestHandler.extensions_map,'.mjs':'text/javascript','.js':'text/javascript'}

def run():
    with tempfile.TemporaryDirectory() as tmp:
        site=Path(tmp)/'PieChart';site.mkdir()
        for path in ROOT.iterdir():
            if path.is_file() and path.suffix in {'.js','.mjs','.html','.json','.png','.webmanifest'}: shutil.copy2(path,site/path.name)
        (site/'tools').mkdir();shutil.copy2(ROOT/'tools/build_release.py',site/'tools/build_release.py')
        server=ThreadingHTTPServer(('127.0.0.1',0),partial(Handler,directory=tmp));Thread(target=server.serve_forever,daemon=True).start()
        url=f'http://127.0.0.1:{server.server_port}/PieChart/index.html'
        initial=json.loads((site/'app-version.json').read_text())['version']
        major,minor,patch=map(int,initial.split('.'))
        bad=f'{major}.{minor}.{patch+1:03d}'; good=f'{major}.{minor}.{patch+2:03d}'
        def build(version): subprocess.run([sys.executable,str(site/'tools/build_release.py'),version],check=True)
        try:
            with sync_playwright() as p:
                browser=p.chromium.launch(executable_path=os.environ.get('CHROMIUM_PATH','/usr/bin/chromium'),headless=not bool(os.environ.get('DISPLAY')),args=['--no-sandbox'])
                context=browser.new_context();context.route('https://**/*',lambda route:route.abort())
                # Accelerate only the app's initial 15-second timer; real worker registration.
                context.add_init_script('''const originalSetTimeout=window.setTimeout;window.setTimeout=function(fn,ms,...args){return originalSetTimeout(fn,ms===15000?25:ms,...args)};''')
                page=context.new_page();page.goto(url);page.wait_for_function("navigator.serviceWorker.getRegistration().then(r=>!!r?.active)",timeout=30000)
                assert page.title().endswith('v'+initial)
                page.reload();page.wait_for_function('!!navigator.serviceWorker.controller')
                page.evaluate("window.__draft='unsaved';localStorage.setItem('update-test-private','retain');")
                # An inconsistent release must never replace the active shell.
                build(bad); original=(site/'piechart-shared.js').read_bytes();(site/'piechart-shared.js').write_bytes(original+b'\n// mismatched bytes')
                page.evaluate('navigator.serviceWorker.getRegistration().then(r=>r.update())')
                page.wait_for_function('navigator.serviceWorker.getRegistration().then(r=>!r.installing&&!r.waiting)',timeout=30000)
                assert page.evaluate('window.__draft')=='unsaved' and page.title().endswith('v'+initial)
                assert not page.evaluate("bad=>caches.keys().then(keys=>keys.some(k=>k.endsWith(':'+bad)))",bad)
                # Repair publication under a new release identifier.
                (site/'piechart-shared.js').write_bytes(original);build(good)
                page.evaluate('navigator.serviceWorker.getRegistration().then(r=>r.update())')
                page.wait_for_function('navigator.serviceWorker.getRegistration().then(r=>!!r.waiting)',timeout=30000)
                assert page.evaluate('window.__draft')=='unsaved' and page.title().endswith('v'+initial)
                # A forged visible activation message must also be rejected by worker.
                page.evaluate("navigator.serviceWorker.getRegistration().then(r=>r.waiting.postMessage({type:'PIECHART_ACTIVATE_WHEN_HIDDEN'}))")
                page.wait_for_timeout(300);assert page.evaluate('navigator.serviceWorker.getRegistration().then(r=>!!r.waiting)')
                # Real browser visibility changes when using a headed display.
                if os.environ.get('DISPLAY'):
                    page.evaluate("window.PieChartDB={state:{pending:true},hasUnsyncedWrites:()=>true}")
                    other=context.new_page();other.goto('about:blank');other.bring_to_front()
                    page.wait_for_function('document.hidden');page.wait_for_timeout(300)
                    assert page.evaluate('navigator.serviceWorker.getRegistration().then(r=>!!r.waiting)')
                    page.evaluate("window.PieChartDB={state:{},hasUnsyncedWrites:()=>false};window.dispatchEvent(new Event('piechart-db-state'))")
                    page.wait_for_function('navigator.serviceWorker.getRegistration().then(r=>!r.waiting&&!r.installing)',timeout=30000)
                    page.bring_to_front();assert page.title().endswith('v'+initial) and page.evaluate('window.__draft')=='unsaved'
                    assert page.evaluate("version=>fetch('fibre-groups.js?v='+version).then(r=>r.ok)",initial)
                    other.close()
                # A page outside the worker scope can observe natural activation
                # without keeping the retiring worker's clients alive.
                probe=context.new_page();probe.goto(url.split('/PieChart/')[0]+'/')
                page.close()
                probe.wait_for_function('url=>navigator.serviceWorker.getRegistration(url).then(r=>!!r?.active&&r.active.state==="activated"&&!r.waiting&&!r.installing)',arg=url,timeout=30000)
                page=context.new_page();page.goto(url);probe.close()
                page.wait_for_function("version=>document.title.endsWith('v'+version)",arg=good,timeout=30000)
                assert page.evaluate("localStorage.getItem('update-test-private')")=='retain'
                assert page.evaluate("version=>fetch('piechart-shared.js?v='+version).then(r=>r.ok)",good)
                # Offline static shell remains intact; Firebase storage is not altered by worker.
                context.set_offline(True);page.reload();assert page.title().endswith('v'+good);context.set_offline(False)
                browser.close()
            print('PASS: Chromium staging, integrity failure, visible session, activation, cached shell, local storage')
        finally: server.shutdown()
if __name__=='__main__':run()
