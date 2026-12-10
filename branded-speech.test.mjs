import test from 'node:test';
import assert from 'node:assert/strict';
import {createBrandedSpeech, BRANDED_SPEECH_DISCLOSURE} from './branded-speech.mjs';

// All transports are mocks. These tests never call a provider, use credentials,
// inspect voice samples or read attachments. Run: node --test integration/branded-speech.test.mjs
const text = Object.freeze({route: {en: 'Delivery is by road truck within the UAE only.', ar: 'التسليم بري بالشاحنات داخل الإمارات فقط.'},
  quote: {en: 'Prices require a private quote.', ar: 'الأسعار بعرض سعر خاص.'}});
const approvedAnswer = (id, language) => text[id]?.[language] ?? null;
const mp3 = () => new Uint8Array([73, 68, 51, 4, 0, 0, 0, 0, 0, 0, 255, 251]);
const response = (bytes = mp3(), type = 'audio/mpeg', status = 200, headers = {}) =>
  new Response(bytes, {status, headers: {'content-type': type, ...headers}});
const consent = () => ({samplesToElevenLabs: true, synthesisToProvider: true, voiceOwnership: true});
const enabledConfig = extra => ({enabled: true, ownerConsent: consent(), voiceId: 'owned_voice_test', ...extra});
const input = (answerId = 'route', language = 'en') => ({answerId, language, userInitiated: true});
function fixture(extra = {}) {
  const requests = [];
  const service = createBrandedSpeech({approvedAnswer,
    transport: async request => {requests.push(request); return response();},
    ...extra, config: enabledConfig(extra.config)});
  return {service, requests};
}

 test('default construction stays hidden and has no ambient fetch or resolver calls', async () => {
  let calls = 0;
  const service = createBrandedSpeech({approvedAnswer,
    resolveAnswer: () => {calls++; throw new Error('unexpected');},
    transport: () => {calls++; throw new Error('unexpected');}});
  assert.equal(service.capabilities().visible, false);
  assert.deepEqual(service.capabilities().languages, []);
  assert.equal((await service.synthesize(input())).status, 'disabled');
  assert.equal(calls, 0);
});

for (const field of ['samplesToElevenLabs', 'synthesisToProvider', 'voiceOwnership']) {
  test(`missing explicit ${field} consent disables route`, async () => {
    const ownerConsent = consent(); delete ownerConsent[field];
    const {service, requests} = fixture({config: {ownerConsent}});
    assert.equal(service.capabilities().visible, false);
    assert.equal((await service.synthesize(input())).reason, 'disabled');
    assert.equal(requests.length, 0);
  });
}

test('owned configured voice and injected transport are required', async () => {
  for (const voiceId of [undefined, '', '../evil', 'a?x=y']) {
    const {service, requests} = fixture({config: {voiceId}});
    assert.equal(service.capabilities().visible, false);
    assert.equal((await service.synthesize(input())).status, 'disabled');
    assert.equal(requests.length, 0);
  }
  const service = createBrandedSpeech({approvedAnswer, config: enabledConfig()});
  assert.equal(service.capabilities().visible, false);
});

test('canonical ID produces exact fixed ElevenLabs-ready request without credentials', async () => {
  const {service, requests} = fixture();
  const result = await service.synthesize(input());
  assert.equal(result.status, 'ready');
  assert.equal(result.aiGenerated, true);
  assert.equal(result.disclosure, BRANDED_SPEECH_DISCLOSURE.en);
  assert.equal(result.volume, 0.7);
  assert.equal(result.contentType, 'audio/mpeg');
  assert.deepEqual(result.audio, mp3());
  assert.equal(requests.length, 1);
  const request = requests[0];
  assert.equal(request.url, 'https://api.elevenlabs.io/v1/text-to-speech/owned_voice_test?output_format=mp3_44100_128');
  assert.deepEqual(JSON.parse(request.body), {text: text.route.en, model_id: 'eleven_multilingual_v2'});
  assert.deepEqual(Object.keys(request.headers).sort(), ['Accept', 'Content-Type']);
  assert.equal(request.redirect, 'error');
  assert.equal(request.method, 'POST');
  assert.ok(request.signal instanceof AbortSignal);
  assert.equal('language_code' in JSON.parse(request.body), false);
});

test('bounded local query resolves to canonical answer and never goes to provider', async () => {
  const query = 'VISITOR SECRET: where do you deliver?';
  const seen = [];
  const {service, requests} = fixture({resolveAnswer: request => {
    seen.push(request);
    return {status: 'approved', replyId: 'route', language: request.language, text: text.route[request.language]};
  }});
  assert.equal((await service.synthesize({query, language: 'en', userInitiated: true})).status, 'ready');
  assert.deepEqual(seen, [{query, language: 'en'}]);
  assert.ok(!JSON.stringify(requests).includes('VISITOR SECRET'));
  assert.equal(JSON.parse(requests[0].body).text, text.route.en);
});

test('untrusted or echoed resolver output fails canonical equality check', async () => {
  for (const bad of [
    {status: 'approved', replyId: 'route', language: 'en', text: 'raw visitor text'},
    {status: 'approved', replyId: 'missing', language: 'en', text: text.route.en},
    {status: 'approved', replyId: 'route', language: 'ar', text: text.route.en},
    {status: 'fallback', replyId: 'route', language: 'en', text: text.route.en},
    null,
  ]) {
    const {service, requests} = fixture({resolveAnswer: () => bad});
    assert.equal((await service.synthesize({query: 'raw visitor text', language: 'en', userInitiated: true})).reason, 'unapproved');
    assert.equal(requests.length, 0);
  }
});

test('query without resolver and unknown canonical IDs do not synthesize', async () => {
  const {service, requests} = fixture();
  assert.equal((await service.synthesize({query: 'delivery?', language: 'en', userInitiated: true})).reason, 'unapproved');
  assert.equal((await service.synthesize(input('unknown'))).reason, 'unapproved');
  assert.equal(requests.length, 0);
});

test('strict visitor schema rejects text, endpoints, arbitrary settings, accessors and oversized queries', async () => {
  const {service, requests} = fixture({resolveAnswer: () => {throw new Error('must not resolve');}});
  let getterCalls = 0;
  const accessor = {language: 'en', userInitiated: true};
  Object.defineProperty(accessor, 'answerId', {enumerable: true, get() {getterCalls++; return 'route';}});
  const invalid = [null, [], 'route', {...input(), text: 'say anything'}, {...input(), endpoint: 'https://evil.test'},
    {...input(), voiceId: 'evil'}, {...input(), volume: 1}, {...input(), query: 'delivery?'},
    {language: 'en', userInitiated: true}, {...input(), language: 'fr'}, {...input(), language: 'en-US'},
    {...input(), userInitiated: false}, {...input(), answerId: '../../evil'}, accessor,
    Object.assign(Object.create({unexpected: true}), input()), {...input(), [Symbol('secret')]: 'secret'},
    {query: 'x'.repeat(513), language: 'en', userInitiated: true},
    {query: '\u0000', language: 'en', userInitiated: true}, {query: '   ', language: 'en', userInitiated: true}];
  for (const value of invalid) assert.equal((await service.synthesize(value)).reason, 'invalid-request');
  assert.equal(getterCalls, 0);
  assert.equal(requests.length, 0);
});

test('separate language voices and shared voice are supported without visitor voice control', async () => {
  const {service, requests} = fixture({config: {voiceId: undefined, voiceIds: {ar: 'arabic_owned', en: 'english_owned'}, volume: 0.4}});
  assert.deepEqual(service.capabilities().languages, ['ar', 'en']);
  const result = await service.synthesize(input('route', 'ar'));
  assert.equal(result.disclosure, BRANDED_SPEECH_DISCLOSURE.ar);
  assert.equal(result.volume, 0.4);
  assert.ok(requests[0].url.includes('/arabic_owned?'));
  assert.equal(JSON.parse(requests[0].body).text, text.route.ar);
  await service.synthesize(input('route', 'en'));
  assert.ok(requests[1].url.includes('/english_owned?'));
  const partial = fixture({config: {voiceId: undefined, voiceIds: {en: 'english_owned'}}}).service;
  assert.deepEqual(partial.capabilities().languages, ['en']);
  assert.equal((await partial.synthesize(input('route', 'ar'))).status, 'disabled');
});

test('custom provider uses only fixed owner HTTPS endpoint and canonical body', async () => {
  const {service, requests} = fixture({config: {provider: 'custom', endpoint: 'https://speech.example.test/synthesize'}});
  assert.equal((await service.synthesize(input('route', 'ar'))).status, 'ready');
  assert.equal(requests[0].url, 'https://speech.example.test/synthesize');
  assert.deepEqual(JSON.parse(requests[0].body), {text: text.route.ar, language: 'ar', voice_id: 'owned_voice_test'});
  for (const endpoint of ['http://evil.test', 'https://user:password@evil.test/', 'https://evil.test/?text=x', 'https://evil.test/#secret', '/relative']) {
    assert.equal(fixture({config: {provider: 'custom', endpoint}}).service.capabilities().visible, false);
  }
});

test('bad, negative or unbounded config fails closed', () => {
  for (const config of [{timeoutMs: Infinity}, {maxConcurrent: 3}, {maxCacheEntries: 0},
    {maxResponseBytes: -1}, {maxTextChars: NaN}, {maxRequestsPerWindow: 1.5}, {volume: 1.1},
    {volume: -0.1}, {volume: NaN}, {provider: 'unknown'}]) {
    assert.equal(fixture({config}).service.capabilities().visible, false);
  }
});

test('canonical text must be finite and resolver exceptions are silent fallback', async () => {
  for (const value of [null, '', ' ', 'x'.repeat(2001), {text: 'hello'}]) {
    const {service, requests} = fixture({approvedAnswer: () => value});
    assert.equal((await service.synthesize(input())).reason, 'unapproved');
    assert.equal(requests.length, 0);
  }
  const {service, requests} = fixture({resolveAnswer: () => {throw new Error('private diagnostic');}});
  const result = await service.synthesize({query: 'delivery?', language: 'en', userInitiated: true});
  assert.equal(result.reason, 'unavailable');
  assert.ok(!JSON.stringify(result).includes('private'));
  assert.equal(requests.length, 0);
});

test('cache hits are bounded, copied, TTL checked and canonical changes invalidate key', async () => {
  let time = 0, currentText = text.route.en;
  const {service, requests} = fixture({now: () => time, approvedAnswer: () => currentText,
    config: {cacheTtlMs: 10, maxCacheEntries: 2}});
  const first = await service.synthesize(input());
  first.audio[0] = 0;
  const hit = await service.synthesize(input());
  assert.equal(hit.cache, 'hit');
  assert.equal(hit.audio[0], 73);
  assert.equal(requests.length, 1);
  currentText = 'New canonical delivery statement.';
  assert.equal((await service.synthesize(input())).cache, 'miss');
  assert.equal(requests.length, 2);
  time = 11;
  assert.equal((await service.synthesize(input())).cache, 'miss');
  assert.equal(requests.length, 3);
});

test('entry and byte cache limits evict and cannot bypass provider volume cap', async () => {
  const {service, requests} = fixture({config: {maxCacheEntries: 1, maxCacheBytes: mp3().length}});
  await service.synthesize(input('route'));
  await service.synthesize(input('quote'));
  assert.equal((await service.synthesize(input('route'))).cache, 'miss');
  assert.equal(requests.length, 3);
  const noCache = fixture({config: {maxCacheBytes: 1, maxTotalProviderCalls: 1}});
  await noCache.service.synthesize(input());
  assert.equal((await noCache.service.synthesize(input())).reason, 'volume-limited');
  assert.equal(noCache.requests.length, 1);
});

test('request limits include cache hits, provider window resets but lifetime does not', async () => {
  let time = 0;
  const a = fixture({now: () => time, config: {maxRequestsPerWindow: 1, windowMs: 10}});
  await a.service.synthesize(input());
  assert.equal((await a.service.synthesize(input())).reason, 'rate-limited');
  time = 10;
  assert.equal((await a.service.synthesize(input())).cache, 'hit');
  const b = fixture({now: () => time, config: {maxProviderCallsPerWindow: 1, windowMs: 10, maxTotalProviderCalls: 2, maxCacheBytes: 1}});
  await b.service.synthesize(input());
  assert.equal((await b.service.synthesize(input('quote'))).reason, 'volume-limited');
  time = 20;
  await b.service.synthesize(input('quote'));
  time = 30;
  assert.equal((await b.service.synthesize(input())).reason, 'volume-limited');
  assert.equal(b.requests.length, 2);
});

test('character budgets and failed calls consume provider reservations; no retries', async () => {
  const a = fixture({config: {maxProviderCharsPerWindow: 1}});
  assert.equal((await a.service.synthesize(input())).reason, 'volume-limited');
  assert.equal(a.requests.length, 0);
  let calls = 0;
  const b = fixture({transport: () => {calls++; throw new Error('secret API failure');}, config: {maxProviderCallsPerWindow: 1}});
  assert.equal((await b.service.synthesize(input())).reason, 'unavailable');
  assert.equal((await b.service.synthesize(input())).reason, 'volume-limited');
  assert.equal(calls, 1);
});

test('status, MIME, signature and declared or streamed size are enforced', async () => {
  const badResponses = [
    () => response(mp3(), 'application/json'), () => response(mp3(), 'audio/mpeg', 500),
    () => response(new TextEncoder().encode('<html>error</html>')),
    () => response(new Uint8Array()), () => response(mp3(), 'audio/mpeg', 200, {'content-length': '99999'}),
    () => response(mp3(), 'audio/mpeg', 200, {'content-length': 'unknown'}),
    () => response(new Uint8Array(21)),
    () => new Response(new ReadableStream({start(controller) {
      controller.enqueue(mp3()); controller.enqueue(mp3()); controller.close();
    }}), {headers: {'content-type': 'audio/mpeg'}}),
    () => ({status: 200, headers: {'content-type': 'audio/mpeg'}, body: mp3()}),
  ];
  for (const make of badResponses) {
    let calls = 0;
    const {service} = fixture({transport: () => {calls++; return make();}, config: {maxResponseBytes: 20}});
    assert.equal((await service.synthesize(input())).reason, 'unavailable');
    assert.equal(calls, 1);
  }
  const good = fixture({transport: () => response(mp3(), 'Audio/MPEG; charset=binary')});
  assert.equal((await good.service.synthesize(input())).status, 'ready');
});

test('timeout aborts and keeps hung provider slot occupied until actual settlement', async () => {
  let settle, signal, calls = 0;
  const {service} = fixture({transport: request => {
    calls++; signal = request.signal;
    return new Promise(resolve => {settle = resolve;});
  }, config: {timeoutMs: 10, maxConcurrent: 1}});
  assert.equal((await service.synthesize(input())).reason, 'timeout');
  assert.equal(signal.aborted, true);
  assert.equal((await service.synthesize(input('quote'))).reason, 'busy');
  assert.equal(calls, 1);
  settle(response());
  await new Promise(resolve => setImmediate(resolve));
  service.dispose();
});

test('slow resolver consumes concurrency; after timeout its late result never invokes transport', async () => {
  let settle;
  const {service, requests} = fixture({resolveAnswer: () => new Promise(resolve => {settle = resolve;}),
    config: {timeoutMs: 10, maxConcurrent: 1}});
  assert.equal((await service.synthesize({query: 'delivery?', language: 'en', userInitiated: true})).reason, 'timeout');
  assert.equal((await service.synthesize(input())).reason, 'busy');
  settle({status: 'approved', replyId: 'route', text: text.route.en, language: 'en'});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.length, 0);
  assert.equal((await service.synthesize(input())).status, 'ready');
});

test('stream timeout cancels reader without caching partial audio', async () => {
  let canceled = 0, calls = 0;
  const {service} = fixture({transport: () => {
    calls++;
    return new Response(new ReadableStream({start(controller) {controller.enqueue(mp3());},
      cancel() {canceled++;}}), {headers: {'content-type': 'audio/mpeg'}});
  }, config: {timeoutMs: 10}});
  assert.equal((await service.synthesize(input())).reason, 'timeout');
  assert.equal(canceled, 1);
  assert.equal((await service.synthesize(input())).reason, 'timeout');
  assert.equal(calls, 2);
});

test('concurrency is bounded and dispose revokes visibility, clears cache and aborts jobs', async () => {
  let settle, signal;
  const {service} = fixture({transport: request => {
    signal = request.signal;
    return new Promise(resolve => {settle = resolve;});
  }, config: {maxConcurrent: 1, timeoutMs: 100}});
  const pending = service.synthesize(input());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await service.synthesize(input('quote'))).reason, 'busy');
  service.dispose();
  assert.equal(service.capabilities().visible, false);
  assert.equal(signal.aborted, true);
  assert.equal((await service.synthesize(input())).status, 'disabled');
  settle(response());
  assert.equal((await pending).reason, 'unavailable');
});

test('configuration mutation does not enable or change a constructed instance', async () => {
  const config = enabledConfig();
  const requests = [];
  const service = createBrandedSpeech({approvedAnswer, config, transport: request => {requests.push(request); return response();}});
  config.voiceId = 'attacker'; config.ownerConsent.synthesisToProvider = false; config.volume = 1;
  assert.equal((await service.synthesize(input())).volume, 0.7);
  assert.ok(requests[0].url.includes('/owned_voice_test?'));
  const disabledConfig = {...enabledConfig(), enabled: false};
  const disabled = createBrandedSpeech({approvedAnswer, transport: () => response(), config: disabledConfig});
  disabledConfig.enabled = true;
  assert.equal(disabled.capabilities().visible, false);
});
