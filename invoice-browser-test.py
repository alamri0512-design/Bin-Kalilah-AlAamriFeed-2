#!/usr/bin/env python3
"""Private invoice candidate regression checks. Never targets a running server.

Run ONLY after the candidate has been confirmed:
  python3 staging/invoice-browser-test.py /absolute/path/to/candidate/dist
  INVOICE_DIST=/absolute/path/to/candidate/dist python3 staging/invoice-browser-test.py

Requires Python Playwright, desktop Chromium, pdfinfo and pdftotext. Creates a
loopback-only server, random synthetic owner credential, temporary gallery and
PDFs. All artifacts are deleted, not exported. Does not build or modify the
candidate, contact production, read a real gallery, or submit invoice data.
"""
import argparse
import os
import re
import secrets
import shutil
import subprocess
import tempfile
import time
import unicodedata
import urllib.request
from contextlib import contextmanager
from decimal import Decimal
from pathlib import Path
from urllib.parse import unquote, urlsplit

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parent
AR_DRAFT = 'مسودة غير صادرة'
EN_DRAFT = 'UNISSUED DRAFT'
CUSTOMER = 'SYN-CUSTOMER-7319'
ADDRESS = 'Synthetic delivery only, Abu Dhabi, test address 7319'
NAME_AR = 'منتج تجريبي فقط'
NAME_EN = 'Synthetic invoice item only'
VOUCHER_RECIPIENT = 'SYN-VOUCHER-PAYEE-7319'
VOUCHER_REASON = 'Synthetic proposed payment only 7319'
VOUCHER_REFERENCE = 'SYN-VOUCHER-REF-7319'


def check(condition, message):
    if not condition:
        raise AssertionError(message)


def normalized(text):
    """Normalize Arabic digits/bidi presentation for print-text assertions."""
    text = unicodedata.normalize('NFKC', text)
    text = ''.join(str(unicodedata.digit(c)) if c.isdigit() else c for c in text)
    return re.sub(r'[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]', '', text).replace('٫', '.').replace('٬', ',')


def has_number(text, value):
    values = re.findall(r'(?<![\w.])-?\d[\d,]*(?:\.\d+)?(?![\w.])', normalized(text))
    return any(Decimal(number.replace(',', '')) == Decimal(str(value)) for number in values)


@contextmanager
def local_server(dist, directory, key):
    # A minimal environment prevents inherited live paths, auth and switches.
    env = {k: os.environ[k] for k in ('PATH', 'LANG', 'LC_ALL') if k in os.environ}
    env.update(HOME=str(directory), TMPDIR=str(directory),
               STAGING_OWNER_ACCESS=key,
               STAGING_BACKGROUNDS_DIR=str(directory / 'synthetic-gallery'),
               BK_TEST_DIST=str(dist))
    command = ['node', '--input-type=module', '-e',
               'import {makeServer} from "./server.mjs";'
               'const s=makeServer({distDir:process.env.BK_TEST_DIST});'
               's.listen(0,"127.0.0.1",()=>console.log("INVOICE_TEST_PORT="+s.address().port));']
    # Node reserves its own ephemeral port: no probe/bind race with other tests.
    with (directory / 'server.log').open('w+') as log:
        process = subprocess.Popen(command, cwd=ROOT, env=env, stdout=log, stderr=log)
        try:
            port = None
            for _ in range(150):
                log.seek(0)
                output = log.read()
                if process.poll() is not None:
                    raise RuntimeError('Synthetic server exited: ' + output)
                match = re.search(r'INVOICE_TEST_PORT=(\d+)', output)
                if match:
                    port = int(match.group(1))
                    break
                time.sleep(.1)
            check(port is not None, 'Synthetic server did not listen')
            url = f'http://127.0.0.1:{port}'
            with urllib.request.urlopen(url, timeout=5) as response:
                check(response.read() == (dist / 'index.html').read_bytes(),
                      'Throwaway server is not serving the chosen candidate')
            yield url
        finally:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=5)


class Traffic:
    def __init__(self):
        self.external = []
        self.writes = []
        self.leaks = []
        self.errors = []
        self.downloads = []
        self.editing = False


@contextmanager
def session(browser, url, width):
    traffic = Traffic()
    context = browser.new_context(viewport={'width': width, 'height': 980},
                                  reduced_motion='reduce', service_workers='block',
                                  accept_downloads=False)
    origin = urlsplit(url)

    def guard(route):
        request = route.request
        parsed = urlsplit(request.url)
        if parsed.scheme in ('data', 'blob', 'about'):
            route.continue_()
            return
        if (parsed.scheme, parsed.netloc) != (origin.scheme, origin.netloc):
            traffic.external.append(request.url)
            route.abort()
            return
        # The sole permitted browser writes are synthetic sign-in and sign-out.
        allowed_auth = parsed.path == '/api/owner/session' and request.method in ('POST', 'DELETE')
        if request.method not in ('GET', 'HEAD', 'OPTIONS'):
            if not allowed_auth or traffic.editing:
                traffic.writes.append((request.method, parsed.path))
                route.abort()
                return
        # Draft strings must never leave the browser, including in a GET query.
        payload = unquote(request.url) + (request.post_data or '')
        if any(s in payload for s in (CUSTOMER, ADDRESS, NAME_EN, NAME_AR, VOUCHER_RECIPIENT, VOUCHER_REASON, VOUCHER_REFERENCE)):
            traffic.leaks.append((request.method, parsed.path))
            route.abort()
            return
        route.continue_()

    context.route('**/*', guard)

    def track(page):
        page.on('pageerror', lambda error: traffic.errors.append(str(error)))
        page.on('download', lambda download: traffic.downloads.append(download.suggested_filename))
        # Never open the OS print dialog. Still exercise the real print handler.
        page.add_init_script('window.__invoiceNativePrint=window.print.bind(window); window.__invoicePrintCalls=0; window.print=()=>{window.__invoicePrintCalls++};')
        if hasattr(page, 'route_web_socket'):
            page.route_web_socket('**/*', lambda ws: (traffic.external.append('WebSocket: ' + ws.url), ws.close()))

    context.on('page', track)
    try:
        yield context, traffic
        check(not traffic.external, f'External network attempted: {traffic.external}')
        check(not traffic.writes, f'Invoice editing/printing attempted writes: {traffic.writes}')
        check(not traffic.leaks, f'Invoice content sent over network: {traffic.leaks}')
        check(not traffic.errors, f'Browser runtime errors: {traffic.errors}')
        check(not traffic.downloads, f'Unexpected file export: {traffic.downloads}')
    finally:
        context.close()


def language(page, code):
    picker = page.locator(f'button[data-lang="{code}"]:visible').first
    expect(picker).to_be_visible()
    picker.click()
    expect(page.locator('html')).to_have_attribute('lang', code)
    expect(page.locator('html')).to_have_attribute('dir', 'rtl' if code == 'ar' else 'ltr')


def open_owner(page, url, lang='en'):
    page.goto(url + '/?owner=invoice', wait_until='networkidle')
    owner = page.get_by_role('dialog').first
    expect(owner).to_be_visible()
    # Change public language even when a modal is open, using its normal handler.
    # Close/reopen only if a native modal makes the language picker inert.
    if page.locator('html').get_attribute('lang') != lang:
        close = owner.get_by_role('button', name=re.compile('Close Owner|إغلاق'))
        expect(close).to_be_visible()
        close.click()
        language(page, lang)
        page.get_by_role('button', name=re.compile('^Owner Portal$|^بوابة المالك$')).click()
    expect(owner.locator('input[type="password"]')).to_be_visible()
    expect(owner.locator('.owner-tabs button')).to_have_count(0)
    expect(page.locator('[data-invoice-workspace]')).to_have_count(0)
    return owner


def signin(page, key):
    owner = page.get_by_role('dialog').first
    owner.locator('input[type="password"]').fill(key)
    owner.get_by_role('button', name=re.compile('Verify and sign in|تحقق.*دخول|التحقق.*دخول')).click()
    expect(owner.locator('.owner-tabs button')).to_have_count(14)
    select_invoice(page)
    expect(page.locator('[data-invoice-workspace]')).to_be_visible()
    return page.locator('[data-invoice-workspace]')


def select_invoice(page):
    """Direct entry/refresh already selects tab 5; other entry paths may not."""
    tab = page.locator('.owner-tabs button').nth(4)
    expect(tab).to_be_visible()
    if tab.get_attribute('aria-pressed') != 'true':
        tab.click()
    expect(tab).to_have_attribute('aria-pressed', 'true')
    expect(page.locator('[data-invoice-workspace]')).to_be_visible()


def button(workspace, action):
    selector = workspace.locator(f'[data-invoice-{action}]')
    if selector.count():
        return selector.first
    labels = {'add': r'Add (?:item|line)|إضافة', 'remove': r'Remove|حذف',
              'clear': r'Reset|Clear|مسح|إعادة', 'print': r'Print|طباعة'}
    return workspace.get_by_role('button', name=re.compile(labels[action], re.I)).first


def field(scope, name):
    return scope.locator(f'[name="{name}"]')


def choose(control, value=None, pattern=None):
    expect(control).to_be_visible()
    if control.evaluate('e=>e.tagName') != 'SELECT':
        control.fill(value or '')
        return value
    options = control.locator('option').evaluate_all('els=>els.map(e=>({value:e.value,text:e.textContent,disabled:e.disabled}))')
    match = next((o for o in options if not o['disabled'] and o['value'] == value), None) if value is not None else None
    if match is None and pattern:
        match = next((o for o in options if not o['disabled'] and re.search(pattern, o['value'] + ' ' + o['text'], re.I)), None)
    check(match is not None, f'No supported option for {value or pattern}: {options}')
    control.select_option(match['value'])
    return match['value']


def fill_draft(workspace, currency='AED'):
    field(workspace, 'customer').fill(CUSTOMER)
    field(workspace, 'deliveryAddress').fill(ADDRESS)
    field(workspace, 'date').fill('2026-12-08')
    choose(field(workspace, 'emirate'), 'AD', r'Abu Dhabi|أبوظبي|أبو ظبي')
    choose(field(workspace, 'currency'), currency)
    lines = workspace.locator('[data-invoice-line]')
    if not lines.count():
        button(workspace, 'add').click()
    line = lines.first
    for name, value in {'code': 'SYN-7319', 'nameAr': NAME_AR, 'nameEn': NAME_EN,
                        'qty': '3', 'unitPrice': '12.5', 'packKg': '25'}.items():
        field(line, name).fill(value)
    return line


def no_overflow(page, label):
    metrics = page.evaluate('''() => ({width:innerWidth,root:document.documentElement.scrollWidth,
      body:document.body.scrollWidth, panels:[...document.querySelectorAll('[data-invoice-workspace],.owner-dialog')]
      .map(e=>({width:e.clientWidth,scroll:e.scrollWidth,left:e.getBoundingClientRect().left,
      right:e.getBoundingClientRect().right}))})''')
    check(metrics['root'] <= metrics['width'] + 1 and metrics['body'] <= metrics['width'] + 1,
          f'Page overflow {label}: {metrics}')
    for panel in metrics['panels']:
        check(panel['left'] >= -1 and panel['right'] <= metrics['width'] + 1,
              f'Invoice/dialog extends beyond viewport {label}: {metrics}')
        check(panel['scroll'] <= panel['width'] + 1, f'Invoice/dialog horizontal overflow {label}: {metrics}')


def no_storage_leak(page):
    stored = page.evaluate('()=>JSON.stringify({local:{...localStorage},session:{...sessionStorage}})')
    check(not any(value in stored for value in (CUSTOMER, ADDRESS, NAME_EN, NAME_AR, 'SYN-7319', VOUCHER_RECIPIENT, VOUCHER_REASON, VOUCHER_REFERENCE, '12.501', '12.50')),
          'Invoice draft persisted in local/session storage')
    databases = page.evaluate('async()=>indexedDB.databases ? (await indexedDB.databases()).map(d=>d.name) : []')
    check(not databases, f'Unexpected browser database; invoice must be ephemeral: {databases}')


def assert_reset(page):
    workspace = page.locator('[data-invoice-workspace]')
    expect(workspace).to_be_visible()
    expect(field(workspace, 'customer')).to_have_value('')
    expect(field(workspace, 'deliveryAddress')).to_have_value('')
    expect(field(workspace, 'date')).to_have_value('')
    expect(field(workspace, 'taxMode')).to_have_value('pending')
    expect(field(workspace, 'currency')).to_have_value('OMR')
    expect(workspace.locator('img')).to_have_count(0)
    expect(page.locator('#invoice-print-root')).to_have_count(0)
    check(workspace.locator('[data-invoice-line]').count() <= 1, 'Reset retained added rows')
    values = workspace.locator('input,textarea').evaluate_all('els=>els.map(e=>e.value).join("\\n")')
    check(not any(s in values for s in (CUSTOMER, ADDRESS, NAME_EN, NAME_AR, 'SYN-7319')),
          'Reset retained synthetic invoice fields')
    check(not any(CUSTOMER in text for text in page.locator('#invoice-print-root').all_text_contents()),
          'Reset retained print customer')
    no_storage_leak(page)


def watermark(page):
    root = page.locator('#invoice-print-root')
    expect(root).to_have_count(1)
    text = normalized(root.text_content() or '')
    check(AR_DRAFT in text and EN_DRAFT in text, 'Print markup missing mandatory bilingual unissued-draft watermark')
    logo = root.locator('.ip-company-logo')
    expect(logo).to_have_attribute('src', '/media/brand/company-seal.webp')
    page.wait_for_function('()=>{const i=document.querySelector("#invoice-print-root .ip-company-logo");return i&&i.complete&&i.naturalWidth>0}')
    return root


def assert_amount(page, expected, label):
    text = ' '.join(watermark(page).locator('.ip-figure').all_text_contents())
    check(has_number(text, expected), f'{label}: expected {expected} in printable invoice, got {normalized(text)[:1800]}')


def inspect_assets(context, url, dist, authenticated=False):
    private = []
    public = []
    for asset in sorted((dist / 'assets').glob('*.js')):
        if re.search(r'(?:owner-workspace|invoice)', asset.name, re.I):
            private.append(asset)
        else:
            public.append(asset)
    check(any('owner-workspace' in p.name for p in private), 'Missing protected owner-workspace chunk')
    for asset in private:
        for method in ('get', 'head'):
            response = getattr(context.request, method)(url + '/assets/' + asset.name)
            check(response.status == (200 if authenticated else 401),
                  f'Private asset {method.upper()} {asset.name}: {response.status}')
    if not authenticated:
        for asset in public:
            response = context.request.get(url + '/assets/' + asset.name)
            if response.status == 401:
                continue  # A hashed generic private chunk can also be protected.
            check(response.status == 200, f'Public JS unavailable: {asset.name}')
            code = response.text()
            check('data-invoice-workspace' not in code and 'invoice-print-root' not in code,
                  f'Invoice form included in public JS: {asset.name}')
            check('data-payment-voucher' not in code and 'PAYMENT VOUCHER' not in code,
                  f'Voucher form included in public JS: {asset.name}')
            check(not all(name in code for name in ('taxMode', 'taxAmount', 'packKg', 'nameAr', 'nameEn')),
                  f'Invoice field implementation included in public JS: {asset.name}')
    return private


def calculation_checks(page, workspace):
    fill_draft(workspace)
    expect(field(workspace, 'taxMode')).to_have_value('pending')
    expect(button(workspace, 'print')).to_be_enabled()
    expect(workspace.locator('.inv-totals dl > div').nth(3)).to_contain_text(re.compile('Pending review|قيد المراجعة'))
    expect(workspace.locator('.inv-total-net dd')).to_have_text('—')
    field(workspace, 'date').fill('')
    expect(button(workspace, 'print')).to_be_disabled()
    expect(page.locator('#invoice-print-root')).to_have_count(0)
    field(workspace, 'date').fill('2026-12-08')
    choose(field(workspace, 'taxMode'), 'not-applicable')
    assert_amount(page, '37.50', '3 × 12.5 line/subtotal, no tax')
    assert_amount(page, '75', '3 × 25 kg weight')
    # Currency controls precision only: switching must not silently convert prices.
    choose(field(workspace, 'currency'), 'OMR')
    expect(field(workspace.locator('[data-invoice-line]').first, 'unitPrice')).to_have_value('12.5')
    assert_amount(page, '37.500', 'OMR without invented FX')
    check(re.search(r'(?<!\d)37\.500(?!\d)', normalized(watermark(page).text_content() or '')),
          'OMR amounts must render with three decimal places')
    choose(field(workspace, 'currency'), 'AED')
    choose(field(workspace, 'taxMode'), 'amount')
    expect(field(workspace, 'taxAmount')).to_be_enabled()
    field(workspace, 'taxAmount').fill('2.25')
    assert_amount(page, Decimal('37.5') + Decimal('2.25'), 'Explicit entered tax added once')
    check('5%' not in normalized(watermark(page).text_content() or ''), 'Invoice invented an automatic 5% VAT rate')
    field(workspace, 'taxAmount').fill('2.251')
    expect(field(workspace, 'taxAmount')).to_have_attribute('aria-invalid', 'true')
    expect(button(workspace, 'print')).to_be_disabled()
    field(workspace, 'taxAmount').fill('2.25')
    check(not re.search(r'NaN|Infinity|undefined', watermark(page).text_content() or ''), 'Invalid numeric print output')
    # Restore a representative valid invoice before print and reset checks.
    fill_draft(workspace)
    choose(field(workspace, 'taxMode'), 'not-applicable')
    expect(field(workspace, 'taxAmount')).to_have_count(0)
    button(workspace, 'add').click()
    expect(workspace.locator('[data-invoice-line]')).to_have_count(2)
    second = workspace.locator('[data-invoice-line]').nth(1)
    for name, value in {'code': 'SYN-SECOND', 'nameAr': NAME_AR, 'nameEn': 'Synthetic second item',
                        'qty': '2', 'unitPrice': '5', 'packKg': '10'}.items():
        field(second, name).fill(value)
    assert_amount(page, '47.50', 'Two-row subtotal')
    button(second, 'remove').click()
    expect(workspace.locator('[data-invoice-line]')).to_have_count(1)
    assert_amount(page, '37.50', 'Removed row excluded from totals')
    # Whole zero bags is supported by the calculator; fractions and overprecision are not.
    for name, invalid in (('qty', '2.5'), ('qty', '-1'), ('unitPrice', '10.125'),
                          ('unitPrice', '-1'), ('packKg', '-1')):
        line = workspace.locator('[data-invoice-line]').first
        original = field(line, name).input_value()
        field(line, name).fill(invalid)
        expect(field(line, name)).to_have_attribute('aria-invalid', 'true')
        expect(button(workspace, 'print')).to_be_disabled()
        expect(page.locator('#invoice-print-root')).to_have_count(0)
        before = page.evaluate('window.__invoicePrintCalls')
        control = button(workspace, 'print')
        if control.is_enabled():
            control.click()
        page.wait_for_timeout(100)
        check(page.evaluate('window.__invoicePrintCalls') == before,
              f'Invalid {name}={invalid} was allowed to print')
        field(line, name).fill(original)
    no_storage_leak(page)


def pdf_text(path, page=None):
    command = ['pdftotext', '-layout']
    if page:
        command += ['-f', str(page), '-l', str(page)]
    result = subprocess.run(command + [str(path), '-'], check=True, capture_output=True, text=True, timeout=30)
    return normalized(result.stdout)


def export_pdf(page, path, typical):
    page.emulate_media(media='print')
    try:
        root = watermark(page)
        expect(root).to_be_visible()
        expect(root).to_have_css('text-shadow', 'none')
        check(root.evaluate('e => [...e.querySelectorAll("*")].every(n => getComputedStyle(n).textShadow === "none")'),
              'A4 draft must not inherit the on-screen type relief')
        # No page format override: test the candidate's own @page A4 rules.
        page.pdf(path=str(path), print_background=True, prefer_css_page_size=True,
                 display_header_footer=False)
    finally:
        page.emulate_media(media='screen')
    info = subprocess.run(['pdfinfo', str(path)], check=True, capture_output=True, text=True, timeout=30).stdout
    count = re.search(r'^Pages:\s+(\d+)', info, re.M)
    check(count is not None, 'pdfinfo omitted page count')
    pages = int(count.group(1))
    if typical:
        check(pages == 1, f'Typical invoice should fit one A4 page, got {pages}')
    else:
        check(pages > 1, 'Many-row invoice did not produce multiple pages')
    for number in range(1, pages + 1):
        details = subprocess.run(['pdfinfo', '-f', str(number), '-l', str(number), str(path)],
                                 check=True, capture_output=True, text=True, timeout=30).stdout
        size = re.search(r'(?:Page\s+\d+ size|Page size):\s+([\d.]+)\s+x\s+([\d.]+)\s+pts', details)
        check(size is not None, f'Missing PDF page dimensions: {details}')
        width, height = map(float, size.groups())
        check(abs(width - 595.28) < 2 and abs(height - 841.89) < 2,
              f'Invoice page {number} is not portrait A4: {width} x {height}')
        text = pdf_text(path, number)
        check(EN_DRAFT in text, f'PDF page {number} lacks UNISSUED DRAFT watermark')
        # Poppler can extract RTL text in visual order; normalize both variants.
        compact = re.sub(r'\s+', '', text)
        arabic = re.sub(r'\s+', '', AR_DRAFT)
        # Plex Arabic's shaped glyph map can extract the yeh/reh pair as غري.
        arabic_variants = (arabic, arabic[::-1], arabic.replace('غير', 'غري'))
        check(any(variant in compact for variant in arabic_variants),
              f'PDF page {number} lacks readable Arabic draft watermark')
        check(not re.search(r'Owner Portal|Verify and sign in|Security, audit|بوابة المالك', text),
              f'Owner controls leaked into printed page {number}')
        if not typical:
            check(re.search(r'Quantity|Qty|الكمية', text, re.I) and re.search(r'Price|السعر', text, re.I),
                  f'Multipage invoice page {number} missing repeated column headers')
    text = pdf_text(path)
    compact = re.sub(r'\s+', '', text)
    check(CUSTOMER in compact and 'SYN-7319' in compact, 'PDF omitted synthetic customer/line')
    check(has_number(text, '37.5') if typical else 'SYN-LAST-7319' in text,
          'PDF omitted typical total or last multipage line')
    return pages


def print_checks(page, workspace, directory):
    # This raster is generated in memory; never read any attached or user image.
    photo_checks(page, workspace)
    before = page.evaluate('window.__invoicePrintCalls')
    button(workspace, 'print').click()
    page.wait_for_function('(before)=>window.__invoicePrintCalls>before', arg=before)
    watermark(page)
    no_storage_leak(page)
    expect(button(workspace, 'print')).to_be_enabled()
    # Chromium is headless: call native print without opening an OS dialog.
    # Some versions return without beforeprint/afterprint; page.pdf tests output below.
    page.evaluate('''() => {
      window.__invoicePrintEvents=[];
      window.__invoiceNativePrintReturns=0;
      for (const event of ['beforeprint','afterprint'])
        window.addEventListener(event,()=>window.__invoicePrintEvents.push(event));
      window.print=()=>{window.__invoicePrintCalls++;window.__invoiceNativePrint();window.__invoiceNativePrintReturns++};
    }''')
    button(workspace, 'print').click()
    page.wait_for_function('() => window.__invoiceNativePrintReturns === 1')
    expect(button(workspace, 'print')).to_be_enabled()
    print('PASS stub and headless native window.print returned; PDF output checked separately', flush=True)
    page.evaluate('window.print=()=>{window.__invoicePrintCalls++}')
    export_pdf(page, directory / 'synthetic-typical.pdf', typical=True)
    # Enough real rows to exercise pagination; never manufacture DOM-only rows.
    for index in range(1, 30):
        button(workspace, 'add').click()
        row = workspace.locator('[data-invoice-line]').last
        for name, value in {'code': 'SYN-LAST-7319' if index == 29 else f'SYN-ROW-{index:03}',
                            'nameAr': NAME_AR, 'nameEn': f'Synthetic row {index:03}',
                            'qty': '1', 'unitPrice': '1', 'packKg': '1'}.items():
            field(row, name).fill(value)
    expect(workspace.locator('[data-invoice-line]')).to_have_count(30)
    expect(button(workspace, 'add')).to_be_disabled()
    before = page.evaluate('window.__invoicePrintCalls')
    button(workspace, 'print').click()
    page.wait_for_function('(before)=>window.__invoicePrintCalls>before', arg=before)
    pages = export_pdf(page, directory / 'synthetic-multipage.pdf', typical=False)
    print(f'PASS temporary Chromium PDFs: one-page A4 and {pages}-page repeated-header draft; no user export', flush=True)


def photo_checks(page, workspace):
    image = page.evaluate('''() => {
      const canvas=document.createElement('canvas');canvas.width=8;canvas.height=8;
      const ctx=canvas.getContext('2d');ctx.fillStyle='#175a40';ctx.fillRect(0,0,8,8);
      return Array.from(Uint8Array.from(atob(canvas.toDataURL('image/png').split(',')[1]),c=>c.charCodeAt(0)));
    }''')
    row = workspace.locator('[data-invoice-line]').first
    upload = row.locator('input[type="file"]')
    payload = {'name': 'synthetic-only.png', 'mimeType': 'image/png', 'buffer': bytes(image)}
    upload.set_input_files(payload)
    expect(row.locator('.inv-line-picture img')).to_be_visible()
    expect(page.locator('#invoice-print-root .ip-product-photo')).to_have_count(1)
    check(page.locator('#invoice-print-root .ip-product-photo').get_attribute('src').startswith('data:image/jpeg;base64,'),
          'Synthetic photo is not browser-local normalized JPEG data')
    row.get_by_role('button', name=re.compile('^Remove photo$|^إزالة الصورة$')).click()
    expect(row.locator('.inv-line-picture img')).to_have_count(0)
    expect(page.locator('#invoice-print-root .ip-product-photo')).to_have_count(0)
    upload.set_input_files(payload)
    expect(row.locator('.inv-line-picture img')).to_be_visible()
    no_storage_leak(page)


def reset_checks(page, context, traffic, url, key, dist):
    workspace = page.locator('[data-invoice-workspace]')
    button(workspace, 'clear').click()
    confirmation = workspace.locator('.inv-clear-dialog')
    expect(confirmation).to_be_visible()
    confirmation.get_by_role('button', name=re.compile('^Cancel$|^إلغاء$')).click()
    expect(confirmation).not_to_be_visible()
    expect(field(workspace, 'customer')).to_have_value(CUSTOMER)
    button(workspace, 'clear').click()
    confirmation.locator('[data-invoice-confirm-clear]').click()
    expect(confirmation).not_to_be_visible()
    assert_reset(page)
    fill_draft(workspace)
    page.locator('.owner-tabs button').nth(0).click()
    expect(page.locator('[data-invoice-workspace]')).to_have_count(0)
    check(not any(CUSTOMER in text for text in page.locator('#invoice-print-root').all_text_contents()),
          'Tab exit retained print draft')
    page.locator('.owner-tabs button').nth(4).click()
    assert_reset(page)
    fill_draft(page.locator('[data-invoice-workspace]'))
    page.reload(wait_until='networkidle')
    owner = page.get_by_role('dialog').first
    expect(owner).to_be_visible()
    if owner.locator('input[type="password"]:visible').count():
        traffic.editing = False
        signin(page, key)
        traffic.editing = True
    else:
        expect(owner.locator('.owner-tabs button')).to_have_count(14)
        select_invoice(page)
    assert_reset(page)
    fill_draft(page.locator('[data-invoice-workspace]'))
    no_storage_leak(page)
    immediate = []

    def signout_gate(route):
        if route.request.method != 'DELETE':
            route.fallback()
            return
        # Hold the response until checking that signout cleared the DOM, not
        # merely the server cookie after a fast response.
        expect(page.locator('[data-invoice-workspace]')).to_have_count(0)
        roots = page.locator('#invoice-print-root').all_text_contents()
        check(not any(CUSTOMER in text for text in roots), 'Signout left printable customer in DOM')
        immediate.append(True)
        route.fallback()

    context.route('**/api/owner/session', signout_gate)
    traffic.editing = False  # Only the expected synthetic DELETE is permitted.
    owner.get_by_role('button', name=re.compile('^Sign out$|^تسجيل الخروج$')).click()
    expect(owner.locator('input[type="password"]')).to_be_visible()
    check(immediate, 'Signout did not use the local session endpoint')
    context.unroute('**/api/owner/session', signout_gate)
    check(context.request.get(url + '/api/owner/session').status == 401, 'Signout did not revoke session')
    inspect_assets(context, url, dist)
    expect(page.locator('[data-invoice-workspace]')).to_have_count(0)
    no_storage_leak(page)
    signin(page, key)
    traffic.editing = True
    assert_reset(page)
    # Sign out normally, then verify that ordinary public AR/EN navigation works.
    traffic.editing = False
    page.get_by_role('dialog').first.get_by_role('button', name=re.compile('^Sign out$|^تسجيل الخروج$')).click()
    expect(page.get_by_role('dialog').first.locator('input[type="password"]')).to_be_visible()
    page.get_by_role('dialog').first.get_by_role('button', name=re.compile('Close Owner|إغلاق')).click()
    for code in ('ar', 'en'):
        language(page, code)
        no_overflow(page, f'after-signout/{code}')
        expect(page.locator('[data-invoice-workspace]')).to_have_count(0)
        roots = page.locator('#invoice-print-root').all_text_contents()
        check(not any(CUSTOMER in text for text in roots), 'Public UI retained invoice customer')


def screen_type(page, workspace):
    for locator, depth, face in (
        (page.locator('#owner-title'), 'title', 'Noto Kufi Arabic'),
        (workspace.locator('h4').first, 'title', 'Noto Kufi Arabic'),
        (field(workspace, 'customer'), 'text', 'IBM Plex Sans Arabic'),
        (button(workspace, 'print'), 'light', 'IBM Plex Sans Arabic'),
    ):
        check(locator.evaluate('''(el, [depth, face]) => {
          const style = getComputedStyle(el), probe = document.createElement('span');
          probe.style.textShadow = style.getPropertyValue('--aegis-depth-' + depth);
          el.closest('.gx-site').append(probe);
          const shadow = getComputedStyle(probe).textShadow;
          probe.remove();
          return shadow !== 'none' && shadow === style.textShadow &&
            style.fontFamily.includes(face) && style.fontFamily.includes('Manrope');
        }''', [depth, face]), f'Invoice screen type missing {depth} relief or the bilingual font stack')


def select_document(page, kind):
    page.locator(f'[data-draft-select="{kind}"]').click()
    expect(page.locator(f'[data-draft-select="{kind}"]')).to_have_attribute('aria-pressed', 'true')
    return page.locator('[data-invoice-workspace]')


def fill_voucher(workspace, currency='OMR'):
    for name, value in {'recipient': VOUCHER_RECIPIENT, 'recipientAddress': ADDRESS,
                        'date': '2026-12-10', 'reason': VOUCHER_REASON, 'amount': '12.501',
                        'reference': VOUCHER_REFERENCE, 'notes': 'Synthetic voucher notes only'}.items():
        field(workspace, name).fill(value)
    choose(field(workspace, 'currency'), currency)
    choose(field(workspace, 'method'), 'bank-transfer')


def voucher_checks(page, context, traffic, url, key, directory, width):
    # Switching is a destructive draft boundary, not a shared financial model.
    workspace = select_document(page, 'voucher')
    expect(page.locator('#invoice-print-root')).to_have_count(0)
    expect(field(workspace, 'customer')).to_have_count(0)
    expect(field(workspace, 'recipient')).to_have_value('')
    expect(workspace.locator('[data-voucher-print]')).to_be_disabled()
    fill_voucher(workspace)
    control = workspace.locator('[data-voucher-print]')
    expect(control).to_be_enabled()
    root = watermark(page)
    expect(root).to_have_attribute('data-draft-kind', 'voucher')
    expect(root.locator('h1')).to_contain_text('PAYMENT VOUCHER')
    expect(root.locator('h1')).to_contain_text('سند صرف')
    expect(root.locator('.ip-figure')).to_have_text('12.501 OMR')
    expect(root.locator('.ip-items')).to_have_count(0)
    expect(root.locator('.ip-signature-line')).to_have_count(3)
    no_overflow(page, f'{width}/voucher')
    for name in ('recipient', 'date', 'reason', 'method'):
        original = field(workspace, name).input_value()
        choose(field(workspace, name), '') if name == 'method' else field(workspace, name).fill('')
        expect(control).to_be_disabled()
        expect(page.locator('#invoice-print-root')).to_have_count(0)
        choose(field(workspace, name), original) if name == 'method' else field(workspace, name).fill(original)
    for value in ('0', '-1', '+1', '1e2', '1,000', '.5', '1.0000', '10000000'):
        field(workspace, 'amount').fill(value)
        expect(field(workspace, 'amount')).to_have_attribute('aria-invalid', 'true')
        expect(control).to_be_disabled()
        expect(page.locator('#invoice-print-root')).to_have_count(0)
    field(workspace, 'amount').fill('١٢٫٥٠١')
    expect(control).to_be_enabled()
    choose(field(workspace, 'currency'), 'AED')
    expect(field(workspace, 'amount')).to_have_value('١٢٫٥٠١')
    expect(control).to_be_disabled()
    field(workspace, 'amount').fill('12.50')
    expect(watermark(page).locator('.ip-figure')).to_have_text('12.50 AED')
    before = page.evaluate('window.__invoicePrintCalls')
    control.click()
    page.wait_for_function('(before)=>window.__invoicePrintCalls>before', arg=before)
    expect(control).to_be_enabled()
    no_storage_leak(page)
    if width == 1440:
        path = directory / 'synthetic-voucher.pdf'
        page.emulate_media(media='print')
        try:
            root = watermark(page)
            expect(root).to_be_visible()
            check(root.evaluate('e=>[e,...e.querySelectorAll("*")].every(n=>getComputedStyle(n).textShadow==="none"&&getComputedStyle(n).boxShadow==="none")'), 'Voucher print has shadows')
            expect(root.locator('.ip-company-logo')).to_be_visible()
            page.pdf(path=str(path), print_background=True, prefer_css_page_size=True, display_header_footer=False)
        finally:
            page.emulate_media(media='screen')
        info = subprocess.run(['pdfinfo', str(path)], check=True, capture_output=True, text=True).stdout
        check(re.search(r'^Pages:\s+1$', info, re.M), 'Typical voucher must fit one A4 page')
        size = re.search(r'Page size:\s+([\d.]+)\s+x\s+([\d.]+)\s+pts', info)
        check(size is not None, f'Voucher page dimensions missing: {info}')
        pdf_width, pdf_height = map(float, size.groups())
        check(abs(pdf_width - 595.28) < 2 and abs(pdf_height - 841.89) < 2,
              f'Voucher is not portrait A4: {pdf_width} x {pdf_height}')
        text = pdf_text(path)
        check(all(s in text for s in ('PAYMENT VOUCHER', EN_DRAFT, VOUCHER_RECIPIENT, VOUCHER_REFERENCE)), 'Voucher PDF missing bilingual draft identity or recipient/reference')
        check(has_number(text, '12.50') and 'AED' in text, 'Voucher PDF amount/currency missing')
        check('Owner Portal' not in text and 'Sales invoice draft' not in text, 'Voucher print leaked invoice or controls')
    workspace.locator('[data-voucher-clear]').click()
    workspace.locator('.inv-clear-dialog').get_by_role('button', name=re.compile('^Cancel$|^إلغاء$')).click()
    expect(field(workspace, 'recipient')).to_have_value(VOUCHER_RECIPIENT)
    workspace.locator('[data-voucher-clear]').click()
    workspace.locator('[data-voucher-confirm-clear]').click()
    expect(field(workspace, 'recipient')).to_have_value('')
    expect(field(workspace, 'amount')).to_have_value('')
    expect(page.locator('#invoice-print-root')).to_have_count(0)
    fill_voucher(workspace)
    workspace = select_document(page, 'invoice')
    assert_reset(page)
    fill_draft(workspace)
    workspace = select_document(page, 'voucher')
    expect(field(workspace, 'recipient')).to_have_value('')
    expect(page.locator('#invoice-print-root')).to_have_count(0)
    fill_voucher(workspace)
    page.locator('.owner-tabs button').nth(0).click()
    expect(page.locator('#invoice-print-root')).to_have_count(0)
    select_invoice(page)
    assert_reset(page)
    workspace = select_document(page, 'voucher')
    expect(field(workspace, 'recipient')).to_have_value('')
    fill_voucher(workspace)
    page.reload(wait_until='networkidle')
    owner = page.get_by_role('dialog').first
    if owner.locator('input[type="password"]:visible').count():
        traffic.editing = False
        signin(page, key)
        traffic.editing = True
    else:
        select_invoice(page)
    assert_reset(page)
    workspace = select_document(page, 'voucher')
    expect(field(workspace, 'amount')).to_have_value('')
    fill_voucher(workspace)
    # Check draft removal before the synthetic signout response is delivered.
    revoked = []
    def signout_gate(route):
        if route.request.method == 'DELETE':
            expect(page.locator('[data-invoice-workspace]')).to_have_count(0)
            expect(page.locator('#invoice-print-root')).to_have_count(0)
            revoked.append(True)
        route.fallback()
    context.route('**/api/owner/session', signout_gate)
    traffic.editing = False
    owner.get_by_role('button', name=re.compile('^Sign out$|^تسجيل الخروج$')).click()
    expect(owner.locator('input[type="password"]')).to_be_visible()
    check(revoked, 'Voucher signout was not observed')
    context.unroute('**/api/owner/session', signout_gate)
    signin(page, key)
    traffic.editing = True
    assert_reset(page)
    workspace = select_document(page, 'voucher')
    expect(field(workspace, 'recipient')).to_have_value('')
    fill_voucher(workspace)
    owner.get_by_role('button', name=re.compile('Close Owner|إغلاق')).click()
    expect(page.locator('#invoice-print-root')).to_have_count(0)
    language(page, 'ar')
    page.get_by_role('button', name=re.compile('^Owner Portal$|^بوابة المالك$')).click()
    select_invoice(page)
    workspace = select_document(page, 'voucher')
    expect(field(workspace, 'recipient')).to_have_value('')
    fill_voucher(workspace)
    expect(workspace).to_have_attribute('dir', 'rtl')
    no_overflow(page, f'{width}/voucher/ar')
    no_storage_leak(page)
    page.evaluate('window.dispatchEvent(new PageTransitionEvent("pageshow",{persisted:true}))')
    expect(field(workspace, 'recipient')).to_have_value('')
    expect(field(workspace, 'amount')).to_have_value('')
    expect(page.locator('#invoice-print-root')).to_have_count(0)
    fill_voucher(workspace)
    # Hold image decoding to exercise a real in-flight print across unmount.
    page.evaluate('''() => {
      window.__voucherOriginalDecode=HTMLImageElement.prototype.decode;
      window.__voucherDecodeWaiting=false;
      HTMLImageElement.prototype.decode=function(){window.__voucherDecodeWaiting=true;
        return new Promise(resolve=>{window.__voucherReleaseDecode=resolve;});};
    }''')
    before = page.evaluate('window.__invoicePrintCalls')
    workspace.locator('[data-voucher-print]').click()
    page.wait_for_function('()=>window.__voucherDecodeWaiting')
    select_document(page, 'invoice')
    page.evaluate('''() => {
      HTMLImageElement.prototype.decode=window.__voucherOriginalDecode;
      window.__voucherReleaseDecode();
    }''')
    page.wait_for_timeout(100)
    check(page.evaluate('window.__invoicePrintCalls') == before, 'Unmounted voucher executed a stale print')
    assert_reset(page)
    print(f'PASS {width}px voucher: exact amounts, AR/EN, shared logo, print and destructive draft boundaries', flush=True)


def run(browser, url, key, dist, directory, widths):
    for width in widths:
        with session(browser, url, width) as (context, traffic):
            page = context.new_page()
            owner = open_owner(page, url)
            inspect_assets(context, url, dist)
            workspace = signin(page, key)
            inspect_assets(context, url, dist, authenticated=True)
            traffic.editing = True
            assert_reset(page)
            fill_draft(workspace)
            screen_type(page, workspace)
            watermark(page)
            no_overflow(page, f'{width}/en')
            # Verify both directions in the authenticated workspace without
            # depending on a global language button being reachable in a modal.
            owner.get_by_role('button', name=re.compile('Close Owner|إغلاق')).click()
            expect(page.locator('[data-invoice-workspace]')).to_have_count(0)
            expect(page.locator('#invoice-print-root')).to_have_count(0)
            language(page, 'ar')
            page.get_by_role('button', name=re.compile('^Owner Portal$|^بوابة المالك$')).click()
            expect(owner.locator('.owner-tabs button')).to_have_count(14)
            select_invoice(page)
            assert_reset(page)
            workspace = page.locator('[data-invoice-workspace]')
            fill_draft(workspace)
            screen_type(page, workspace)
            no_overflow(page, f'{width}/ar')
            watermark(page)
            owner.get_by_role('button', name=re.compile('Close Owner|إغلاق')).click()
            language(page, 'en')
            page.get_by_role('button', name=re.compile('^Owner Portal$|^بوابة المالك$')).click()
            select_invoice(page)
            workspace = page.locator('[data-invoice-workspace]')
            assert_reset(page)
            fill_draft(workspace)
            if width == 1440:
                calculation_checks(page, workspace)
                print_checks(page, workspace, directory)
            voucher_checks(page, context, traffic, url, key, directory, width)
            fill_draft(page.locator('[data-invoice-workspace]'))
            reset_checks(page, context, traffic, url, key, dist)
        print(f'PASS {width}px: protected invoice, AR/EN, no overflow, ephemeral draft and signout reset', flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('candidate_dist', nargs='?', help='Confirmed, explicit candidate dist directory')
    parser.add_argument('--dist', dest='dist_option', help='Alternative explicit candidate directory')
    args = parser.parse_args()
    candidate = args.dist_option or args.candidate_dist or os.environ.get('INVOICE_DIST')
    if not candidate:
        parser.error('Pass a confirmed candidate dist or INVOICE_DIST; no default server/dist is tested')
    dist = Path(candidate).expanduser().resolve()
    if not (dist / 'index.html').is_file() or not (dist / 'assets').is_dir():
        parser.error(f'Candidate index.html/assets missing: {dist}')
    for name in ('node', 'pdfinfo', 'pdftotext'):
        if not shutil.which(name):
            parser.error(f'Required executable unavailable: {name}')
    chromium = os.environ.get('CHROMIUM_PATH', '/usr/bin/chromium')
    if not Path(chromium).is_file():
        parser.error('Desktop Chromium missing; set CHROMIUM_PATH to a local executable')
    with tempfile.TemporaryDirectory(prefix='aegis-invoice-test-') as temp:
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(executable_path=chromium, args=['--no-sandbox'])
            try:
                for width in (320, 390, 1440):
                    directory = Path(temp) / str(width)
                    directory.mkdir()
                    key = secrets.token_urlsafe(36)
                    with local_server(dist, directory, key) as url:
                        print(f'Testing explicit candidate {dist} on synthetic loopback {url}; no production/user data', flush=True)
                        run(browser, url, key, dist, directory, (width,))
            finally:
                browser.close()
    print('PASS invoice checks; local server, synthetic gallery and temporary PDFs removed', flush=True)


if __name__ == '__main__':
    main()
