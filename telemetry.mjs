const MINUTE = 60_000;
const WINDOW = 5 * MINUTE;
const MAX_COUNTER = Number.MAX_SAFE_INTEGER;
const EVENTS = Object.freeze(['completed', 'denied', 'throttled', 'server_errors', 'audit_failures']);
const empty = () => Object.fromEntries(EVENTS.map(name => [name, 0]));

/** Preview metrics only, no storage, no output, and no request data can enter the counter map. */
export function createPreviewTelemetry({enabled = false, now = Date.now} = {}) {
  const buckets = new Map();
  let latest;
  function minute() {
    const value = now();
    if (!Number.isSafeInteger(value) || value < 0) return null;
    const at = Math.floor(value / MINUTE) * MINUTE;
    if (latest !== undefined && at < latest) return latest;
    latest = at;
    for (const time of buckets.keys()) if (at - time >= WINDOW) buckets.delete(time);
    return at;
  }
  function increment(event) {
    if (enabled !== true || !EVENTS.includes(event)) return;
    const at = minute();
    if (at === null) return;
    const current = buckets.get(at) ?? empty();
    current[event] = Math.min(MAX_COUNTER, current[event] + 1);
    buckets.set(at, current);
  }
  return Object.freeze({
    completion(status) {
      if (enabled !== true || !Number.isInteger(status) || status < 200 || status > 599) return;
      increment('completed');
      if (status === 401 || status === 403) increment('denied');
      if (status === 429) increment('throttled');
      if (status >= 500 && status !== 503) increment('server_errors');
    },
    integrityFailure() { increment('audit_failures'); },
    snapshot() {
      if (enabled !== true || minute() === null) return null;
      const counters = empty();
      for (const bucket of buckets.values()) for (const event of EVENTS) counters[event] = Math.min(MAX_COUNTER, counters[event] + bucket[event]);
      // These are signals to review; they are not proof of misuse or a failure of any external provider.
      const signals = [];
      if (counters.audit_failures) signals.push('AUDIT_INTEGRITY_REVIEW');
      if (counters.server_errors >= 3) signals.push('SERVER_ERROR_REVIEW');
      if (counters.throttled >= 3) signals.push('RATE_LIMIT_REVIEW');
      return { windowMinutes: WINDOW / MINUTE, counters, signals };
    },
    clear() { buckets.clear(); latest = undefined; },
  });
}
