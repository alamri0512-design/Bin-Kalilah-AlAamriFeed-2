import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createPreviewTelemetry} from './telemetry.mjs';

test('telemetry is inert unless enabled explicitly', () => {
  for (const enabled of [undefined, false, 'true', 1]) {
    const telemetry = createPreviewTelemetry({enabled});
    telemetry.completion(200);
    telemetry.integrityFailure();
    assert.equal(telemetry.snapshot(), null);
  }
});

test('only numeric completion states and hard-coded counters are used', () => {
  const t = createPreviewTelemetry({enabled:true,now:()=>120000});
  for (const status of [200, 401, 403, 404, 429, 500, 500, 502, 503, '200', undefined, 600, NaN]) t.completion(status);
  t.integrityFailure();
  assert.deepEqual(t.snapshot(),{windowMinutes:5,counters:{completed:9,denied:2,throttled:1,server_errors:3,audit_failures:1},signals:['AUDIT_INTEGRITY_REVIEW','SERVER_ERROR_REVIEW']});
  const editable = t.snapshot(); editable.counters.denied = 100;
  assert.equal(t.snapshot().counters.denied, 2);
});

test('signals have a bounded window and disappear on restart or clear', () => {
  let now = 0;
  const t = createPreviewTelemetry({enabled:true,now:()=>now});
  for (let i=0;i<3;i++) t.completion(429);
  assert.deepEqual(t.snapshot().signals,['RATE_LIMIT_REVIEW']);
  now=299_999;
  assert.equal(t.snapshot().counters.throttled,3);
  now=300_000;
  assert.equal(t.snapshot().counters.throttled,0);
  t.completion(400);t.clear();
  assert.equal(t.snapshot().counters.completed,0);
});
