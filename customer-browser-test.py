#!/usr/bin/env python3
"""Candidate-only: synthetic loopback browser check; no microphone or provider."""
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
from urllib.request import urlopen
from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[1]
DIST = Path(sys.argv[1]).resolve()
assert DIST.is_relative_to(ROOT) and (DIST / 'index.html').is_file()
KEY = 'synthetic-browser-owner-test-access-code'
with socket.socket() as sock:
    sock.bind(('127.0.0.1',0)); port=sock.getsockname()[1]
base=f'http://127.0.0.1:{port}'
script="""import {makeServer} from './server.mjs';const server=makeServer({distDir:process.env.QA_DIST,env:process.env});server.listen(Number(process.env.QA_PORT),'127.0.0.1')"""
with tempfile.TemporaryDirectory(prefix='aegis-customer-qa-') as temp:
    env={'PATH':os.environ['PATH'],'HOME':temp,'QA_DIST':str(DIST),'QA_PORT':str(port),'STAGING_TELEMETRY':'1','STAGING_OWNER_ACCESS':KEY}
    with subprocess.Popen(['node','--input-type=module','-e',script],cwd=ROOT,env=env) as proc:
        try:
            for attempt in range(30):
                try:
                    with urlopen(base,timeout=2) as r: assert r.status==200
                    break
                except OSError: time.sleep(.15)
            else: raise RuntimeError('QA server did not start')
            with sync_playwright() as p:
                browser=p.chromium.launch(executable_path='/usr/bin/chromium',args=['--no-sandbox'])
                for width in (320,390,1440):
                    context=browser.new_context(viewport={'width':width,'height':900})
                    page=context.new_page()
                    external=[]
                    outgoing=[]
                    def route_request(route):
                        req=route.request
                        if not req.url.startswith(base+'/'):
                            external.append(req.url);route.abort();return
                        if req.method not in ('GET','HEAD'): outgoing.append(req.method)
                        route.continue_()
                    context.route('**/*',route_request)
                    page.add_init_script('''(() => {
                      window.deviceReplies = [];
                      const device = {lang:'en-GB',localService:true,default:true};
                      const cloud = {lang:'ar-OM',localService:false,default:true};
                      Object.defineProperty(window,'speechSynthesis',{configurable:true,value:{speaking:false,pending:false,paused:false,
                       getVoices:()=>[device,cloud],speak(u){window.deviceReplies.push(u.text);u.onstart?.();u.onend?.();},cancel(){}}});
                      Object.defineProperty(window,'SpeechSynthesisUtterance',{configurable:true,value:class{constructor(text){this.text=text;}}});
                    })()''')
                    page.goto(base+'/#home',wait_until='domcontentloaded')
                    help_box=page.locator('.customer-help')
                    expect(help_box).to_have_count(0)
                    page.goto(base+'/#contact',wait_until='domcontentloaded')
                    expect(help_box).to_be_visible()
                    assert page.evaluate('window.deviceReplies.length')==0
                    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1')
                    expect(help_box).to_have_attribute('dir','rtl')
                    help_box.get_by_role('button',name='مسار التوريد',exact=True).click()
                    expect(help_box.locator('.customer-help__answer')).to_contain_text('داخل الإمارات فقط')
                    help_box.get_by_role('textbox',name='سؤالك عن الأعلاف والتوريد',exact=True).fill('ما أعلاف الدواجن؟ وأين التحميل؟')
                    help_box.get_by_role('button',name='عرض الإجابة',exact=True).click()
                    expect(help_box.locator('.customer-help__answer')).to_contain_text('أعلاف الدواجن')
                    expect(help_box.locator('.customer-help__answer')).to_contain_text('داخل الإمارات فقط')
                    help_box.get_by_role('button',name='جرّب قراءة الرد',exact=True).click()
                    expect(help_box.locator('.customer-help__speech-status')).to_contain_text('لا يتوفر صوت محلي')
                    assert page.evaluate('window.deviceReplies.length')==0
                    page.locator('.gx-header').get_by_role('button',name='English',exact=True).click()
                    expect(help_box).to_have_attribute('dir','ltr')
                    help_box.get_by_role('button',name='Private quote',exact=True).click()
                    expect(help_box.locator('.customer-help__answer')).to_contain_text('publishes no prices or confirmed stock')
                    help_box.get_by_role('button',name='Try reading this reply',exact=True).click()
                    assert page.evaluate('window.deviceReplies.length')==1
                    help_box.get_by_role('button',name='Specific category',exact=True).click()
                    help_box.locator('select').select_option('poultry')
                    expect(help_box.locator('.customer-help__answer')).to_contain_text('Poultry feed')
                    question=help_box.get_by_role('textbox',name='Your question about feed and sourcing',exact=True)
                    question.fill('Quote 9373 tonnes poultry PRIVATE-SENTINEL')
                    help_box.get_by_role('button',name='Show answer',exact=True).click()
                    expect(help_box.locator('.customer-help__answer')).to_contain_text('publishes no prices or confirmed stock')
                    expect(help_box.locator('.customer-help__answer')).to_contain_text('Minimum order')
                    expect(help_box.locator('.customer-help__answer')).not_to_contain_text('PRIVATE-SENTINEL')
                    expect(help_box.locator('.customer-help__answer')).not_to_contain_text('9373')
                    whatsapp=help_box.get_by_role('link',name='Open WhatsApp to request a quote',exact=True)
                    if whatsapp.count():
                        href=whatsapp.get_attribute('href')
                        assert href.startswith('https://wa.me/') or href.startswith('https://api.whatsapp.com/')
                        assert 'PRIVATE-SENTINEL' not in href and '9373' not in href
                        assert whatsapp.get_attribute('rel')=='noopener noreferrer'
                        # A synthetic click is not permission to open the handoff.
                        before=len(context.pages)
                        whatsapp.evaluate('(link) => link.click()')
                        assert len(context.pages)==before
                    question.fill('What is the capital of Oman?')
                    help_box.get_by_role('button',name='Show answer',exact=True).click()
                    expect(help_box.locator('.customer-help__answer')).to_contain_text('outside the approved preview guide')
                    question.fill('Can you deliver feed to Saudi Arabia?')
                    help_box.get_by_role('button',name='Show answer',exact=True).click()
                    expect(help_box.locator('.customer-help__answer')).to_contain_text('delivery outside the UAE are outside this scope')
                    help_box.get_by_role('button',name='Coordination branches',exact=True).click()
                    expect(help_box.locator('.customer-help__answer')).to_contain_text('coordination branches only')
                    help_box.get_by_role('button',name='Manufacturers & feed',exact=True).click()
                    expect(help_box.locator('.customer-help__answer')).not_to_be_empty()
                    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1')
                    assert page.evaluate('window.deviceReplies.length')==1
                    assert not external and not outgoing, (len(external),len(outgoing))
                    assert context.request.get(base+'/api/owner/telemetry').status==401
                    if width==1440:
                        page.get_by_role('button',name='Owner Portal',exact=True).click()
                        owner=page.locator('.owner-dialog'); owner.locator('input[type=password]').fill(KEY)
                        owner.get_by_role('button',name='Verify and sign in',exact=True).click()
                        expect(owner.locator('.owner-tabs button')).to_have_count(14)
                        owner.locator('.owner-tabs button').nth(13).click()
                        owner.get_by_role('button',name='Show metrics',exact=True).click()
                        expect(owner.get_by_text('Completed requests',exact=True)).to_be_visible()
                        assert not external
                    context.close()
                    print(f'PASS {width}px: bilingual free-form FAQ, factory guide, deliberate WhatsApp, opt-in device speech and no data submissions.')
                browser.close()
        finally:
            proc.terminate()
            proc.wait(timeout=10)
