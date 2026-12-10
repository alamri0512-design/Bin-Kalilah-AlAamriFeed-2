/**
 * Browser speech only, opt-in and canned replies only. No voice assets or I/O.
 * Consulted 2026-12-09:
 * https://webaudio.github.io/web-speech-api/#speechsynthesisvoice
 * https://developer.chrome.com/blog/web-apps-that-talk-introduction-to-the-speech-synthesis-api
 * localService=true identifies a local synthesizer; no flag means no playback.
 * Never leave utterance.voice null: the browser default may be a remote voice.
 * Empty/delayed voices require another user click, never an automatic retry.
 * cancel() is browser-global: integrate as the sole speech queue user while
 * this controller is active. It never cancels an idle/unowned queue.
 */
import {approvedCustomerReply, isCustomerLanguage} from './customer-contract.mjs';

export function selectLocalCustomerVoice(voices, language) {
  if (!isCustomerLanguage(language) || !Array.isArray(voices)) return null;
  try {
    return voices.find(voice => voice && voice.localService === true
      && typeof voice.lang === 'string'
      && /^(ar|en)(?:-[a-z0-9]{1,8})*$/i.test(voice.lang)
      && voice.lang.split('-')[0].toLowerCase() === language) ?? null;
  } catch { return null; }
}

/** No capability access or speech at creation. Call speak only in a click handler. */
export function createCustomerSpeech({synthesis, Utterance, onStatus} = {}) {
  let active = null;
  let disposed = false;
  const notify = status => {
    if (!disposed && typeof onStatus === 'function') {
      try { onStatus(status); } catch { /* Host callback must not enable fallback. */ }
    }
    return status;
  };
  function speak({replyId, language, userInitiated} = {}) {
    if (disposed || userInitiated !== true) return notify('not-initiated');
    const text = approvedCustomerReply(replyId, language);
    if (!text) return notify('unapproved');
    if (active) return notify('busy');
    try {
      if (!synthesis || typeof Utterance !== 'function'
        || typeof synthesis.getVoices !== 'function'
        || typeof synthesis.speak !== 'function' || typeof synthesis.cancel !== 'function') return notify('unavailable');
      // Unknown capability flags, a paused queue, or another speaker fail closed.
      if (typeof synthesis.speaking !== 'boolean' || typeof synthesis.pending !== 'boolean'
        || typeof synthesis.paused !== 'boolean') return notify('unavailable');
      if (synthesis.speaking || synthesis.pending || synthesis.paused) return notify('busy');
      const voice = selectLocalCustomerVoice(synthesis.getVoices(), language);
      if (!voice) return notify('unavailable');
      const utterance = new Utterance(text);
      utterance.voice = voice;
      utterance.lang = voice.lang;
      utterance.rate = 1;
      utterance.pitch = 1;
      utterance.volume = 1;
      // Defend against unsupported setters; never fall back to a default voice.
      if (utterance.voice !== voice || utterance.text !== text) return notify('unavailable');
      active = utterance;
      utterance.onend = () => {
        if (active !== utterance) return;
        active = null;
        notify('ended');
      };
      utterance.onerror = () => {
        if (active !== utterance) return;
        active = null;
        notify('unavailable');
      };
      notify('playing');
      synthesis.speak(utterance);
      return 'playing';
    } catch {
      active = null;
      return notify('unavailable');
    }
  }
  function stop() {
    if (!active) return 'idle';
    const previous = active;
    active = null;
    previous.onend = null;
    previous.onerror = null;
    try { synthesis.cancel(); } catch { return notify('unavailable'); }
    return notify('stopped');
  }
  function dispose() {
    disposed = true;
    stop();
  }
  return Object.freeze({speak, stop, dispose});
}
