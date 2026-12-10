/**
 * Optional SERVER-ONLY branded speech route. Importing/constructing does no I/O.
 * No SDK, fetch default, credentials, cloning, uploads, files or storage.
 * The host must NOT mount/expose this route or show branded controls unless
 * capabilities().visible is true. Never accept arbitrary text/URL/voice from a
 * visitor. Protect the route with same-origin/CSRF, request-body and rate limits.
 *
 * Integration after explicit owner permission only:
 *   createBrandedSpeech({ approvedAnswer: approvedCustomerReply,
 *     resolveAnswer: ({query, language}) => resolveCustomerQuestion(...),
 *     transport: authorizedServerTransport, config: {...} })
 * The resolver adapter MUST return {status:'approved', replyId, language, text}
 * from the deterministic public contract. If its actual signature differs, the
 * host supplies an adapter; nothing imports the assistant or server here.
 * Request: {answerId OR query, language:'ar'|'en', userInitiated:true} ONLY.
 * Response: ready with bounded audio bytes, or silent fallback metadata.
 * On fallback keep text and offer explicit local-device-only playback; never
 * retry remotely, auto-play, record a microphone or use a browser default voice.
 *
 * Owner config is immutable for this instance. To revoke consent call dispose
 * and remove the route/UI; create a fresh instance after any config change.
 * Consent is an explicit host assertion, NOT independently verified ownership.
 * This implementation has no way to upload samples, even when consented.
 *
 * Official documents consulted 2026-12-09 (documentation only; no API calls):
 * https://elevenlabs.io/docs/api-reference/text-to-speech/convert
 * POST /v1/text-to-speech/:voice_id?output_format=mp3_44100_128, text and
 * model_id=eleven_multilingual_v2; language_code is unsupported for this model.
 * https://elevenlabs.io/docs/overview/models
 * Multilingual v2 supports Arabic/English; pronunciation/quality untested here.
 * Provider retention is NOT zero by default; enterprise-only enable_logging=false
 * must not be promised. Samples and synthesis need owner consent separately.
 * This route only sends curated public text, never visitor queries or metadata.
 *
 * transport(request) must return a standard Web Response, honor signal and
 * redirect:'error', reject non-allowlisted destinations and add auth in its own
 * server-only closure after authorization. Do not expose it to the browser.
 * Custom-provider endpoint is a fixed owner-configured HTTPS synthesis URL;
 * owner is responsible for destination allowlisting and equivalent privacy.
 * Bounds are per instance/process, NOT a distributed billing/auth control.
 * Hung transports retain their concurrency slot; no retries. Limits bound calls
 * and characters, not currency cost; provider billing must be capped separately.
 */

export const BRANDED_SPEECH_DISCLOSURE = Object.freeze({
  en: 'Optional branded voice is AI-generated. It is not a live person speaking.',
  ar: 'الصوت المميز الاختياري مولّد بالذكاء الاصطناعي، وليس شخصًا يتحدث مباشرةً.',
});

const LIMITS = Object.freeze({
  maxInputChars: 512, maxTextChars: 2000, timeoutMs: 8000,
  maxResponseBytes: 2 * 1024 * 1024, maxConcurrent: 2,
  maxRequestsPerWindow: 30, maxProviderCallsPerWindow: 10,
  maxProviderCharsPerWindow: 12000, maxTotalProviderCalls: 100,
  windowMs: 60000, maxCacheEntries: 32, maxCacheBytes: 8 * 1024 * 1024,
  cacheTtlMs: 600000,
});
const ID = /^[A-Za-z0-9][A-Za-z0-9:_-]{0,79}$/;
const VOICE = /^[A-Za-z0-9_-]{1,128}$/;
const LANGUAGE = value => value === 'ar' || value === 'en';

// Reject accessors/unknown fields before reading any visitor values.
function dataRecord(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  try {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return null;
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const result = Object.create(null);
    for (const key of Reflect.ownKeys(descriptors)) {
      if (!keys.includes(key) || !Object.hasOwn(descriptors[key], 'value')) return null;
      result[key] = descriptors[key].value;
    }
    return result;
  } catch { return null; }
}

function fixedEndpoint(endpoint) {
  try {
    const url = new URL(endpoint);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return null;
    return url.href;
  } catch { return null; }
}

function audioSignature(bytes, type) {
  if (type === 'audio/mpeg') return bytes.length >= 3 &&
    ((bytes[0] === 73 && bytes[1] === 68 && bytes[2] === 51) ||
     (bytes[0] === 255 && (bytes[1] & 224) === 224));
  if (type === 'audio/wav') return bytes.length >= 12 &&
    String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF' &&
    String.fromCharCode(...bytes.subarray(8, 12)) === 'WAVE';
  if (type === 'audio/ogg') return bytes.length >= 4 &&
    String.fromCharCode(...bytes.subarray(0, 4)) === 'OggS';
  return false;
}

async function readAudio(response, signal, maxBytes, allowedTypes) {
  if (!(response instanceof Response)) throw new Error('response');
  const type = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  const length = response.headers.get('content-length');
  if (response.status !== 200 || !allowedTypes.includes(type) || !response.body ||
    (length !== null && (!/^\d+$/.test(length) || Number(length) > maxBytes))) {
    response.body?.cancel().catch(() => {});
    throw new Error('response');
  }
  const reader = response.body.getReader();
  const cancel = () => { reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, {once: true});
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      if (signal.aborted) throw new Error('aborted');
      const {done, value} = await reader.read();
      if (signal.aborted) throw new Error('aborted');
      if (done) break;
      if (!(value instanceof Uint8Array)) throw new Error('response');
      size += value.byteLength;
      if (size > maxBytes) throw new Error('response');
      chunks.push(value.slice());
    }
    const audio = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { audio.set(chunk, offset); offset += chunk.length; }
    if (!audioSignature(audio, type)) throw new Error('response');
    return {audio, contentType: type};
  } catch (error) {
    cancel();
    throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

export function createBrandedSpeech({approvedAnswer, resolveAnswer, transport, config = {}, now = Date.now} = {}) {
  const limits = {...LIMITS};
  // Bad settings fail closed; finite, capped values keep accidental config bounded.
  let validConfig = true;
  for (const key of Object.keys(LIMITS)) {
    if (config[key] !== undefined) {
      const value = config[key];
      if (!Number.isSafeInteger(value) || value < 1 || value > LIMITS[key]) validConfig = false;
      else limits[key] = value;
    }
  }
  const provider = config.provider ?? 'elevenlabs';
  const endpoint = provider === 'custom' ? fixedEndpoint(config.endpoint) : null;
  const voices = Object.freeze({ar: config.voiceIds?.ar ?? config.voiceId, en: config.voiceIds?.en ?? config.voiceId});
  const volume = config.volume ?? 0.7;
  if (!Number.isFinite(volume) || volume < 0 || volume > 1) validConfig = false;
  const consent = config.ownerConsent;
  const enabled = config.enabled === true && validConfig &&
    consent?.samplesToElevenLabs === true && consent?.synthesisToProvider === true &&
    consent?.voiceOwnership === true && ['elevenlabs', 'custom'].includes(provider) &&
    (provider !== 'custom' || !!endpoint) && typeof approvedAnswer === 'function' &&
    typeof transport === 'function';
  const languageEnabled = language => enabled && LANGUAGE(language) &&
    typeof voices[language] === 'string' && VOICE.test(voices[language]);
  let disposed = false;
  let windowStart = now();
  let requests = 0, calls = 0, chars = 0, totalCalls = 0;
  let cacheBytes = 0;
  const cache = new Map();
  const active = new Set();
  const visible = () => !disposed && (languageEnabled('ar') || languageEnabled('en'));
  const fallback = reason => Object.freeze({
    status: reason === 'disabled' ? 'disabled' : 'fallback', reason,
    visible: visible(), fallback: 'text-or-explicit-local-device-voice',
  });
  const capabilities = () => Object.freeze({
    visible: visible(), enabled: visible(), aiGenerated: true,
    languages: Object.freeze(['ar', 'en'].filter(lang => !disposed && languageEnabled(lang))),
    disclosure: BRANDED_SPEECH_DISCLOSURE, volume,
  });
  function rollWindow() {
    const time = now();
    if (time - windowStart >= limits.windowMs) {
      windowStart = time; requests = 0; calls = 0; chars = 0;
    }
    return time;
  }
  function evict(key) {
    const entry = cache.get(key);
    if (entry) { cacheBytes -= entry.audio.byteLength; cache.delete(key); }
  }
  function store(key, value) {
    if (value.audio.byteLength > limits.maxCacheBytes) return;
    for (const [oldKey, entry] of cache) if (now() - entry.created >= limits.cacheTtlMs) evict(oldKey);
    while (cache.size >= limits.maxCacheEntries || cacheBytes + value.audio.byteLength > limits.maxCacheBytes) {
      evict(cache.keys().next().value);
    }
    cache.set(key, {...value, audio: value.audio.slice(), created: now()});
    cacheBytes += value.audio.byteLength;
  }
  function ready(value, answerId, language, hit) {
    return Object.freeze({status: 'ready', visible: true, answerId, language,
      audio: value.audio.slice(), contentType: value.contentType, aiGenerated: true,
      disclosure: BRANDED_SPEECH_DISCLOSURE[language], volume, cache: hit ? 'hit' : 'miss'});
  }

  async function synthesize(input) {
    if (!visible()) return fallback('disabled');
    const request = dataRecord(input, ['answerId', 'query', 'language', 'userInitiated']);
    if (!request || request.userInitiated !== true || !LANGUAGE(request.language) ||
      (request.answerId === undefined) === (request.query === undefined)) return fallback('invalid-request');
    const {language, answerId, query} = request;
    if (!languageEnabled(language)) return fallback('disabled');
    if (answerId !== undefined && (typeof answerId !== 'string' || !ID.test(answerId))) return fallback('invalid-request');
    if (query !== undefined && (typeof query !== 'string' || !query.trim() ||
      query.length > limits.maxInputChars || /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u.test(query))) return fallback('invalid-request');
    rollWindow();
    if (requests >= limits.maxRequestsPerWindow) return fallback('rate-limited');
    requests++;
    if (active.size >= limits.maxConcurrent) return fallback('busy');
    const controller = new AbortController();
    active.add(controller);
    const task = (async () => {
      let id = answerId;
      let resolved;
      if (query !== undefined) {
        if (typeof resolveAnswer !== 'function') return fallback('unapproved');
        // Raw query is LOCAL ONLY: never included in provider body, URL or logs.
        resolved = await resolveAnswer(Object.freeze({query, language}));
        if (controller.signal.aborted || disposed) return fallback('unavailable');
        if (!resolved || resolved.status !== 'approved' || resolved.language !== language ||
          typeof resolved.replyId !== 'string' || !ID.test(resolved.replyId)) return fallback('unapproved');
        id = resolved.replyId;
      }
      // The canonical lookup is the trust root, not a sanitizer or visitor field.
      const text = await approvedAnswer(id, language);
      if (controller.signal.aborted || disposed) return fallback('unavailable');
      if (typeof text !== 'string' || !text.trim() || text.length > limits.maxTextChars ||
        (resolved && resolved.text !== text)) return fallback('unapproved');
      const key = JSON.stringify([provider, endpoint, voices[language], language, id, text]);
      const cached = cache.get(key);
      if (cached && now() - cached.created < limits.cacheTtlMs) {
        cache.delete(key); cache.set(key, cached);
        return ready(cached, id, language, true);
      }
      evict(key);
      rollWindow();
      if (calls >= limits.maxProviderCallsPerWindow || chars + text.length > limits.maxProviderCharsPerWindow ||
        totalCalls >= limits.maxTotalProviderCalls) return fallback('volume-limited');
      calls++; totalCalls++; chars += text.length; // Reserve BEFORE transport; failures still count.
      const url = provider === 'elevenlabs'
        ? `https://api.elevenlabs.io/v1/text-to-speech/${voices[language]}?output_format=mp3_44100_128`
        : endpoint;
      const body = provider === 'elevenlabs'
        ? {text, model_id: 'eleven_multilingual_v2'}
        : {text, language, voice_id: voices[language]};
      const response = await transport(Object.freeze({url, method: 'POST',
        headers: Object.freeze({'Content-Type': 'application/json', Accept: provider === 'elevenlabs' ? 'audio/mpeg' : 'audio/mpeg, audio/wav, audio/ogg'}),
        body: JSON.stringify(body), signal: controller.signal, redirect: 'error'}));
      if (controller.signal.aborted || disposed) {
        response?.body?.cancel().catch(() => {});
        return fallback('unavailable');
      }
      const audio = await readAudio(response, controller.signal, limits.maxResponseBytes,
        provider === 'elevenlabs' ? ['audio/mpeg'] : ['audio/mpeg', 'audio/wav', 'audio/ogg']);
      if (controller.signal.aborted || disposed) return fallback('unavailable');
      store(key, audio);
      return ready(audio, id, language, false);
    })().catch(() => fallback('unavailable')).finally(() => active.delete(controller));
    // No retries. A transport/resolver ignoring abort keeps its slot until settled,
    // so caller timeouts cannot create unlimited overlapping upstream calls.
    let timer;
    const timeout = new Promise(resolve => {
      timer = setTimeout(() => { controller.abort(); resolve(fallback('timeout')); }, limits.timeoutMs);
    });
    try { return await Promise.race([task, timeout]); }
    finally { clearTimeout(timer); }
  }
  function dispose() {
    disposed = true;
    for (const controller of active) controller.abort();
    cache.clear(); cacheBytes = 0;
  }
  return Object.freeze({capabilities, synthesize, dispose});
}
