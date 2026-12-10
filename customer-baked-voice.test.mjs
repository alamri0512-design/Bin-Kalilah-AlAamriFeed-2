import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {approvedCustomerReply, CUSTOMER_PUBLIC} from './customer-contract.mjs';
import {VERIFIED_MANUFACTURERS} from './feed-manufacturers.mjs';
import {approvedVoiceParts, createBakedCustomerVoice} from './customer-baked-voice.mjs';

const entry = (id, language = 'en') => ({path: `/media/assistant-voice/${language}-${id.replace(':', '-')}.mp3`, text: approvedCustomerReply(id, language)});
const manifestFor = (ids, language = 'en') => ({ar: {}, en: {}, [language]: Object.fromEntries(ids.map(id => [id, entry(id, language)]))});
function fixture(manifest = manifestFor(['route', 'quote'])) {
  const media = [], statuses = [];
  class Audio {
    constructor() { this.pauses = 0; this.loads = 0; media.push(this); }
    play() { this.promise = new Promise((resolve, reject) => { this.resolve = resolve; this.reject = reject; }); return this.promise; }
    pause() { this.pauses++; this.onpause?.(); }
    removeAttribute(key) { if (key === 'src') this.src = ''; }
    load() { this.loads++; }
  }
  const controller = createBakedCustomerVoice({manifest, Audio, onStatus: status => statuses.push(status)});
  const play = (extra = {}) => controller.speak({replyId: 'route', language: 'en', userInitiated: true, ...extra});
  return {manifest, media, statuses, controller, play};
}

test('checked-in manifest has only bilingual canonical base entries', async () => {
  const manifest = JSON.parse(await readFile(new URL('../src/approved-voice-manifest.json', import.meta.url), 'utf8'));
  assert.deepEqual(Object.keys(manifest).sort(), ['ar', 'en']);
  for (const language of ['ar', 'en']) for (const id of Object.keys(manifest[language])) {
    assert.ok(!id.startsWith('faq:'));
    assert.ok(approvedVoiceParts(manifest, id, language));
  }
  assert.equal(approvedVoiceParts({ar: {}, en: {}}, 'route', 'en'), null);
});
test('all base replies, categories, six manufacturers and fallback validate bilingual exact text', () => {
  const ids = [...CUSTOMER_PUBLIC.topics.map(topic => topic.id), ...CUSTOMER_PUBLIC.categories.map(category => `category:${category.id}`), ...VERIFIED_MANUFACTURERS.map(item => `manufacturer:${item.id}`), 'fallback'];
  for (const language of ['ar', 'en']) for (const id of ids) {
    const manifest = manifestFor([id], language);
    assert.equal(approvedVoiceParts(manifest, id, language)[0].text, approvedCustomerReply(id, language));
    manifest[language][id].text += ' ';
    assert.equal(approvedVoiceParts(manifest, id, language), null);
  }
});
test('composite requires every exact part in canonical order, not a composite asset', () => {
  const manifest = manifestFor(['route', 'quote']);
  const id = 'faq:route+quote';
  assert.deepEqual(approvedVoiceParts(manifest, id, 'en').map(part => part.replyId), ['route', 'quote']);
  assert.equal(approvedVoiceParts(manifest, id, 'en').map(part => part.text).join('\n\n'), approvedCustomerReply(id, 'en'));
  assert.equal(approvedVoiceParts(manifest, id, 'en', 'visitor text'), null);
  delete manifest.en.quote;
  manifest.en[id] = entry('route');
  assert.equal(approvedVoiceParts(manifest, id, 'en'), null);
  for (const invalid of ['faq:route+route', 'faq:route+fallback', 'faq:route+unknown', 'unknown', '__proto__']) assert.equal(approvedVoiceParts(manifest, invalid, 'en'), null);
});
test('paths reject remote URLs, traversal, separators, query, fragment and encoded filenames', () => {
  for (const path of ['https://vendor.test/a.mp3', '//vendor.test/a.mp3', '/media/assistant-voice/../a.mp3', '/media/assistant-voice/a/b.mp3', '/media/assistant-voice/a.mp3?q=x', '/media/assistant-voice/a.mp3#x', '/media/assistant-voice/%61.mp3', '/media/assistant-voice/a.wav']) {
    const manifest = manifestFor(['route']); manifest.en.route.path = path;
    assert.equal(approvedVoiceParts(manifest, 'route', 'en'), null);
  }
  let reads = 0;
  const manifest = {en: {get route() { reads++; return entry('route'); }}};
  assert.equal(approvedVoiceParts(manifest, 'route', 'en'), null);
  assert.equal(reads, 0);
});
test('construction, untrusted initiation and incomplete manifests do not construct or preload audio', () => {
  const f = fixture();
  assert.equal(f.media.length, 0);
  for (const userInitiated of [false, undefined, 'true', 1]) assert.equal(f.play({userInitiated}), 'not-initiated');
  assert.equal(f.play({replyId: 'unknown'}), 'unapproved');
  assert.equal(f.play({replyId: 'faq:route+availability'}), 'unapproved');
  assert.equal(f.media.length, 0);
  f.controller.dispose();
});
test('composite plays only one part at a time and finishes in contract order', async () => {
  const f = fixture();
  f.play({replyId: 'faq:route+quote'});
  assert.equal(f.media.length, 1);
  assert.equal(f.media[0].preload, 'none');
  assert.equal(f.media[0].volume, 0.7);
  assert.equal(f.media[0].src, entry('route').path);
  f.media[0].onplaying();
  assert.equal(f.statuses.at(-1), 'playing');
  assert.equal(f.play(), 'busy');
  const staleEnd = f.media[0].onended;
  f.media[0].onended();
  assert.equal(f.media.length, 2);
  assert.equal(f.media[1].src, entry('quote').path);
  staleEnd(); f.media[0].reject(Error('late rejection'));
  await Promise.resolve();
  assert.equal(f.media.length, 2);
  assert.equal(f.statuses.at(-1), 'loading');
  f.media[1].onended();
  assert.equal(f.statuses.at(-1), 'ended');
});
test('stop/dispose cancels loading or paused media and invalidates completion and promise races', async () => {
  for (const dispose of [false, true]) {
    const f = fixture(); f.play({replyId: 'faq:route+quote'});
    const first = f.media[0], ended = first.onended;
    first.onpause();
    assert.equal(f.statuses.at(-1), 'paused');
    if (dispose) f.controller.dispose(); else f.controller.stop();
    const status = f.statuses.at(-1);
    ended(); first.reject(Error('late'));
    await Promise.resolve();
    assert.equal(f.media.length, 1);
    assert.equal(first.pauses, 1);
    assert.equal(first.src, '');
    assert.equal(first.loads, 1);
    assert.equal(f.statuses.at(-1), status);
    if (dispose) assert.equal(f.play(), 'not-initiated');
  }
});
test('error or play rejection never plays next part or swaps voice; explicit retry is allowed', async () => {
  for (const reject of [false, true]) {
    const f = fixture(); f.play({replyId: 'faq:route+quote'});
    if (reject) f.media[0].reject(Error('blocked')); else f.media[0].onerror();
    await Promise.resolve();
    assert.equal(f.statuses.at(-1), 'unavailable');
    assert.equal(f.media.length, 1);
    assert.equal(f.media[0].src, '');
    assert.equal(f.play(), 'playing');
    assert.equal(f.media.length, 2);
    f.controller.dispose();
  }
});
test('canonical manifest mutation between parts aborts without new audio', () => {
  const f = fixture(); f.play({replyId: 'faq:route+quote'});
  f.manifest.en.quote.text = 'unapproved';
  f.media[0].onended();
  assert.equal(f.media.length, 1);
  assert.equal(f.statuses.at(-1), 'unavailable');
});
test('static module has no provider, storage, microphone or ambient network API', async () => {
  const source = await readFile(new URL('./customer-baked-voice.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /\b(?:fetch|XMLHttpRequest|WebSocket|localStorage|sessionStorage|indexedDB|getUserMedia|SpeechRecognition)\b/);
});
