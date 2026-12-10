#!/usr/bin/env python3
"""Read-only synthetic mobile benchmark of an EXPLICIT built preview directory.

Usage (run only after the candidate build is ready):
  python3 scripts/mobile-performance-test.py /absolute/path/to/candidate/dist
  python3 scripts/mobile-performance-test.py /absolute/path/to/candidate/dist --runs 3
  python3 scripts/mobile-performance-test.py /absolute/path/to/candidate/dist --network slow4g
  python3 scripts/mobile-performance-test.py /absolute/path/to/candidate/dist --screenshots /tmp/mobile-private

Requires Python Playwright and Chromium (bundled, CHROMIUM_PATH, or /usr/bin/chromium).
WebKit is used for the iPhone profile when already installed; nothing is downloaded.
No build, live URL, proxy, production server, owner login, attachment, form submission,
audio playback, or dist mutation. stdout is a JSON report; progress goes to stderr.
Optional screenshots are local files with mode 0600 in a private directory (0700).

Default per-run regression ceilings: 4 MiB cold initial-page transfer, first paint
15 s, FCP 20 s, observed LCP 30 s, app readiness 40 s. These are deliberately broad
synthetic regression gates, NOT measured results, Core Web Vitals targets, or claims
about real phones. Override with --max-* only for a disclosed project budget.
Network presets are explicit custom CDP settings, not a claim to reproduce a carrier
or Lighthouse: throttled4g=150 ms RTT parameter, 1.6 Mbps down / 0.75 Mbps up;
slow4g=400 ms RTT parameter, 0.4 Mbps down / 0.4 Mbps up; both CPU slowdown 4x.
WebKit has no CDP throttle here: report says unthrottled; its rows are not like-for-like
with throttled Chromium. Loopback server serves uncompressed files, no HTTP cache.
App ready = visible home title + primary + brand + footer, decoded brand image,
loaded document fonts, and two animation frames. LCP is last buffered observation
before any interaction, after readiness + observation window; unsupported metrics
are null (never substituted with invented estimates). Initial transfer is the sum
of navigation/resource transferSize, cross-checked with CDP encodedDataLength where
available; measurements exclude later contact/typography checks and screenshots.
"""

import argparse
import hashlib
import json
import math
import mimetypes
import os
import re
import shutil
import sys
import threading
import time
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit

try:
    from playwright.sync_api import sync_playwright
except ImportError:
    sync_playwright = None

NETWORKS = {
    'throttled4g': {'latency_ms': 150, 'download_bps': 1_600_000, 'upload_bps': 750_000, 'cpu_rate': 4},
    'slow4g': {'latency_ms': 400, 'download_bps': 400_000, 'upload_bps': 400_000, 'cpu_rate': 4},
    'none': {'latency_ms': 0, 'download_bps': None, 'upload_bps': None, 'cpu_rate': 1},
}
HOME = ['.gx-site', '#gx-home-title', '.gx-primary:visible', '.gx-brand', '.gx-footer']
CONTACT = ['.gx-site', '.gx-brand', '.gx-footer', '.gx-quote:visible']
AUDIO_EXT = re.compile(r'\.(?:mp3|m4a|aac|wav|ogg|oga|opus|flac|aiff?)(?:$|[?#])', re.I)


def require(condition, message):
    if not condition:
        raise AssertionError(message)


def fingerprint(dist):
    """Detect concurrent build changes and ensure this script did not modify dist."""
    digest = hashlib.sha256()
    for path in sorted(dist.rglob('*')):
        require(not path.is_symlink(), f'Symlink refused in selected build: {path}')
        if path.is_file():
            digest.update(path.relative_to(dist).as_posix().encode())
            digest.update(b'\0')
            digest.update(path.read_bytes())
    return digest.hexdigest()


@contextmanager
def synthetic_server(dist):
    """No application server, inherited credentials, real gallery, or writable API."""
    requests = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_GET(self):
            self.respond(False)

        def do_HEAD(self):
            self.respond(True)

        def respond(self, head):
            path = unquote(urlsplit(self.path).path)
            requests.append({'method': self.command, 'path': path})
            if path == '/api/preview-media':
                body, content_type, status = b'{"slots":{}}', 'application/json', 200
            elif path == '/api/preview-media/events':
                body, content_type, status = b'', 'text/event-stream', 204
            elif path.startswith('/api/'):
                body, content_type, status = b'{"error":"synthetic-read-only"}', 'application/json', 404
            else:
                target = (dist / ('index.html' if path == '/' else path.lstrip('/'))).resolve()
                if not target.is_relative_to(dist) or not target.is_file():
                    body, content_type, status = b'Not found', 'text/plain', 404
                else:
                    body = target.read_bytes()
                    content_type = mimetypes.guess_type(target.name)[0] or 'application/octet-stream'
                    status = 200
            self.send_response(status)
            self.send_header('Content-Type', content_type)
            self.send_header('Content-Length', str(len(body)))
            self.send_header('Cache-Control', 'no-store')
            self.send_header('X-Content-Type-Options', 'nosniff')
            self.end_headers()
            if not head:
                self.wfile.write(body)

        def refuse(self):
            requests.append({'method': self.command, 'path': self.path})
            self.send_error(405, 'Synthetic read-only server')

        do_POST = do_PUT = do_PATCH = do_DELETE = do_OPTIONS = refuse

    server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    server.daemon_threads = True
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f'http://127.0.0.1:{server.server_port}', requests
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


INIT = r"""(lang => {
  localStorage.setItem('aegis.preview.language', lang);
  performance.setResourceTimingBufferSize(3000);
  window.__mobilePerf = {lcp: null, ready: null,
    supported: typeof PerformanceObserver !== 'undefined' ? PerformanceObserver.supportedEntryTypes : []};
  if (window.__mobilePerf.supported.includes('largest-contentful-paint')) {
    new PerformanceObserver(list => {
      for (const entry of list.getEntries()) window.__mobilePerf.lcp = entry.startTime;
    }).observe({type: 'largest-contentful-paint', buffered: true});
  }
  const visible = el => el && el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden';
  let pending = false;
  const check = () => {
    if (pending || window.__mobilePerf.ready !== null) return;
    const title = document.querySelector('#gx-home-title');
    const primary = [...document.querySelectorAll('.gx-primary')].find(visible);
    const brand = document.querySelector('.gx-brand');
    const footer = document.querySelector('.gx-footer');
    const logo = brand?.querySelector('img');
    if (![title, primary, brand, footer].every(visible) || !logo?.complete || !logo.naturalWidth) return;
    pending = true;
    Promise.all([document.fonts.ready, logo.decode()]).then(() => requestAnimationFrame(() =>
      requestAnimationFrame(() => {window.__mobilePerf.ready = performance.now();})
    )).catch(() => {pending = false;});
  };
  const start = () => {
    new MutationObserver(check).observe(document.documentElement, {subtree:true, childList:true, attributes:true});
    setInterval(check, 50); check();
  };
  if (document.documentElement) start(); else addEventListener('DOMContentLoaded', start, {once:true});
})(__LANG__);"""

SNAPSHOT = r"""el => {
  const visible = e => e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden';
  return [el, ...el.querySelectorAll('*')].filter(visible).filter(e => e === el ||
    [...e.childNodes].some(n => n.nodeType === Node.TEXT_NODE && n.textContent.trim()) ||
    e.matches('input,textarea,select')).map(e => {
      const s = getComputedStyle(e);
      return {tag:e.tagName, text:[...e.childNodes].filter(n=>n.nodeType===Node.TEXT_NODE).map(n=>n.textContent).join(' ').trim().slice(0,80),
        shadow:s.textShadow, family:s.fontFamily, weight:s.fontWeight,
        size:s.fontSize, lineHeight:s.lineHeight, spacing:s.letterSpacing};
    });
}"""


def short_shadow(value, selector):
    require(value != 'none', f'Missing computed text shadow: {selector}')
    # Ignore commas in color functions when counting directional layers.
    layers = re.split(r',\s*(?![^()]*\))', value)
    require(1 <= len(layers) <= 4, f'Too many shadow layers ({selector}): {value}')
    for layer in layers:
        lengths = [float(x) for x in re.findall(r'(-?\d*\.?\d+)px\b', layer)]
        require(len(lengths) in (2, 3), f'Cannot parse computed shadow ({selector}): {value}')
        require(all(abs(x) <= 4 for x in lengths[:2]) and (len(lengths) == 2 or 0 <= lengths[2] <= 4),
                f'Long/glowing rather than short shadow ({selector}): {value}')


def no_overflow(page, label):
    metrics = page.evaluate('''() => ({viewport:innerWidth, root:document.documentElement.scrollWidth,
      body:document.body.scrollWidth, offenders:[...document.querySelectorAll('.gx-site *')]
      .filter(e=>{const r=e.getBoundingClientRect();return r.width>0 && r.height>0 &&
        (r.left < -1 || r.right > innerWidth+1);}).slice(0,8)
      .map(e=>({tag:e.tagName,cls:e.getAttribute('class')}))})''')
    require(metrics['root'] <= metrics['viewport'] + 1 and metrics['body'] <= metrics['viewport'] + 1,
            f'Horizontal overflow {label}: {metrics}')
    return metrics


def typography(page, selectors, cdp):
    """Compare computed type, including actual hover/active states; never activate links."""
    results = []
    def styles(samples):
        return [{key:value for key,value in item.items() if key!='text'} for item in samples]
    for selector in selectors:
        locator = page.locator(selector).first
        locator.wait_for(state='visible')
        locator.scroll_into_view_if_needed()
        page.mouse.move(0, 0)
        page.wait_for_timeout(180)
        baseline = locator.evaluate(SNAPSHOT)
        require(baseline, f'No text sample: {selector}')
        for item in baseline:
            short_shadow(item['shadow'], f'{selector}/{item["tag"]}/{item["text"]}')
        states = []
        # Force CSS states in Chromium even if a touch profile cannot hover naturally.
        if cdp:
            handle = locator.element_handle()
            cdp.send('DOM.getDocument', {'depth': 0})
            # Resolve a stable selector through a temporary JS reference, not DOM attributes.
            handle.evaluate('(el) => {window.__mobileTypeTarget = el;}')
            obj = cdp.send('Runtime.evaluate', {'expression': 'window.__mobileTypeTarget', 'returnByValue': False})
            node = cdp.send('DOM.requestNode', {'objectId': obj['result']['objectId']})['nodeId']
            try:
                for state in (['hover'], ['hover', 'active']):
                    cdp.send('CSS.forcePseudoState', {'nodeId': node, 'forcedPseudoClasses': state})
                    page.wait_for_timeout(180)
                    require(styles(locator.evaluate(SNAPSHOT)) == styles(baseline), f'Typography changed on {state}: {selector}')
                    states.append('+'.join(state))
            finally:
                cdp.send('CSS.forcePseudoState', {'nodeId': node, 'forcedPseudoClasses': []})
                cdp.send('Runtime.releaseObject', {'objectId': obj['result']['objectId']})
                page.evaluate('delete window.__mobileTypeTarget')
                handle.dispose()
        else:
            # WebKit has no CSS.forcePseudoState: exercise real pointer hover and held press.
            locator.hover(force=True)
            page.wait_for_timeout(180)
            require(styles(locator.evaluate(SNAPSHOT)) == styles(baseline), f'Typography changed on hover: {selector}')
            page.evaluate("window.__blockTestClick=e=>{e.preventDefault();e.stopImmediatePropagation()};document.addEventListener('click',window.__blockTestClick,true)")
            try:
                page.mouse.down()
                page.wait_for_timeout(180)
                require(styles(locator.evaluate(SNAPSHOT)) == styles(baseline), f'Typography changed on active: {selector}')
            finally:
                page.mouse.up()
                page.evaluate("document.removeEventListener('click',window.__blockTestClick,true);delete window.__blockTestClick")
                page.mouse.move(0, 0)
            states = ['pointer-hover', 'held-pointer-active (not CDP-forced)']
        page.emulate_media(reduced_motion='reduce')
        page.wait_for_timeout(180)
        require(styles(locator.evaluate(SNAPSHOT)) == styles(baseline), f'Typography changed on reduced motion: {selector}')
        page.emulate_media(forced_colors='active')
        page.wait_for_timeout(100)
        forced_supported = page.evaluate("matchMedia('(forced-colors: active)').matches")
        if forced_supported:
            require(all(x['shadow'] == 'none' for x in locator.evaluate(SNAPSHOT)),
                    f'Forced colors failed to remove text shadows: {selector}')
        page.emulate_media(forced_colors='none', reduced_motion='no-preference')
        page.wait_for_timeout(180)
        require(styles(locator.evaluate(SNAPSHOT)) == styles(baseline), f'Typography not restored after media preferences: {selector}')
        results.append({'selector': selector, 'text_samples': len(baseline), 'states': states,
                        'forced_colors': 'shadow disabled' if forced_supported else 'unsupported'})
    return results


def install_throttle(context, page, engine, network):
    if engine != 'chromium':
        return None, {'mode': 'none', 'reason': 'WebKit: CDP network/CPU emulation unavailable', 'cpu_rate': 1}
    cdp = context.new_cdp_session(page)
    cdp.send('Network.enable')
    cdp.send('Network.setCacheDisabled', {'cacheDisabled': True})
    cdp.send('DOM.enable')
    cdp.send('CSS.enable')
    settings = NETWORKS[network]
    try:
        cdp.send('Network.emulateNetworkConditions', {
            'offline': False, 'latency': settings['latency_ms'],
            'downloadThroughput': settings['download_bps'] / 8 if settings['download_bps'] else -1,
            'uploadThroughput': settings['upload_bps'] / 8 if settings['upload_bps'] else -1,
            'connectionType': 'cellular4g' if network != 'none' else 'none',
        })
        cdp.send('Emulation.setCPUThrottlingRate', {'rate': settings['cpu_rate']})
        return cdp, {'mode': network, 'mechanism': 'Chromium CDP', **settings}
    except Exception as error:
        # Explicitly remove partial throttles before reporting an unthrottled run.
        cdp.send('Network.emulateNetworkConditions', {'offline':False, 'latency':0,
                 'downloadThroughput':-1, 'uploadThroughput':-1})
        cdp.send('Emulation.setCPUThrottlingRate', {'rate':1})
        return cdp, {'mode': 'none', 'cpu_rate':1, 'reason': f'CDP throttle unavailable: {error}'}


def test_run(browser, engine, profile, options, lang, network, run, base, args):
    row = {'profile': profile, 'engine': engine, 'language': lang, 'requested_network': network, 'run': run}
    context = browser.new_context(**options, locale='ar-OM' if lang == 'ar' else 'en-GB',
                                  reduced_motion='no-preference', service_workers='block')
    external, mutations, audio, errors, bad_responses = [], [], [], [], []
    origin = urlsplit(base)

    def guard(route):
        req = route.request
        parsed = urlsplit(req.url)
        if req.resource_type == 'media' or AUDIO_EXT.search(req.url):
            audio.append(req.url)
            route.abort()
        elif parsed.scheme in ('data', 'blob', 'about'):
            route.continue_()
        elif (parsed.scheme, parsed.netloc) != (origin.scheme, origin.netloc):
            external.append(req.url)
            route.abort()
        elif req.method not in ('GET', 'HEAD'):
            mutations.append({'method':req.method, 'url':req.url})
            route.abort()
        else:
            route.continue_()

    def block_socket(socket):
        external.append('Blocked WebSocket: ' + socket.url)
        socket.close(code=1008, reason='Synthetic local-only test forbids sockets')

    require(hasattr(context, 'route_web_socket'), 'Playwright with WebSocket routing is required for network isolation')
    context.route_web_socket('**/*', block_socket)
    context.route('**/*', guard)  # Playwright routing also disables HTTP cache.
    context.add_init_script(INIT.replace('__LANG__', json.dumps(lang)))
    page = context.new_page()
    page.set_default_timeout(args.timeout_ms)
    page.on('pageerror', lambda error: errors.append(str(error)))
    def response_received(response):
        if response.status >= 400:
            bad_responses.append({'status': response.status, 'url': response.url})
        if response.headers.get('content-type', '').lower().startswith('audio/'):
            audio.append(response.url)
    page.on('response', response_received)
    cdp = None
    try:
        cdp, row['throttle'] = install_throttle(context, page, engine, network)
        encoded = []
        if cdp:
            cdp.on('Network.loadingFinished', lambda event: encoded.append(event['encodedDataLength']))
        start = time.monotonic()
        page.goto(base + '/#home', wait_until='domcontentloaded', timeout=args.timeout_ms)
        page.wait_for_function('window.__mobilePerf?.ready !== null && window.__mobilePerf?.ready !== undefined', timeout=args.timeout_ms)
        # Finish pending first-view requests, then leave LCP observer a stated fixed window.
        page.wait_for_load_state('networkidle', timeout=args.timeout_ms)
        page.wait_for_timeout(args.observe_ms)
        metrics = page.evaluate('''() => {
          const nav = performance.getEntriesByType('navigation')[0];
          const resources = performance.getEntriesByType('resource');
          const paint = name => performance.getEntriesByName(name)[0]?.startTime ?? null;
          const entries = [nav, ...resources].filter(Boolean);
          return {first_paint_ms:paint('first-paint'), first_contentful_paint_ms:paint('first-contentful-paint'),
            observed_lcp_ms:window.__mobilePerf.lcp, app_ready_ms:window.__mobilePerf.ready,
            captured_at_ms:performance.now(), lcp_supported:window.__mobilePerf.supported.includes('largest-contentful-paint'),
            timing_transfer_bytes:entries.reduce((sum,e)=>sum+e.transferSize,0),
            encoded_body_bytes:entries.reduce((sum,e)=>sum+e.encodedBodySize,0),
            zero_transfer_entries:entries.filter(e=>e.transferSize===0).map(e=>e.name),
            requests:entries.map(e=>({url:e.name, transfer_bytes:e.transferSize, encoded_body_bytes:e.encodedBodySize,
              duration_ms:e.duration, initiator:e.initiatorType ?? 'navigation'}))};
        }''')
        metrics['cdp_encoded_transfer_bytes'] = round(sum(encoded)) if cdp else None
        metrics['wall_capture_ms'] = round((time.monotonic() - start) * 1000)
        # Use CDP's protocol byte sum in Chromium; retain Resource Timing independently.
        metrics['page_transfer_bytes'] = metrics['cdp_encoded_transfer_bytes'] if cdp else metrics['timing_transfer_bytes']
        metrics['transfer_source'] = 'CDP Network.loadingFinished encodedDataLength' if cdp else 'Navigation + Resource Timing transferSize'
        metrics['transfer_complete'] = not metrics['zero_transfer_entries']
        row['metrics'] = metrics
        require(metrics['page_transfer_bytes'] > 0, 'No measurable page transfer; refusing a zero-byte success')
        require(metrics['page_transfer_bytes'] <= args.max_transfer_bytes, f'Transfer budget exceeded: {metrics["page_transfer_bytes"]}')
        for key, budget in [('first_paint_ms', args.max_fp_ms), ('first_contentful_paint_ms', args.max_fcp_ms),
                            ('observed_lcp_ms', args.max_lcp_ms), ('app_ready_ms', args.max_ready_ms)]:
            value = metrics[key]
            if engine == 'chromium' or key == 'app_ready_ms':
                require(value is not None, f'Required metric missing: {key}')
            if value is not None:
                require(value <= budget, f'{key} budget exceeded: {value:.1f} > {budget}')
        require(page.locator('html').get_attribute('lang') == lang, f'Initial language is not {lang}')
        require(page.locator('html').get_attribute('dir') == ('rtl' if lang == 'ar' else 'ltr'), 'Wrong language direction')
        require(page.evaluate("matchMedia('(hover: none)').matches"), 'Profile is not hover:none mobile emulation')
        row['home_overflow'] = no_overflow(page, f'{profile}/{lang}/home')
        logo = page.locator('.gx-brand img').first
        require(logo.evaluate('async e=>{await e.decode();return e.complete&&e.naturalWidth>0}'), 'Brand logo not decoded')
        require(urlsplit(logo.evaluate('e=>e.currentSrc')).netloc == origin.netloc, 'Logo is not local')
        if cdp:
            # Interactions are functional assertions, outside the captured performance window.
            cdp.send('Emulation.setCPUThrottlingRate', {'rate':1})
        # Stop content changes only after measuring paint. Motion preference legitimately
        # changes the slideshow status and button copy, not their computed typography.
        pause = page.locator('.studio-slideshow-controls button[aria-pressed="true"]').first
        if pause.is_visible():
            pause.click()
        row['home_typography'] = typography(page, HOME, cdp)
        if args.screenshots:
            page.evaluate("scrollTo({top:0,behavior:'instant'})")
            image = args.screenshots / f'{profile}-{engine}-{lang}-{network}-{run}-home.png'
            page.screenshot(path=str(image), full_page=False, animations='disabled')
            image.chmod(0o600)
            row['private_screenshot'] = str(image)
        page.evaluate("location.hash = '#contact'")
        quote = page.locator('.gx-quote:visible').first
        quote.wait_for(state='visible')
        href = quote.get_attribute('href') or ''
        destination = urlsplit(href)
        require(destination.scheme == 'https' and destination.hostname in ('wa.me', 'api.whatsapp.com', 'web.whatsapp.com'),
                f'Missing valid WhatsApp quote link: {href}')
        require(bool(quote.inner_text().strip() or quote.get_attribute('aria-label')), 'WhatsApp quote lacks accessible text')
        # Inspect link only; never click or contact WhatsApp.
        row['whatsapp_link_present'] = True
        row['contact_overflow'] = no_overflow(page, f'{profile}/{lang}/contact')
        row['contact_typography'] = typography(page, CONTACT, cdp)
        loaded_audio = page.evaluate('''() => [...document.querySelectorAll('audio,video')]
          .filter(e=>e.currentSrc || e.readyState>0 || e.networkState===2)
          .map(e=>({tag:e.tagName,currentSrc:e.currentSrc,readyState:e.readyState,networkState:e.networkState}))''')
        require(not loaded_audio and not audio, f'Audio/media loaded or requested: {loaded_audio}, {audio}')
        require(not external, f'Attempted remote network (blocked): {external}')
        require(not mutations, f'Attempted network mutation (blocked): {mutations}')
        require(not errors, f'Browser runtime errors: {errors}')
        require(not bad_responses, f'Failed local resource responses: {bad_responses}')
        row['status'] = 'pass'
    except Exception as error:
        row['status'], row['error'] = 'fail', str(error)
    finally:
        row['network_safety'] = {'blocked_external_requests':external, 'blocked_mutations':mutations,
                                 'audio_requests':audio, 'runtime_errors':errors, 'failed_responses':bad_responses}
        context.close()
    return row


def parse_args():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('dist', type=Path, help='Required explicit built preview directory, never a URL')
    parser.add_argument('--network', choices=['both', *NETWORKS], default='both')
    parser.add_argument('--runs', type=int, default=1, help='Fresh cold browser contexts per profile/language/network (default 1)')
    parser.add_argument('--observe-ms', type=int, default=1200, help='LCP observation after readiness and network idle')
    parser.add_argument('--timeout-ms', type=int, default=120000)
    parser.add_argument('--max-transfer-bytes', type=int, default=4 * 1024 * 1024)
    parser.add_argument('--max-fp-ms', type=int, default=15000)
    parser.add_argument('--max-fcp-ms', type=int, default=20000)
    parser.add_argument('--max-lcp-ms', type=int, default=30000)
    parser.add_argument('--max-ready-ms', type=int, default=40000)
    parser.add_argument('--screenshots', type=Path, help='Opt-in private local screenshot directory outside the build')
    args = parser.parse_args()
    if any(value <= 0 for value in (args.runs, args.observe_ms, args.timeout_ms, args.max_transfer_bytes,
                                   args.max_fp_ms, args.max_fcp_ms, args.max_lcp_ms, args.max_ready_ms)):
        parser.error('Counts, windows, and budgets must be positive')
    args.dist = args.dist.expanduser().resolve()
    if not args.dist.is_dir() or not (args.dist / 'index.html').is_file() or not (args.dist / 'assets').is_dir():
        parser.error('Expected existing built preview directory with index.html and assets/')
    index = (args.dist / 'index.html').read_text()
    if not re.search(r'<meta\b[^>]*name=[\"\']robots[\"\'][^>]*noindex', index, re.I):
        parser.error('Selected build must explicitly mark robots noindex; refusing non-preview HTML')
    if not re.search(r'(?:src|href)=[\"\']/assets/[^\"\']+\.(?:js|css)', index):
        parser.error('Selected index must reference built assets, not a source/dev entry')
    if args.screenshots:
        args.screenshots = args.screenshots.expanduser().resolve()
        if args.screenshots.is_relative_to(args.dist) or args.dist.is_relative_to(args.screenshots):
            parser.error('Screenshot directory must not overlap selected dist')
        if args.screenshots.exists() and any(args.screenshots.iterdir()):
            parser.error('Screenshot directory must be new or empty; no existing private files are touched')
    return args


def summarize(rows):
    """Nearest-rank p75 for repeated synthetic runs; a single run is labeled as such."""
    groups = {}
    for row in rows:
        if 'metrics' not in row:
            continue
        key = (row['profile'], row['engine'], row['language'], row['throttle']['mode'])
        groups.setdefault(key, []).append(row)
    result = []
    for key, members in groups.items():
        entry = dict(zip(('profile', 'engine', 'language', 'actual_network'), key))
        entry['samples'] = len(members)
        entry['method'] = 'single synthetic observation' if len(members) == 1 else 'nearest-rank p75 synthetic observations'
        for metric in ('page_transfer_bytes', 'first_paint_ms', 'first_contentful_paint_ms', 'observed_lcp_ms', 'app_ready_ms'):
            values = sorted(r['metrics'][metric] for r in members if r['metrics'][metric] is not None)
            entry[metric] = values[math.ceil(.75 * len(values)) - 1] if values else None
        result.append(entry)
    return result


def main():
    args = parse_args()
    if sync_playwright is None:
        print('Install Python Playwright before running this test; no dependencies are auto-installed.', file=sys.stderr)
        return 2
    before = fingerprint(args.dist)
    if args.screenshots:
        args.screenshots.mkdir(mode=0o700, parents=True, exist_ok=True)
        args.screenshots.chmod(0o700)
    report = {
        'candidate_dist': str(args.dist), 'candidate_sha256': before,
        'scope': 'Synthetic loopback only; empty preview-media fixture; uncompressed/no-store assets; fresh contexts; no production actions',
        'budgets': {'transfer_bytes':args.max_transfer_bytes, 'first_paint_ms':args.max_fp_ms,
                    'first_contentful_paint_ms':args.max_fcp_ms, 'observed_lcp_ms':args.max_lcp_ms, 'app_ready_ms':args.max_ready_ms},
        'methodology': {'observation_ms':args.observe_ms, 'runs_per_case':args.runs,
            'readiness':'visible home title, primary, brand, footer + decoded logo + document.fonts.ready + two RAFs',
            'lcp':'last buffered LCP before interaction; unsupported=null; no field-performance claim',
            'network_presets':NETWORKS, 'initial_transfer':'before typography/contact navigation; CDP byte sum where available; Resource Timing also reported',
            'comparison':'WebKit rows have no throttle; do not compare their timings as equivalent to CDP-throttled Chromium',
            'typography_limits':'1–4 directional shadow layers, <=4px absolute x/y offset and <=4px blur; computed type invariant across hover/active/reduced motion; forced colors removes shadows'},
        'rows': [],
    }
    networks = ['throttled4g', 'slow4g'] if args.network == 'both' else [args.network]
    try:
        with synthetic_server(args.dist) as (base, server_requests), sync_playwright() as p:
            report['synthetic_origin'] = base
            executable = os.environ.get('CHROMIUM_PATH') or shutil.which('chromium')
            chromium = p.chromium.launch(**({'executable_path':executable} if executable else {}),
                                         args=['--no-sandbox', '--disable-background-networking', '--disable-component-update',
                                               '--disable-domain-reliability', '--disable-sync', '--no-first-run'])
            webkit = None
            try:
                # Launch only installed binaries. Catch dependency/binary absence without installing anything.
                webkit = p.webkit.launch()
                report['iphone_coverage'] = 'WebKit iPhone emulation; not a physical iPhone; no CDP throttling'
            except Exception as error:
                report['iphone_coverage'] = 'CHROMIUM ONLY: iPhone viewport/UA/touch emulation, not Safari/WebKit'
                report['webkit_unavailable'] = str(error).splitlines()[0]
            report['browser_versions'] = {'chromium':chromium.version, 'webkit':webkit.version if webkit else None}
            mobile320 = dict(p.devices['Pixel 5'])
            mobile320['viewport'] = {'width':320, 'height':740}
            mobile320.pop('default_browser_type', None)
            pixel = dict(p.devices['Pixel 5']); pixel.pop('default_browser_type', None)
            iphone = dict(p.devices['iPhone 13']); iphone.pop('default_browser_type', None)
            cases = [(chromium, 'chromium', 'mobile320', mobile320),
                     (chromium, 'chromium', 'pixel5', pixel),
                     (webkit or chromium, 'webkit' if webkit else 'chromium', 'iphone13', iphone)]
            report['profiles'] = [{'profile':name, 'engine':engine, **options} for _, engine, name, options in cases]
            print(report['iphone_coverage'], file=sys.stderr, flush=True)
            try:
                for browser, engine, profile, options in cases:
                    # WebKit cannot emulate either CDP network: one explicitly unthrottled row rather than duplicate fake presets.
                    actual_networks = ['none'] if engine == 'webkit' else networks
                    for network in actual_networks:
                        for lang in ('ar', 'en'):
                            for run in range(1, args.runs + 1):
                                print(f'Test {profile}/{engine}/{lang}/{network} run {run}', file=sys.stderr, flush=True)
                                row = test_run(browser, engine, profile, options, lang, network, run, base, args)
                                report['rows'].append(row)
                                print(f'{row["status"].upper()} {row.get("error", "")}', file=sys.stderr, flush=True)
            finally:
                if webkit:
                    webkit.close()
                chromium.close()
            report['server_request_count'] = len(server_requests)
            report['server_mutations'] = [r for r in server_requests if r['method'] not in ('GET', 'HEAD')]
            require(not report['server_mutations'], 'Synthetic server observed a mutation')
    except Exception as error:
        report['fatal_error'] = str(error)
    try:
        report['candidate_unchanged'] = fingerprint(args.dist) == before
        require(report['candidate_unchanged'], 'Candidate dist changed during test; rerun after build stops')
    except Exception as error:
        report['fatal_error'] = str(error)
    report['comparison'] = summarize(report['rows'])
    report['status'] = 'pass' if report['rows'] and not report.get('fatal_error') and all(r['status'] == 'pass' for r in report['rows']) else 'fail'
    print(json.dumps(report, indent=2, ensure_ascii=False))
    return 0 if report['status'] == 'pass' else 1


if __name__ == '__main__':
    raise SystemExit(main())
