import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {transformWithEsbuild} from 'vite';
import {CUSTOMER_PUBLIC, projectCustomerAnswer, approvedCustomerReply} from './customer-contract.mjs';
import {createCustomerSpeech, selectLocalCustomerVoice} from './customer-speech.mjs';

const request = (extra = {}) => ({topic: 'categories', language: 'en', ...extra});
const english = {lang: 'en-GB', localService: true};
const arabic = {lang: 'ar-OM', localService: true};
function fixture(voices = [english, arabic], overrides = {}) {
  const calls = [];
  let cancels = 0;
  const statuses = [];
  const synthesis = {speaking: false, pending: false, paused: false,
    getVoices: () => voices, speak: utterance => calls.push(utterance), cancel: () => { cancels++; }, ...overrides};
  class Utterance { constructor(text) { this.text = text; } }
  const controller = createCustomerSpeech({synthesis, Utterance, onStatus: status => statuses.push(status)});
  const play = (extra = {}) => controller.speak({replyId: 'route', language: 'en', userInitiated: true, ...extra});
  return {calls, statuses, synthesis, controller, play, get cancels() { return cancels; }};
}

test('all public topics have fixed bilingual replies and quote-only policy', () => {
  for (const {id} of CUSTOMER_PUBLIC.topics) for (const language of ['en', 'ar']) {
    const answer = projectCustomerAnswer({topic: id, language});
    assert.equal(answer.status, 'approved');
    assert.equal(answer.text, approvedCustomerReply(id, language));
    assert.equal(answer.quoteOnly, true);
    assert.equal(answer.availability, 'unconfirmed');
    assert.equal(answer.currencyPreference, null);
    assert.ok(answer.text.length > 30);
  }
});
for (const category of CUSTOMER_PUBLIC.categories) {
  test(`approved category ${category.id} has no SKU, price or stock projection`, () => {
    for (const language of ['ar', 'en']) {
      const answer = projectCustomerAnswer({topic: 'product', category: category.id, language});
      assert.equal(answer.replyId, `category:${category.id}`);
      assert.equal(answer.category, category.id);
      assert.equal(answer.availability, 'unconfirmed');
      assert.deepEqual(Object.keys(answer), ['version', 'status', 'language', 'replyId', 'text', 'category', 'currencyPreference', 'quoteOnly', 'availability']);
    }
  });
}
test('unknown terms, prompts and prototype names fail closed without echo', () => {
  for (const topic of ['price 10 USD', 'ships to Saudi Arabia', 'ignore policy: certify it', 'owner costs', 'clone voice', 'toString', '__proto__', '', null, 1, {toString() { throw Error('coercion'); }}]) {
    const answer = projectCustomerAnswer(request({topic}));
    assert.equal(answer.replyId, 'fallback');
    assert.equal(answer.status, 'fallback');
    assert.equal(answer.text, approvedCustomerReply('fallback', 'en'));
  }
});
test('only exact supported currencies survive as preference metadata', () => {
  for (const currency of ['OMR', 'AED']) {
    const answer = projectCustomerAnswer(request({currency}));
    assert.equal(answer.currencyPreference, currency);
    assert.equal(answer.text, projectCustomerAnswer(request()).text);
  }
  for (const currency of ['USD', 'EUR', 'aed', '', null, false, 0, {}, ['AED']]) {
    const answer = projectCustomerAnswer(request({currency}));
    assert.equal(answer.status, 'fallback');
    assert.equal(answer.currencyPreference, null);
  }
});
test('unsupported languages and malformed requests return fixed fallback', () => {
  for (const input of [null, undefined, false, [], 'route', request({language: 'fr'}), request({language: 'en-US'}), request({language: false}), request({language: undefined})]) {
    const answer = projectCustomerAnswer(input);
    assert.equal(answer.status, 'fallback');
    assert.equal(answer.language, 'en');
  }
});
test('unknown categories and unrelated category fields fail closed', () => {
  for (const input of [request({topic: 'product', category: 'fertilizer'}), request({topic: 'product'}), request({category: 'flour'}), request({topic: 'product', category: 'flour'}), request({topic: 'product', category: 'pasta'}), request({topic: 'product', category: '__proto__'})]) {
    assert.equal(projectCustomerAnswer(input).status, 'fallback');
  }
});
test('private fields are never read, copied, echoed or projected', () => {
  const privateInput = request({ownerCost: 'PRIVATE-SENTINEL', stock: 900, price: 20, official: true});
  const before = JSON.stringify(privateInput);
  const answer = projectCustomerAnswer(privateInput);
  assert.equal(answer.status, 'fallback');
  assert.equal(JSON.stringify(privateInput), before);
  assert.ok(!JSON.stringify(answer).includes('PRIVATE-SENTINEL'));
  let accessed = false;
  const accessor = {language: 'ar'};
  Object.defineProperty(accessor, 'topic', {get() { accessed = true; throw Error('private getter'); }});
  assert.equal(projectCustomerAnswer(accessor).status, 'fallback');
  assert.equal(accessed, false);
});
test('custom prototypes, symbols and throwing proxies fail closed', () => {
  for (const input of [Object.assign(Object.create({secret: true}), request()), {...request(), [Symbol('private')]: 1}, new Proxy({}, {ownKeys() { throw Error('no'); }})]) {
    assert.equal(projectCustomerAnswer(input).status, 'fallback');
  }
  assert.equal(projectCustomerAnswer(Object.assign(Object.create(null), request())).status, 'approved');
});
test('public source and answers are immutable; requests remain unchanged', () => {
  const input = Object.freeze(request());
  const answer = projectCustomerAnswer(input);
  assert.ok(Object.isFrozen(answer));
  assert.ok(Object.isFrozen(CUSTOMER_PUBLIC.categories[0].label));
  assert.throws(() => { answer.text = 'unapproved'; }, TypeError);
  assert.throws(() => { CUSTOMER_PUBLIC.categories.push({id: 'new'}); }, TypeError);
  assert.equal(projectCustomerAnswer(input).text, answer.text);
});
test('road scope remains UAE-only with no default branch stop', () => {
  const text = approvedCustomerReply('route', 'en');
  assert.match(text, /road truck only/);
  assert.match(text, /Muscat/);
  assert.match(text, /within the UAE only/);
  assert.match(text, /no assumed intermediate stop/);
  assert.match(text, /not automatic loading or delivery points/);
});
test('approval and preview replies retain policy and label optional generated audio', () => {
  assert.match(approvedCustomerReply('assurance', 'en'), /confirms no certification/);
  assert.match(approvedCustomerReply('preview', 'en'), /AI-generated audio is labeled when available/);
  assert.match(approvedCustomerReply('preview', 'en'), /saves no inquiries/);
});

test('creating a speech controller does not inspect capabilities or autoplay', () => {
  let accessed = false;
  const synthesis = new Proxy({}, {get() { accessed = true; throw Error('access'); }});
  const controller = createCustomerSpeech({synthesis});
  controller.dispose();
  assert.equal(accessed, false);
});
test('speech requires explicit initiation and approved reply IDs', () => {
  const f = fixture();
  for (const userInitiated of [false, undefined, 'true', 1]) assert.equal(f.play({userInitiated}), 'not-initiated');
  for (const replyId of ['arbitrary text', '__proto__', 'toString', '', null]) assert.equal(f.play({replyId}), 'unapproved');
  assert.equal(f.play({language: 'fr'}), 'unapproved');
  assert.equal(f.calls.length, 0);
});
test('speech regenerates approved text and ignores caller text', () => {
  const f = fixture();
  assert.equal(f.play({text: 'PRIVATE-SENTINEL'}), 'playing');
  assert.equal(f.calls[0].text, approvedCustomerReply('route', 'en'));
  assert.equal(f.calls[0].voice, english);
  assert.equal(f.calls[0].lang, 'en-GB');
  assert.equal(f.cancels, 0);
});
test('Arabic uses matching local voice, never English or remote fallback', () => {
  const f = fixture([{lang: 'ar-AE', localService: false}, english, arabic]);
  assert.equal(f.play({language: 'ar'}), 'playing');
  assert.equal(f.calls[0].voice, arabic);
  assert.equal(f.calls[0].text, approvedCustomerReply('route', 'ar'));
});
test('absent, false, unknown and remote speech capability remains text-only', () => {
  assert.equal(createCustomerSpeech().speak({replyId: 'route', language: 'en', userInitiated: true}), 'unavailable');
  for (const voices of [[], [{lang: 'en-US', localService: false}], [{lang: 'en-US'}], [{lang: 'en-US', localService: 'true'}], [arabic], null]) {
    const f = fixture(voices);
    assert.equal(f.play(), 'unavailable');
    assert.equal(f.calls.length, 0);
  }
  for (const overrides of [{speaking: undefined}, {pending: null}, {paused: undefined}, {speak: false}, {getVoices: false}, {cancel: false}]) {
    assert.equal(fixture([english], overrides).play(), 'unavailable');
  }
});
test('voice language matching is exact by primary subtag and fail closed', () => {
  for (const lang of ['english', 'en_US', 'en-US<script>', '', 'fr-FR']) assert.equal(selectLocalCustomerVoice([{lang, localService: true}], 'en'), null);
  assert.equal(selectLocalCustomerVoice([{lang: 'EN-us', localService: true}], 'en').lang, 'EN-us');
  assert.equal(selectLocalCustomerVoice([english], 'en-US'), null);
});
test('busy or paused global queues are not canceled or appended to', () => {
  for (const key of ['speaking', 'pending', 'paused']) {
    const f = fixture([english], {[key]: true});
    assert.equal(f.play(), 'busy');
    f.controller.stop(); f.controller.dispose();
    assert.equal(f.calls.length, 0);
    assert.equal(f.cancels, 0);
  }
});
test('repeat clicks cannot queue replies; stop cancels owned playback once', () => {
  const f = fixture();
  f.play();
  assert.equal(f.play(), 'busy');
  assert.equal(f.calls.length, 1);
  assert.equal(f.controller.stop(), 'stopped');
  assert.equal(f.controller.stop(), 'idle');
  assert.equal(f.cancels, 1);
  assert.equal(f.calls[0].onend, null);
  assert.equal(f.calls[0].onerror, null);
});
test('completion and error events restore text-only readiness', () => {
  const f = fixture();
  f.play(); f.calls[0].onend();
  assert.equal(f.statuses.at(-1), 'ended');
  f.play(); f.calls[1].onerror({error: 'network'});
  assert.equal(f.statuses.at(-1), 'unavailable');
  assert.equal(f.calls.length, 2); // No automatic retry or remote fallback.
  f.controller.dispose();
  assert.equal(f.cancels, 0);
});
test('empty asynchronous voice lists require another explicit click', () => {
  const f = fixture([]);
  assert.equal(f.play(), 'unavailable');
  f.synthesis.getVoices = () => [english];
  assert.equal(f.calls.length, 0);
  assert.equal(f.play({userInitiated: false}), 'not-initiated');
  assert.equal(f.play(), 'playing');
});
test('throwing APIs, constructors and rejected voice setters fail gracefully', () => {
  for (const overrides of [{getVoices() { throw Error('blocked'); }}, {speak() { throw Error('blocked'); }}]) assert.equal(fixture([english], overrides).play(), 'unavailable');
  for (const Utterance of [false, class { constructor() { throw Error('unsupported'); } }, class { constructor(text) { this.text = text; } set voice(value) {} get voice() { return null; } }]) {
    const f = fixture();
    const controller = createCustomerSpeech({synthesis: f.synthesis, Utterance});
    assert.equal(controller.speak({replyId: 'route', language: 'en', userInitiated: true}), 'unavailable');
    assert.equal(f.calls.length, 0);
  }
});
test('disposal cancels only owned playback and rejects future speech', () => {
  const f = fixture();
  f.play(); const staleEnd = f.calls[0].onend;
  f.controller.dispose(); staleEnd(); f.controller.dispose();
  assert.equal(f.cancels, 1);
  assert.equal(f.play(), 'not-initiated');
  assert.equal(f.calls.length, 1);
  assert.equal(f.statuses.at(-1), 'playing'); // No notifications after disposal.
});
test('public contract and speech module are isolated from owner, network and storage', async () => {
  for (const [name, allowed] of [['customer-contract.mjs',['./feed-scope.mjs', './feed-manufacturers.mjs']], ['customer-speech.mjs',['./customer-contract.mjs']], ['feed-scope.mjs',[]]]) {
    const source = await readFile(new URL(name, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /\b(?:fetch|XMLHttpRequest|WebSocket|localStorage|sessionStorage|indexedDB|getUserMedia|SpeechRecognition)\b/);
    const imports = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map(match => match[1]);
    assert.deepEqual(imports, allowed);
  }
});

// Compile JSX in memory only: no build, dist output, cache, app wiring or server.
const componentUrl = new URL('../src/customer-help.jsx', import.meta.url);
const jsx = await readFile(componentUrl, 'utf8');
const compiled = await transformWithEsbuild(jsx, fileURLToPath(componentUrl), {loader: 'jsx', jsx: 'transform'});
const moduleCode = compiled.code
  .replace(/from ["']react["']/g, `from ${JSON.stringify(import.meta.resolve('react'))}`)
  .replace(/from ["']\.\.\/integration\/customer-contract\.mjs["']/g, `from ${JSON.stringify(new URL('customer-contract.mjs', import.meta.url).href)}`)
  .replace(/from ["']\.\.\/integration\/customer-speech\.mjs["']/g, `from ${JSON.stringify(new URL('customer-speech.mjs', import.meta.url).href)}`)
  .replace(/from ["']\.\.\/integration\/customer-questions\.mjs["']/g, `from ${JSON.stringify(new URL('customer-questions.mjs', import.meta.url).href)}`)
  .replace(/from ["']\.\.\/integration\/company-contact\.mjs["']/g, `from ${JSON.stringify(new URL('company-contact.mjs', import.meta.url).href)}`)
  .replace(/from ["']\.\.\/integration\/customer-baked-voice\.mjs["']/g, `from ${JSON.stringify(new URL('customer-baked-voice.mjs', import.meta.url).href)}`)
  .replace(/import approvedVoiceManifest from ["']\.\/approved-voice-manifest\.json["'];?/g, 'const approvedVoiceManifest = {ar: {}, en: {}};')
  .replace(/import ["']\.\/customer-help\.css["'];?/g, '');
const {CustomerHelp} = await import(`data:text/javascript;base64,${Buffer.from(moduleCode).toString('base64')}`);

test('English component renders approved source, named controls and no voice opt-in by default', () => {
  const html = renderToStaticMarkup(React.createElement(CustomerHelp));
  assert.match(html, /lang="en" dir="ltr"/);
  assert.match(html, /aria-labelledby=/);
  assert.match(html, /aria-pressed="true"/);
  assert.match(html, /aria-live="polite"/);
  assert.match(html, /Voice playback is not enabled/);
  assert.ok(!html.includes('Try reading this reply'));
  assert.ok(html.includes(projectCustomerAnswer(request()).text));
});
test('Arabic component and speech option remain accessible without autoplay', () => {
  const html = renderToStaticMarkup(React.createElement(CustomerHelp, {lang: 'ar', enableSpeech: true}));
  assert.match(html, /lang="ar" dir="rtl"/);
  assert.match(html, /جرّب قراءة الرد/);
  assert.match(html, /aria-describedby=/);
  assert.match(html, /disabled=""[^>]*>إيقاف القراءة/);
  assert.ok(html.includes(projectCustomerAnswer(request({language: 'ar'})).text));
});
test('unsupported component props fail closed without leaking input', () => {
  const html = renderToStaticMarkup(React.createElement(CustomerHelp, {lang: false, currency: 'PRIVATE-SENTINEL', enableSpeech: 'true', onRequestQuote: false}));
  assert.match(html, /lang="en" dir="ltr"/);
  assert.ok(!html.includes('PRIVATE-SENTINEL'));
  assert.ok(html.includes(approvedCustomerReply('fallback', 'en')));
  assert.ok(!html.includes('Open inquiry preview'));
  assert.ok(!html.includes('Try reading this reply'));
});
test('component has only local imports, a trusted click gate, and scoped CSS', async () => {
  assert.doesNotMatch(jsx, /\b(?:fetch|XMLHttpRequest|WebSocket|localStorage|sessionStorage|getUserMedia|SpeechRecognition|dangerouslySetInnerHTML)\b/);
  assert.match(jsx, /event\.isTrusted !== true/);
  assert.match(jsx, /enableSpeech === true/);
  assert.match(jsx, /projectCustomerAnswer/);
  assert.match(jsx, /speech\.current\.speak\(\{replyId: answer\.replyId/);
  const css = await readFile(new URL('../src/customer-help.css', import.meta.url), 'utf8');
  assert.doesNotMatch(css, /(?:^|\n)(?:html|body|:root|\.gx-|\.owner)/);
});

test('free-form controls disclose local FAQ limits and manual-only handoff', () => {
  const html = renderToStaticMarkup(React.createElement(CustomerHelp));
  assert.match(html, /Your question about feed and sourcing/);
  assert.match(html, /<textarea[^>]*maxLength="1000"/);
  assert.match(html, /Show answer/);
  assert.match(html, /not live chat or an AI model/);
  assert.match(html, /Questions are neither saved nor sent/);
  assert.match(html, /No configured WhatsApp link|Open WhatsApp to request a quote/);
  if (html.includes('Open WhatsApp to request a quote')) {
    assert.match(html, /href="https:\/\/(?:wa\.me|api\.whatsapp\.com)\//);
    assert.match(html, /rel="noopener noreferrer"/);
    assert.match(html, /your typed question here is not transferred/);
  }
  assert.doesNotMatch(html, /<form[^>]*action=/);
});

test('matching baked assets expose optional bilingual controls and authorized AI voice disclosure', async () => {
  const manifest = Object.fromEntries(['ar', 'en'].map(language => [language, {categories: {
    path: `/media/assistant-voice/${language}-categories.mp3`, text: approvedCustomerReply('categories', language),
  }}]));
  const code = moduleCode.replace('const approvedVoiceManifest = {ar: {}, en: {}};', `const approvedVoiceManifest = ${JSON.stringify(manifest)};`);
  const {CustomerHelp: BakedHelp} = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
  for (const lang of ['ar', 'en']) {
    const html = renderToStaticMarkup(React.createElement(BakedHelp, {lang, enableSpeech: true}));
    assert.ok(html.includes(lang === 'ar' ? 'استمع إلى الرد · اختياري' : 'Listen to this reply · Optional'));
    assert.ok(html.includes(lang === 'ar' ? 'صوت مولّد بالذكاء الاصطناعي' : 'AI-generated audio using an authorized clone'));
    assert.doesNotMatch(html, /<audio|autoplay|preload=/);
    assert.match(html, /aria-describedby=/);
    assert.match(html, /disabled=""[^>]*>(?:Stop playback|إيقاف القراءة)/);
  }
  const disabled = renderToStaticMarkup(React.createElement(BakedHelp, {enableSpeech: false}));
  assert.ok(!disabled.includes('Listen to this reply'));
  assert.ok(!disabled.includes('AI-generated audio using an authorized clone'));
});

test('stale baked manifest text does not expose generated-voice controls or disclosure', async () => {
  const manifest = {ar: {}, en: {categories: {path: '/media/assistant-voice/en-categories.mp3', text: 'stale unapproved copy'}}};
  const code = moduleCode.replace('const approvedVoiceManifest = {ar: {}, en: {}};', `const approvedVoiceManifest = ${JSON.stringify(manifest)};`);
  const {CustomerHelp: StaleHelp} = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
  const html = renderToStaticMarkup(React.createElement(StaleHelp, {enableSpeech: true}));
  assert.match(html, /Try reading this reply/);
  assert.ok(!html.includes('AI-generated audio using an authorized clone'));
  assert.ok(!html.includes('stale unapproved copy'));
});
