#!/usr/bin/env python3
"""Glass candidate regression tests; NEVER use an existing production server/store.

Usage:
  python3 staging/glass-browser-test.py /absolute/path/to/candidate/dist
  GLASS_DIST=/absolute/path/to/candidate/dist python3 staging/glass-browser-test.py

Optional HTTPS checks use ONLY a forward of this script's throwaway local server:
  --https-url 'https://{port}-i877ahxspom3pvgjvfhsg-9290a857.sg2.manus.computer'
The {port} placeholder is mandatory. No arbitrary remote origin is accepted.
HTTPS runs customer read-only interfaces, never owner login or inquiry submission.
Requires Python Playwright and Chromium; does not build the candidate or run npm test.
"""
import argparse
import json
import os
import re
import secrets
import socket
import struct
import subprocess
import tempfile
import time
import urllib.request
import zlib
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parent
VIEWS = ('home', 'catalog', 'logistics', 'contact')
PRODUCTS = ('camels', 'cattle', 'poultry', 'sheep-goats',
            'aquaculture', 'raw-materials')
SLOTS = ('hero', 'feed', 'salalah', 'swaihan')


def check(condition, message):
    if not condition:
        raise AssertionError(message)


def synthetic_png(path):
    """Generate a non-customer image using only the standard library."""
    width, height = 96, 64
    rows = b''.join(b'\x00' + bytes((32, 128, 184)) * width for _ in range(height))
    def chunk(kind, data):
        return struct.pack('!I', len(data)) + kind + data + struct.pack('!I', zlib.crc32(kind + data) & 0xffffffff)
    path.write_bytes(b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('!2I5B', width, height, 8, 2, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(rows)) + chunk(b'IEND', b''))


@contextmanager
def local_server(dist, directory, key):
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        port = sock.getsockname()[1]
    url = f'http://127.0.0.1:{port}'
    # Never inherit real owner credentials, gallery locations or staging switches.
    env = {k: v for k, v in os.environ.items() if not k.startswith(('STAGING_', 'BK_TEST_'))}
    env.update(STAGING_OWNER_ACCESS=key, STAGING_PUBLIC_MEDIA='1',
               STAGING_BACKGROUNDS_DIR=str(directory / 'throwaway-gallery'),
               BK_TEST_DIST=str(dist), BK_TEST_PORT=str(port))
    command = ['node', '--input-type=module', '-e',
               'import {makeServer} from "./server.mjs";'
               'makeServer({distDir:process.env.BK_TEST_DIST}).listen(Number(process.env.BK_TEST_PORT),"127.0.0.1")']
    with (directory / 'server.log').open('w+') as log:
        process = subprocess.Popen(command, cwd=ROOT, env=env, stdout=log, stderr=log)
        try:
            for _ in range(100):
                if process.poll() is not None:
                    log.seek(0)
                    raise RuntimeError('Throwaway server exited: ' + log.read())
                try:
                    with urllib.request.urlopen(url, timeout=1) as response:
                        if response.status == 200:
                            break
                except OSError:
                    time.sleep(.1)
            else:
                raise TimeoutError('Throwaway staging server did not start')
            yield url, port
        finally:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=5)


@contextmanager
def session(browser, url, width=390, read_only=False):
    context = browser.new_context(viewport={'width': width, 'height': 900}, reduced_motion='reduce')
    external, errors, mutations = [], [], []
    origin = urlsplit(url)
    def guard(route):
        request = route.request
        parsed = urlsplit(request.url)
        if parsed.scheme in ('data', 'blob', 'about'):
            route.continue_()
        elif (parsed.scheme, parsed.netloc) != (origin.scheme, origin.netloc):
            external.append(request.url)
            route.abort()
        elif read_only and request.method not in ('GET', 'HEAD'):
            mutations.append((request.method, parsed.path))
            route.abort()
        else:
            route.continue_()
    context.route('**/*', guard)
    context.on('page', lambda page: page.on('pageerror', lambda error: errors.append(str(error))))
    try:
        yield context
        check(not external, f'Unexpected external requests: {external}')
        check(not mutations, f'Read-only interface attempted writes: {mutations}')
        check(not errors, f'Browser runtime errors: {errors}')
    finally:
        context.close()


def open_page(context, url):
    page = context.new_page()
    page.goto(url, wait_until='networkidle')
    expect(page.locator('.gx-site')).to_be_visible()
    return page


def language(page, code):
    picker = page.locator(f'button[data-lang="{code}"]:visible')
    expect(picker).to_have_count(1)
    picker.click()
    expect(page.locator('html')).to_have_attribute('lang', code)
    expect(page.locator('html')).to_have_attribute('dir', 'rtl' if code == 'ar' else 'ltr')
    expect(picker).to_have_attribute('aria-pressed', 'true')


def navigate(page, destination):
    # Resolve afresh after each React view change: never keep obsolete DOM handles.
    links = page.locator(f'.gx-bottom [data-destination="{destination}"]:visible, '
                         f'.gx-desktop-nav [data-destination="{destination}"]:visible')
    check(links.count() > 0, f'No visible normal navigation to {destination}')
    links.first.click()
    expect(page.locator(f'section[data-view="{destination}"]')).to_be_visible()


def no_overflow(page, label):
    metrics = page.evaluate('''() => ({width:innerWidth, root:document.documentElement.scrollWidth,
      body:document.body.scrollWidth, offenders:[...document.querySelectorAll('.gx-site *')]
      .filter(e=>{const r=e.getBoundingClientRect(); const s=getComputedStyle(e);
        return r.width>0 && r.height>0 && s.position!=='fixed' && (r.left < -1 || r.right > innerWidth+1);})
      .slice(0,8).map(e=>({tag:e.tagName,cls:e.className}))})''')
    check(metrics['root'] <= metrics['width'] and metrics['body'] <= metrics['width'],
          f'Horizontal overflow ({label}): {metrics}')


def decoded(image):
    expect(image).to_be_visible()
    check(image.evaluate('async img=>{await img.decode(); return img.complete && img.naturalWidth>0;}'),
          'Image failed to decode')


def raised_text(locator, depth, arabic_face='IBM Plex Sans Arabic', minimum=500):
    expect(locator).to_be_visible()
    candidate = locator.evaluate('''(el, depth) => {
      const s = getComputedStyle(el), probe = document.createElement('span');
      probe.style.textShadow = s.getPropertyValue('--aegis-depth-' + depth);
      el.closest('.gx-site, .site').append(probe);
      const expected = getComputedStyle(probe).textShadow;
      probe.remove();
      return {actual:s.textShadow, expected, family:s.fontFamily, weight:+s.fontWeight};
    }''', depth)
    check(candidate['actual'] != 'none' and candidate['actual'] == candidate['expected'],
          f'Short raised shadow not applied ({depth}): {candidate}')
    check(arabic_face in candidate['family'] and 'Manrope' in candidate['family'],
          f'Bilingual font stack not applied: {candidate}')
    check(candidate['weight'] >= minimum, f'Type weight below {minimum}: {candidate}')


def branding(browser, url):
    seal_path = '/media/brand/company-seal.webp'
    for width in (320, 390, 1440):
        with session(browser, url, width, read_only=True) as context:
            page = open_page(context, url)
            expect(page.locator('link[rel="icon"]')).to_have_attribute('href', seal_path)
            for lang in ('ar', 'en'):
                language(page, lang)
                navigate(page, 'home')
                page.evaluate('document.fonts.ready')
                seal = page.locator('.gx-header img.company-seal')
                decoded(seal)
                expect(seal).to_have_attribute('src', seal_path)
                expect(seal).to_have_css('object-fit', 'contain')
                check(seal.evaluate('e => e.naturalWidth === 418 && e.naturalHeight === 440'), 'Wrong or cropped company seal')
                name = page.locator('.gx-brand strong')
                check(name.evaluate('e => e.scrollWidth <= e.clientWidth + 1'), f'Company name clipped at {width}px/{lang}')
                raised_text(name, 'title', 'Noto Kufi Arabic', 730)
                raised_text(page.locator('#gx-home-title em'), 'large', 'Noto Kufi Arabic', 800)
                raised_text(page.locator('.gx-hero-copy > p:not(.gx-eyebrow)'), 'text', minimum=600)
                raised_text(page.locator('.gx-hero-copy .gx-primary'), 'light')
                raised_text(page.locator('.gx-header [aria-pressed="true"]'), 'light')
                raised_text(page.locator('.gx-branch-details:visible h2'), 'title', 'Noto Kufi Arabic', 730)
                navigate(page, 'catalog')
                search = page.locator('.gx-search input')
                raised_text(search, 'text', minimum=600)
                search.fill('d')
                raised_text(page.locator('button.gx-clear'), 'text')
                search.clear()
                raised_text(page.locator('.gx-product h2, .gx-product h3').first, 'title', 'Noto Kufi Arabic', 730)
                page.locator('.gx-product .gx-zoom').first.click()
                raised_text(page.locator('.gx-product-dialog h2'), 'title', 'Noto Kufi Arabic', 730)
                page.keyboard.press('Escape')
                navigate(page, 'logistics')
                raised_text(page.locator('.gx-log-calculator input').first, 'text', minimum=600)
                navigate(page, 'contact')
                raised_text(page.locator('.inquiry-form input[name="name"]'), 'text', minimum=600)
                raised_text(page.locator('.customer-help__header h2'), 'title', 'Noto Kufi Arabic', 730)
                raised_text(page.locator('.gx-faq summary').first, 'text')
                decoded(page.locator('.gx-footer-identity img.company-seal'))
                no_overflow(page, f'branding/{width}/{lang}')
            page.emulate_media(forced_colors='active')
            expect(page.locator('.gx-brand strong')).to_have_css('text-shadow', 'none')
            page.emulate_media(forced_colors='none', media='print')
            expect(page.locator('.gx-brand strong')).to_have_css('text-shadow', 'none')
    with session(browser, url, 390, read_only=True) as context:
        page = open_page(context, url)
        page.evaluate('''() => {
          const frame = document.createElement('iframe');
          frame.id = 'qa-comparison';
          frame.style.cssText = 'display:block;width:100%;height:760px';
          document.body.append(frame);
        }''')
        frame = page.frame_locator('#qa-comparison')
        for lang in ('ar', 'en'):
            page.locator('#qa-comparison').evaluate('(el,lang) => {el.src=`/?preview=${lang}`}', lang)
            expect(frame.locator('html')).to_have_attribute('lang', lang)
            decoded(frame.locator('.nav img.company-seal'))
            raised_text(frame.locator('.hero h1'), 'large', 'Noto Kufi Arabic', 800)
        page.goto(f'{url}/?studio=demo', wait_until='networkidle')
        raised_text(page.locator('.bk-photo-demo h2'), 'light', 'Noto Kufi Arabic', 730)
    print('PASS company seal, short type relief in both languages at 320/390/1440, comparison, controls, print and forced colors', flush=True)


def responsive(browser, url):
    for width in (320, 390, 1440):
        with session(browser, url, width, read_only=True) as context:
            page = open_page(context, url)
            for lang in ('ar', 'en'):
                language(page, lang)
                for view in VIEWS:
                    navigate(page, view)
                    no_overflow(page, f'{width}/{lang}/{view}')
                    nav = page.locator('.gx-bottom:visible, .gx-desktop-nav:visible').first
                    destinations = nav.locator('[data-destination]').evaluate_all(
                        'els=>els.map(e=>e.dataset.destination)')
                    check(destinations == list(VIEWS), f'Navigation order: {destinations}')
                navigate(page, 'home')
                expect(page.locator('h1:visible')).to_have_count(1)
                for branch in ('salalah', 'swaihan'):
                    page.locator(f'button[data-region="{branch}"]').click()
                    details = page.locator('.gx-branch-details:visible')
                    expect(details).to_be_visible()
                    expect(details).to_contain_text(re.compile('صلالة|Salalah' if branch == 'salalah' else 'سويحان|Swaihan'))
                    no_overflow(page, f'{width}/{lang}/branch-{branch}')
            language(page, 'en')
            page.reload(wait_until='networkidle')
            expect(page.locator('html')).to_have_attribute('lang', 'en')
    print('PASS AR/EN view order, dynamic navigation, branches and no overflow at 320/390/1440', flush=True)


def catalog(browser, url):
    with session(browser, url, read_only=True) as context:
        page = open_page(context, url)
        for lang, query, denied in (('ar', 'دواجن', ('دقيق', 'معكرونة', 'اليمن')),
                                    ('en', 'Poultry', ('Flour', 'Pasta', 'Yemen'))):
            language(page, lang)
            navigate(page, 'catalog')
            search = page.locator('section[data-view="catalog"] input[type="search"]')
            search.fill(query)
            expect(page.locator('article[data-product="poultry"]')).to_be_visible()
            expect(page.locator('article[data-product]:visible')).to_have_count(1)
            no_overflow(page, f'{lang}/filtered-catalog')
            for prohibited in denied:
                search.fill(prohibited)
                expect(page.locator('article[data-product]:visible')).to_have_count(0)
            search.fill('zzzz-no-synthetic-match-98271')
            expect(page.locator('article[data-product]:visible')).to_have_count(0)
            search.fill('')
            expect(page.locator('article[data-product]:visible')).to_have_count(len(PRODUCTS))
            for product in PRODUCTS:
                card = page.locator(f'article[data-product="{product}"]')
                expect(card).to_be_visible()
                decoded(card.locator('img').first)
                zoom = card.locator('button.gx-zoom')
                if zoom.count() == 0:
                    zoom = card.get_by_role('button', name=re.compile('^Enlarge .+ image$' if lang == 'en' else '^تكبير'))
                expect(zoom).to_have_count(1)
                check(bool(zoom.get_attribute('aria-label') or zoom.inner_text().strip()), 'Zoom lacks accessible name')
                zoom.click()
                dialog = page.locator('.gx-product-dialog')
                expect(dialog).to_be_visible()
                decoded(dialog.locator('img').first)
                no_overflow(page, f'{lang}/{product}/dialog')
                page.keyboard.press('Escape')
                expect(dialog).to_be_hidden()
                expect(zoom).to_be_focused()
        # A catalog locator must be reacquired after leaving and re-entering the view.
        navigate(page, 'contact')
        navigate(page, 'catalog')
        page.locator('section[data-view="catalog"] input[type="search"]').fill('Poultry')
        expect(page.locator('article[data-product="poultry"]')).to_be_visible()
    print('PASS Arabic/English search, empty-result recovery, feed-only image dialogs and focus restoration', flush=True)


def preferences_and_form(browser, url):
    with session(browser, url) as context:
        page = open_page(context, url)
        language(page, 'en')
        navigate(page, 'home')
        writes = []
        page.on('request', lambda r: writes.append((r.method, urlsplit(r.url).path)) if r.method not in ('GET', 'HEAD') else None)
        before = page.evaluate('()=>({...localStorage})')
        for currency in ('OMR', 'AED', 'OMR'):
            page.locator(f'button[data-currency="{currency}"]').click()
            expect(page.locator(f'button[data-currency="{currency}"]')).to_have_attribute('aria-pressed', 'true')
            expect(page.locator(f'button[data-currency="{"AED" if currency == "OMR" else "OMR"}"]')).to_have_attribute('aria-pressed', 'false')
        after = page.evaluate('()=>({...localStorage})')
        changed = {k: v for k, v in after.items() if before.get(k) != v}
        check(len(changed) == 1, f'Currency must persist only one quote preference: {changed}')
        check('OMR' in next(iter(changed.values())), 'Selected quote currency was not persisted')
        check(not writes, f'Currency preference wrote to server: {writes}')
        page.reload(wait_until='networkidle')
        navigate(page, 'home')
        expect(page.locator('button[data-currency="OMR"]')).to_have_attribute('aria-pressed', 'true')
        navigate(page, 'contact')
        form = page.locator('section[data-view="contact"] form.inquiry-form')
        expect(form).to_be_visible()
        sample = {'name': 'SYNTHETIC Glass Test Company', 'contact': 'glass-test@example.invalid',
                  'address': 'Synthetic test address 123, not a customer address'}
        for name, value in sample.items():
            form.locator(f'[name="{name}"]').fill(value)
        form.locator('[name="contactMethod"]').select_option('email')
        form.locator('[name="emirate"]').select_option('AD')
        form.locator('[name="category"]').select_option('camels')
        form.locator('[name="quantity"]').fill('125')
        language(page, 'ar')
        for name, value in sample.items():
            expect(form.locator(f'[name="{name}"]')).to_have_value(value)
        language(page, 'en')
        form.locator('[name="country"]').select_option('OTHER')
        form.get_by_role('button', name='Test supply inquiry', exact=True).click()
        expect(form.locator('.form-result')).to_contain_text('only within the UAE')
        check(not writes, f'Outside-UAE form attempted a server write: {writes}')
        form.locator('[name="country"]').select_option('AE')
        with page.expect_response(lambda r: urlsplit(r.url).path == '/api/inquiries' and r.request.method == 'POST') as receipt:
            form.get_by_role('button', name='Test supply inquiry', exact=True).click()
        response = receipt.value
        check(response.status == 503 and response.json().get('code') == 'PREVIEW_ONLY', 'Inquiry endpoint is not preview-only')
        expect(form.locator('.form-result')).to_contain_text('No reference was issued')
        check(writes == [('POST', '/api/inquiries')], f'Unexpected customer writes: {writes}')
        stored = page.evaluate('()=>JSON.stringify({local:{...localStorage},session:{...sessionStorage}})')
        check(all(value not in stored for value in sample.values()), 'Customer fields leaked into browser storage')
        check(context.request.get(url + '/api/inquiries').status == 404, 'Public inquiry reads must be unavailable')
        check(context.request.get(url + '/api/owner/session').status == 401, 'Customer obtained an owner session')
        faq = page.locator('section[data-view="contact"] details')
        check(faq.count() >= 4, 'Contact FAQs missing')
        faq.first.locator('summary').click()
        expect(faq.first).to_have_attribute('open', '')
        expect(faq.first).to_contain_text('Oman Mills')
        faq.last.locator('summary').click()
        expect(faq.last).to_contain_text(re.compile('does not save|not save|saves no inquiry|no data', re.I))
        expect(page.get_by_role('button', name='Owner Portal', exact=True)).to_have_count(1)
        page.reload(wait_until='networkidle')
        navigate(page, 'contact')
        for name in sample:
            expect(page.locator(f'form.inquiry-form [name="{name}"]')).to_have_value('')
    print('PASS quote-only currency persistence, language/form retention, UAE-only/no-save response and contact FAQs', flush=True)


def logistics(browser, url):
    with session(browser, url, read_only=True) as context:
        page = open_page(context, url)
        language(page, 'en')
        navigate(page, 'logistics')
        calculator = page.locator('.gx-log-calculator')
        expect(calculator).to_be_visible()
        calculator.get_by_role('button', name='Calculate quantity', exact=True).click()
        expect(calculator.locator('[name="count"]')).to_be_focused()
        for name, value in {'count': '10', 'days': '3', 'daily': '2.5', 'bag': '40'}.items():
            calculator.locator(f'[name="{name}"]').fill(value)
        calculator.get_by_role('button', name='Calculate quantity', exact=True).click()
        values = calculator.locator('.gx-log-result-cell strong')
        expect(values.nth(0)).to_contain_text('75')
        expect(values.nth(1)).to_contain_text('2')
        calculator.locator('[name="daily"]').fill('0')
        expect(calculator.locator('.gx-log-result-cell')).to_have_count(0)
        language(page, 'ar')
        for name, value in {'count': '١٠', 'days': '٣', 'daily': '٢٫٥', 'bag': '٤٠'}.items():
            calculator.locator(f'[name="{name}"]').fill(value)
        calculator.get_by_role('button', name='حساب الكمية', exact=True).click()
        expect(calculator.locator('.gx-log-result-cell')).to_have_count(2)
        language(page, 'en')
        expect(calculator.locator('.gx-log-result-cell strong').first).to_contain_text('75')
        expect(page.locator('.gx-log-freight')).to_contain_text('not transit stops')
    print('PASS quantity arithmetic, upward bag rounding, invalidation and Arabic digits without network writes', flush=True)


def assert_slots(page, kind, opacity):
    for slot in SLOTS:
        navigate(page, 'home' if slot in ('hero', 'salalah', 'swaihan') else 'catalog')
        if slot in ('salalah', 'swaihan'):
            page.locator(f'button[data-region="{slot}"]').click()
        image = page.locator(f'img[data-{kind}-media="{slot}"]:visible').first
        decoded(image)
        expect(image).to_have_css('opacity', str(opacity / 100))
        source = image.get_attribute('src')
        check(source.startswith('data:image/') if kind == 'demo' else source.startswith('/api/preview-media/'),
              f'Incorrect {kind} media source in {slot}: {source}')


def demo(browser, url, image):
    with session(browser, url, read_only=True) as context:
        page = open_page(context, url + '/?studio=demo')
        panel = page.locator('.bk-photo-demo')
        expect(panel).to_be_visible()
        panel.locator('input[type="file"]').set_input_files(str(image))
        expect(panel.locator('fieldset')).to_have_count(len(SLOTS))
        for index, slot in enumerate(SLOTS):
            field = panel.locator('fieldset').nth(index)
            field.locator('select').select_option('0')
            field.locator('input[type="range"]').fill('55')
        panel.locator('.bk-photo-actions button').first.click()
        assert_slots(page, 'demo', 55)
        check(context.request.get(url + '/api/preview-media').json()['slots'] == {}, 'Demo published images')
        page.reload(wait_until='networkidle')
        expect(page.locator('img[data-demo-media]')).to_have_count(0)
        expect(page.locator('.bk-photo-demo')).to_be_visible()
    print('PASS four on-device demo assignments/opacity, zero mutations, reload reset', flush=True)


def owner_media(browser, url, key, image):
    # Only called with the server spawned by this script and a generated test key.
    with session(browser, url, 1440) as admin, session(browser, url, read_only=True) as visitor:
        page = open_page(admin, url)
        language(page, 'en')
        trigger = page.get_by_role('button', name='Owner Portal', exact=True)
        expect(trigger).to_have_count(1)
        trigger.click()
        dialog = page.locator('.owner-dialog')
        dialog.locator('input[type="password"]').fill(key)
        dialog.get_by_role('button', name='Verify and sign in', exact=True).click()
        dialog.get_by_role('button', name='9 Visual library', exact=True).click()
        library = dialog.locator('.bg-library')
        expect(library.locator('#owner-background-files')).to_be_enabled()
        library.locator('#owner-background-files').set_input_files(str(image))
        expect(library.locator('.bg-row')).to_have_count(1)
        expect(library.locator('.bg-save')).to_contain_text('Autosaved')
        image_id = library.locator('.bg-row').get_attribute('data-background-id')
        check(visitor.request.get(url + '/api/owner/backgrounds').status == 401, 'Private gallery exposed')
        check(visitor.request.get(url + '/api/preview-media/' + image_id).status == 404, 'Private upload published by default')
        check(visitor.request.get(url + '/api/preview-media').json()['slots'] == {}, 'Upload implicitly assigned slots')
        for slot in SLOTS:
            control = library.locator(f'[data-preview-slot="{slot}"]')
            control.locator('select').select_option(image_id)
            expect(library.locator('.bg-save')).to_contain_text('Autosaved')
            control.locator('input[type="range"]').fill('62')
            expect(library.locator('.bg-save')).to_contain_text('Autosaved')
        public = open_page(visitor, url)
        language(public, 'en')
        assert_slots(public, 'owner', 62)
        dialog.get_by_role('button', name='Close Owner Portal', exact=True).click()
        expect(trigger).to_be_focused()
        page.reload(wait_until='networkidle')
        assert_slots(page, 'owner', 62)
        page.get_by_role('button', name='Owner Portal', exact=True).click()
        dialog.get_by_role('button', name='9 Visual library', exact=True).click()
        for slot in SLOTS:
            control = library.locator(f'[data-preview-slot="{slot}"]')
            expect(control.locator('select')).to_have_value(image_id)
            expect(control.locator('input[type="range"]')).to_have_value('62')
            control.get_by_role('button', name='Revoke public assignment', exact=True).click()
            expect(library.locator('.bg-save')).to_contain_text('Autosaved')
        check(visitor.request.get(url + '/api/preview-media').json()['slots'] == {}, 'Revoke did not clear all assignments')
        check(visitor.request.get(url + '/api/preview-media/' + image_id).status == 404, 'Last revoke did not deny public bytes')
        check(admin.request.get(url + '/api/owner/backgrounds/image/' + image_id).status == 200, 'Revoke deleted private original')
        public.reload(wait_until='networkidle')
        expect(public.locator('img[data-owner-media]')).to_have_count(0)
    print('PASS private-default upload, four explicit public slots, opacity/autosave, reload and revocation', flush=True)


def https_forward(template, port):
    check('{port}' in template, 'HTTPS target must contain {port} for this throwaway server')
    url = template.replace('{port}', str(port)).rstrip('/')
    parsed = urlsplit(url)
    check(parsed.scheme == 'https' and re.fullmatch(rf'{port}-[a-z0-9-]+\.manus\.computer', parsed.hostname or '')
          and not parsed.username and not parsed.password and parsed.port in (None, 443)
          and parsed.path == '' and not parsed.query and not parsed.fragment,
          'Refusing arbitrary HTTPS target: only this sandbox/throwaway-port forward is permitted')
    return url


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('candidate_dist', nargs='?', help='Explicit candidate dist directory')
    parser.add_argument('--dist', dest='dist_option', help='Alternative candidate dist argument')
    parser.add_argument('--https-url', default=os.environ.get('GLASS_HTTPS_URL'), help='This sandbox HTTPS forwarding template with {port}')
    args = parser.parse_args()
    candidate = args.dist_option or args.candidate_dist or os.environ.get('GLASS_DIST') or os.environ.get('SPATIAL_DIST')
    if not candidate:
        parser.error('Pass a candidate dist or set GLASS_DIST; no existing dist/server is tested by default')
    dist = Path(candidate).expanduser().resolve()
    if not (dist / 'index.html').is_file():
        parser.error(f'Candidate index.html missing: {dist}')
    key = secrets.token_urlsafe(36)
    with tempfile.TemporaryDirectory(prefix='aegis-glass-test-') as temp:
        directory = Path(temp)
        image = directory / 'synthetic-glass-test.png'
        synthetic_png(image)
        with local_server(dist, directory, key) as (url, port):
            remote = https_forward(args.https_url, port) if args.https_url else None
            print(f'Testing candidate {dist} on throwaway {url}; no production/data access', flush=True)
            with sync_playwright() as p:
                browser = p.chromium.launch(executable_path=os.environ.get('CHROMIUM_PATH', '/usr/bin/chromium'), args=['--no-sandbox'])
                try:
                    responsive(browser, url)
                    branding(browser, url)
                    catalog(browser, url)
                    preferences_and_form(browser, url)
                    logistics(browser, url)
                    demo(browser, url, image)
                    owner_media(browser, url, key, image)
                    if remote:
                        # Verify the forward serves candidate bytes before opening any UI.
                        with urllib.request.urlopen(remote, timeout=20) as response:
                            check(response.read() == (dist / 'index.html').read_bytes(), 'HTTPS forward is not serving the selected candidate')
                        responsive(browser, remote)
                        catalog(browser, remote)
                        logistics(browser, remote)
                        print('PASS HTTPS read-only candidate forward checks', flush=True)
                finally:
                    browser.close()
    print('PASS all glass candidate checks; throwaway gallery/server removed', flush=True)


if __name__ == '__main__':
    main()
