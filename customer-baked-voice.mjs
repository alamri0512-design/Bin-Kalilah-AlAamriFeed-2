import {approvedCustomerReply, isCustomerLanguage} from './customer-contract.mjs';

// Same-origin, single safe filename only: no queries, traversal or vendor URLs.
const assetPath = /^\/media\/assistant-voice\/[a-zA-Z0-9][a-zA-Z0-9_-]*\.mp3$/;
function ownValue(object, key) {
  if (!object || typeof object !== 'object' || Array.isArray(object)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
}

/** Resolve all parts or none. Composite order is exactly the contract's order. */
export function approvedVoiceParts(manifest, replyId, language, text) {
  try {
    if (!isCustomerLanguage(language)) return null;
    const canonical = approvedCustomerReply(replyId, language);
    if (!canonical || (text !== undefined && text !== canonical)) return null;
    const ids = replyId.startsWith('faq:') ? replyId.slice(4).split('+') : [replyId];
    const entries = ownValue(manifest, language);
    const parts = ids.map(id => {
      const entry = ownValue(entries, id);
      const path = ownValue(entry, 'path');
      const partText = ownValue(entry, 'text');
      if (typeof path !== 'string' || !assetPath.test(path)
        || partText !== approvedCustomerReply(id, language)) return null;
      return Object.freeze({replyId: id, path, text: partText});
    });
    if (parts.some(part => !part) || parts.map(part => part.text).join('\n\n') !== canonical) return null;
    return Object.freeze(parts);
  } catch { return null; }
}

/** No Audio construction/preload until an explicit trusted UI activation. */
export function createBakedCustomerVoice({manifest, Audio, onStatus} = {}) {
  let active = null;
  let generation = 0;
  let disposed = false;
  const notify = status => {
    if (!disposed && typeof onStatus === 'function') {
      try { onStatus(status); } catch { /* No retry or alternate voice. */ }
    }
    return status;
  };
  function release(media) {
    if (!media) return;
    media.onended = media.onerror = media.onplaying = media.onpause = null;
    try { media.pause(); } catch { /* Still invalidate callbacks. */ }
    try { media.removeAttribute('src'); media.load(); } catch { /* Best effort cancellation. */ }
  }
  function speak({replyId, language, text, userInitiated} = {}) {
    if (disposed || userInitiated !== true) return notify('not-initiated');
    if (active) return 'busy';
    const parts = approvedVoiceParts(manifest, replyId, language, text);
    if (!parts) return notify('unapproved');
    if (typeof Audio !== 'function') return notify('unavailable');
    const token = ++generation;
    const session = {media: null};
    active = session;
    const current = () => !disposed && generation === token && active === session;
    const fail = () => {
      if (!current()) return;
      ++generation;
      active = null;
      release(session.media);
      notify('unavailable'); // Never swap to native speech after any failure.
    };
    const next = index => {
      if (!current()) return;
      const checked = approvedVoiceParts(manifest, replyId, language, text);
      if (!checked || checked.some((part, i) => part.path !== parts[i].path || part.text !== parts[i].text)) return fail();
      if (index === parts.length) {
        active = null;
        ++generation;
        release(session.media);
        notify('ended');
        return;
      }
      release(session.media);
      try {
        const media = new Audio();
        session.media = media;
        const ownsMedia = () => current() && session.media === media;
        media.preload = 'none';
        media.volume = 0.7;
        media.onplaying = () => { if (ownsMedia()) notify('playing'); };
        media.onpause = () => { if (ownsMedia()) notify('paused'); };
        media.onerror = () => { if (ownsMedia()) fail(); };
        media.onended = () => { if (ownsMedia()) next(index + 1); };
        media.src = parts[index].path;
        notify('loading');
        const pending = media.play();
        if (pending && typeof pending.catch === 'function') pending.catch(() => { if (ownsMedia()) fail(); });
      } catch { fail(); }
    };
    next(0);
    return current() ? 'playing' : 'unavailable';
  }
  function stop() {
    if (!active) return 'idle';
    const previous = active;
    active = null;
    ++generation;
    release(previous.media);
    return notify('stopped');
  }
  function dispose() { disposed = true; stop(); }
  return Object.freeze({speak, stop, dispose});
}
