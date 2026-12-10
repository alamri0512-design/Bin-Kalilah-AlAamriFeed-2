import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, createHmac, createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { canonical, sha256, createGenesisCheckpoint, signRequest, createAuditCommand, AuditError } from './audit-command.mjs';

/* Synthetic in-memory tests only. No network, files, real evidence or providers.
 * Test-only prototype instrumentation captures an in-memory SQLite connection to
 * simulate file-owner corruption and SQLite failures. Production API exposes no DB.
 * Run: node --test /home/ubuntu/aegis-staging/staging/integration/audit-command.test.mjs
 */
const copy = x => JSON.parse(JSON.stringify(x));
const mac = (key, value) => createHmac('sha256', key).update(canonical(value)).digest('hex');
function fixture(t, modify = () => {}) {
  const ledgerId = 'synthetic-aegis';
  const secrets = Object.fromEntries(['audit', 'anchor', 'requester', 'reviewer', 'auditor', 'logistics1', 'logistics2', 'issuer'].map(k => [k, randomBytes(32)]));
  let anchorValue = createGenesisCheckpoint(ledgerId, secrets.anchor), seq = 0, time = 1_000_000;
  const anchor = {
    read: () => copy(anchorValue),
    compareAndSwap: (old, next) => {
      if (canonical(old) !== canonical(anchorValue)) return false;
      anchorValue = copy(next); return true;
    }
  };
  const options = { filename: ':memory:', ledgerId, auditKey: secrets.audit, checkpointKey: secrets.anchor,
    principals: [
      { id: 'requester', roles: ['finance.requester', 'finance.reviewer'], key: secrets.requester },
      { id: 'reviewer', roles: ['finance.reviewer'], key: secrets.reviewer },
      { id: 'auditor', roles: ['audit'], key: secrets.auditor },
      { id: 'logistics1', roles: ['logistics.requester'], key: secrets.logistics1 },
      { id: 'logistics2', roles: ['logistics.reviewer'], key: secrets.logistics2 }
    ], evidenceIssuers: [{ id: 'trusted-synthetic-boundary', kinds: ['finance.post', 'shipment.clearance', 'shipment.delivery'], key: secrets.issuer }],
    anchor, now: () => time };
  modify(options);
  let db;
  const original = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function (...args) { db ??= this; return original.apply(this, args); };
  let api;
  try { api = createAuditCommand(options); } finally { DatabaseSync.prototype.prepare = original; }
  t.after(() => api.close());
  const request = (action, payload, who = 'requester', nonce = `n${++seq}`) =>
    signRequest(ledgerId, { principal: who, action, payload, nonce, expiresAt: time + 100_000 }, secrets[who]);
  const send = (action, payload, who = 'requester', nonce) => api.dispatch(request(action, payload, who, nonce));
  const finance = (proposalId = 'p1', currency = 'AED', amountMinor = '12000') =>
    ({ proposalId, kind: 'finance.post', amountMinor, currency, reference: `synthetic-ref-${proposalId}` });
  const attest = (p, overrides = {}) => {
    const facts = p.kind === 'finance.post' ? { authorized: true, ledgerReconciled: true }
      : p.kind === 'shipment.clearance' ? { taxVerified: true, customsVerified: true, approvedFactoryVerified: true, roadRouteVerified: true }
      : { delivered: true, proofId: p.deliveryProofId, clearanceEvidenceId: 'e-clearance' };
    const body = { issuer: 'trusted-synthetic-boundary', id: `e-${p.proposalId}`, proposalHash: sha256(p), kind: p.kind, expiresAt: time + 200_000, facts, ...overrides };
    return { ...body, mac: mac(secrets.issuer, { domain: 'aegis.evidence.v1', ledgerId, evidence: body }) };
  };
  const approve = (p, e = attest(p), who = 'reviewer') => send('approve', { proposalId: p.proposalId, proposalHash: sha256(p), evidence: e }, who);
  const status = () => send('status', {}, 'auditor');
  return { api, db, secrets, options, finance, request, send, approve, attest, status,
    getAnchor: () => copy(anchorValue), setAnchor: x => { anchorValue = copy(x); }, setTime: x => { time = x; } };
}
function denied(fn, pattern) { assert.throws(fn, pattern ?? AuditError); }
function corruptible(db) { db.exec('DROP TRIGGER audit_no_update; DROP TRIGGER audit_no_delete;'); }
const clearance = () => ({ proposalId: 'clearance', kind: 'shipment.clearance', shipmentId: 'shipment1', originCountry: 'OM', destinationCountry: 'AE', mode: 'road', factoryId: 'approved-factory1' });
const delivery = () => ({ proposalId: 'delivery', kind: 'shipment.delivery', shipmentId: 'shipment1', clearanceProposalId: 'clearance', deliveryProofId: 'separate-delivery-proof' });

test('canonical serialization sorts keys and SHA-256 matches an independent known encoding', () => {
  assert.equal(canonical({ z: 'OMR', a: { b: '123' } }), '{"a":{"b":"123"},"z":"OMR"}');
  assert.equal(sha256({ z: 'OMR', a: { b: '123' } }), createHash('sha256').update('{"a":{"b":"123"},"z":"OMR"}').digest('hex'));
  assert.notEqual(sha256({ amountMinor: '1000', currency: 'AED' }), sha256({ amountMinor: '1000', currency: 'OMR' }));
  assert.equal(sha256({ b: 1, a: 2 }), sha256({ a: 2, b: 1 }));
});
test('canonical rejects floats, negative zero, unsafe integers, getters, cycles and sparse arrays', () => {
  for (const x of [1.2, -0, -1, NaN, Infinity, 2 ** 53, undefined, 1n, new Date(), [, 2]]) denied(() => canonical(x));
  const getter = {}; Object.defineProperty(getter, 'x', { enumerable: true, get() { throw Error('getter must not execute'); } });
  denied(() => canonical(getter), /Non-data/);
  const cycle = {}; cycle.x = cycle; denied(() => canonical(cycle), /cycle/);
  denied(() => canonical('\ud800'), /Unicode/);
});
test('AED and OMR synthetic proposals require distinct authenticated review and external attestation', t => {
  const f = fixture(t);
  for (const currency of ['AED', 'OMR']) {
    const p = f.finance(`p-${currency}`, currency);
    const pending = f.send('propose', p); assert.equal(pending.outcome, 'pending');
    const receipt = f.approve(p); assert.equal(receipt.outcome, 'approved.synthetic-only');
    assert.equal(receipt.proposalHash, sha256(p)); assert.equal(receipt.syntheticOnly, true);
  }
  assert.equal(f.status().seq, 4); assert.equal(f.status().proposals.filter(p => p.approved).length, 2);
});
test('all request paths reject unsigned, forged, unknown and JSON-role identities', t => {
  const f = fixture(t), good = f.request('status', {}, 'auditor');
  denied(() => f.api.dispatch({ action: 'status', payload: {}, roles: ['audit'] }));
  denied(() => f.api.dispatch({ ...good, mac: '0'.repeat(64) }), /Unauthenticated/);
  denied(() => f.api.dispatch({ ...good, principal: 'unknown' }), /Unauthenticated/);
  denied(() => f.api.dispatch({ ...good, roles: ['audit'] }), /fields/);
  denied(() => f.send('status', {}, 'requester'), /Audit role/);
  denied(() => f.send('status', { '': true }, 'auditor'), /fields/);
  assert.equal(f.status().seq, 0);
});
test('request signature binds payload, expiry, nonce, action and ledger identity', t => {
  const f = fixture(t), request = f.request('propose', f.finance());
  for (const alteration of [{ payload: f.finance('p2') }, { nonce: 'other' }, { action: 'status' }, { expiresAt: request.expiresAt + 1 }]) {
    denied(() => f.api.dispatch({ ...request, ...alteration }), /Unauthenticated/);
  }
  const foreign = signRequest('another-ledger', { principal: 'requester', action: 'propose', payload: f.finance(), nonce: 'foreign', expiresAt: 1_100_000 }, f.secrets.requester);
  denied(() => f.api.dispatch(foreign), /Unauthenticated/);
});
test('strict proposal and envelope schemas reject unknown and inherited fields', t => {
  const f = fixture(t);
  denied(() => f.send('propose', { ...f.finance(), taxRate: '5' }), /fields/);
  denied(() => f.send('propose', { ...f.finance(), kind: 'customs.live' }), /Unsupported/);
  const p = Object.create({ role: 'finance.requester' }); Object.assign(p, f.finance());
  denied(() => f.send('propose', p), /prototype/);
  assert.equal(f.status().seq, 0);
});
test('minor-unit and currency rules fail closed without calculating tax', t => {
  const f = fixture(t);
  for (const amount of ['0', '-1', '01', '1.20', '1e3', '1000000000000', 20, 1.5]) denied(() => f.send('propose', f.finance('p1', 'AED', amount)));
  for (const currency of ['USD', 'aed', 'OM', '']) denied(() => f.send('propose', f.finance('p1', currency)));
  f.send('propose', f.finance('max', 'OMR', '999999999999'));
  assert.equal(f.status().seq, 1);
});
test('roles are trusted-config allowlists and self-review is forbidden even with both roles', t => {
  const f = fixture(t), p = f.finance();
  denied(() => f.send('propose', p, 'reviewer'), /Requester role/);
  f.send('propose', p);
  denied(() => f.approve(p, f.attest(p), 'requester'), /Distinct authenticated reviewer/);
  denied(() => f.approve(p, f.attest(p), 'logistics2'), /Distinct authenticated reviewer/);
  assert.equal(f.status().proposals[0].approved, false);
});
test('missing, incomplete and false finance attestations cannot approve', t => {
  const f = fixture(t), p = f.finance(); f.send('propose', p);
  denied(() => f.send('approve', { proposalId: p.proposalId, proposalHash: sha256(p) }, 'reviewer'), /fields/);
  denied(() => f.approve(p, f.attest(p, { facts: { authorized: true } })), /fields/);
  denied(() => f.approve(p, f.attest(p, { facts: { authorized: true, ledgerReconciled: false } })), /incomplete/);
  denied(() => f.approve(p, { ...f.attest(p), mac: '0'.repeat(64) }), /attestation denied/);
  assert.equal(f.status().seq, 1);
});
test('mismatched proposal hash, currency, event kind and issuer attestations fail', t => {
  const f = fixture(t), p = f.finance(); f.send('propose', p);
  denied(() => f.approve({ ...p, currency: 'OMR' }), /mismatched/);
  denied(() => f.approve(p, f.attest({ ...p, currency: 'OMR' })), /attestation denied/);
  denied(() => f.approve(p, f.attest(p, { kind: 'shipment.clearance' })), /attestation denied/);
  denied(() => f.approve(p, f.attest(p, { issuer: 'untrusted' })), /attestation denied/);
  f.approve(p);
});
test('duplicates: nonce, proposal ID, financial reference and approval are rejected', t => {
  const f = fixture(t), p = f.finance(), request = f.request('propose', p);
  f.api.dispatch(request);
  denied(() => f.api.dispatch(request), /Duplicate mutation nonce/);
  denied(() => f.send('propose', p), /Duplicate proposal/);
  denied(() => f.send('propose', { ...p, proposalId: 'p2', currency: 'OMR' }), /Duplicate financial reference/);
  f.approve(p); denied(() => f.approve(p), /duplicate approval/);
  assert.equal(f.status().seq, 2);
});
test('evidence cannot be reused across separately bound financial proposals', t => {
  const f = fixture(t), a = f.finance('a'), b = f.finance('b');
  f.send('propose', a); f.send('propose', b); f.approve(a);
  denied(() => f.approve(b, f.attest(b, { id: 'e-a' })), /already used/);
  assert.equal(f.status().seq, 3);
});
test('expired request, overlong window, expired evidence and regressing clock fail', t => {
  const f = fixture(t), p = f.finance();
  const r = f.request('propose', p); f.setTime(r.expiresAt); denied(() => f.api.dispatch(r), /expired/);
  f.setTime(1_000_000);
  const far = signRequest(f.options.ledgerId, { principal: 'requester', action: 'propose', payload: p, nonce: 'far', expiresAt: 1_300_001 }, f.secrets.requester);
  denied(() => f.api.dispatch(far), /validity window/);
  f.send('propose', p); denied(() => f.approve(p, f.attest(p, { expiresAt: 1_000_000 })), /attestation denied/);
  f.setTime(999_999); denied(() => f.status(), /clock regressed/);
});
test('road Oman factory to UAE only; final delivery requires prior trusted clearance and distinct proof', t => {
  const f = fixture(t), c = clearance(), d = delivery();
  for (const changed of [{ mode: 'sea' }, { originCountry: 'AE' }, { destinationCountry: 'OM' }]) denied(() => f.send('propose', { ...c, ...changed }, 'logistics1'), /Route forbidden/);
  denied(() => f.send('propose', d, 'logistics1'), /clearance required/);
  f.send('propose', c, 'logistics1');
  for (const field of ['taxVerified', 'customsVerified', 'approvedFactoryVerified', 'roadRouteVerified']) {
    const e = f.attest(c); denied(() => f.approve(c, f.attest(c, { facts: { ...e.facts, [field]: false } }), 'logistics2'), /boundary not verified/);
  }
  f.approve(c, f.attest(c), 'logistics2'); f.send('propose', d, 'logistics1');
  denied(() => f.approve(d, f.attest(d, { facts: { delivered: true, proofId: d.deliveryProofId, clearanceEvidenceId: 'wrong' } }), 'logistics2'), /Distinct final/);
  f.approve(d, f.attest(d), 'logistics2');
  assert.equal(f.status().seq, 4);
});
test('delivery proof may not reuse clearance evidence or claim another shipment', t => {
  const f = fixture(t), c = clearance(); f.send('propose', c, 'logistics1'); f.approve(c, f.attest(c), 'logistics2');
  denied(() => f.send('propose', { ...delivery(), shipmentId: 'other-shipment' }, 'logistics1'), /same-shipment/);
  const d = { ...delivery(), deliveryProofId: 'e-clearance' }; f.send('propose', d, 'logistics1');
  denied(() => f.approve(d, f.attest(d), 'logistics2'), /Distinct final/);
});
test('same shipment clearance cannot be approved twice under different proposal IDs', t => {
  const f = fixture(t), c = clearance(), c2 = { ...c, proposalId: 'clearance2' };
  f.send('propose', c, 'logistics1'); f.approve(c, f.attest(c), 'logistics2');
  f.send('propose', c2, 'logistics1'); denied(() => f.approve(c2, f.attest(c2), 'logistics2'), /already approved/);
});
test('SQLite triggers prohibit application-level event updates and deletion', t => {
  const f = fixture(t); f.send('propose', f.finance());
  denied(() => f.db.exec("UPDATE audit_events SET digest='changed'"), /immutable/);
  denied(() => f.db.exec('DELETE FROM audit_events'), /immutable/);
  assert.equal(f.status().seq, 1);
});
test('payload tampering is detected before authenticated status returns data', t => {
  const f = fixture(t); f.send('propose', f.finance()); corruptible(f.db);
  const row = f.db.prepare('SELECT event FROM audit_events').get();
  const event = JSON.parse(row.event); event.request.payload.currency = 'OMR';
  f.db.prepare('UPDATE audit_events SET event=?').run(canonical(event));
  denied(() => f.status(), /authentication failed/);
});
test('recomputed unkeyed event hash does not bypass per-link HMAC', t => {
  const f = fixture(t); f.send('propose', f.finance()); corruptible(f.db);
  const row = f.db.prepare('SELECT * FROM audit_events').get();
  const event = JSON.parse(row.event); event.request.payload.amountMinor = '1';
  const digest = sha256({ seq: 1, previousDigest: row.previous_digest, event });
  f.db.prepare('UPDATE audit_events SET event=?,digest=?').run(canonical(event), digest);
  denied(() => f.status(), /authentication failed/);
});
test('tail deletion is detected against independent current checkpoint', t => {
  const f = fixture(t), p = f.finance(); f.send('propose', p); f.approve(p); corruptible(f.db);
  f.db.exec('DELETE FROM audit_events WHERE seq=2');
  denied(() => f.status(), /checkpoint mismatch/);
});
test('whole-database rollback and deletion to empty are detected with fresh anchor', t => {
  const f = fixture(t), p = f.finance(); f.send('propose', p);
  const snapshot = f.db.prepare('SELECT * FROM audit_events').get(); f.approve(p); corruptible(f.db);
  f.db.exec('DELETE FROM audit_events');
  f.db.prepare('INSERT INTO audit_events VALUES(?,?,?,?,?)').run(snapshot.seq, snapshot.previous_digest, snapshot.event, snapshot.digest, snapshot.mac);
  denied(() => f.status(), /checkpoint mismatch/);
  f.db.exec('DELETE FROM audit_events'); denied(() => f.status(), /checkpoint mismatch/);
});
test('checkpoint MAC, ledger identity and unanchored suffix are checked', t => {
  const f = fixture(t), genesis = f.getAnchor(); f.send('propose', f.finance());
  const head = f.getAnchor(); f.setAnchor({ ...head, mac: '0'.repeat(64) }); denied(() => f.status(), /Invalid independent/);
  f.setAnchor({ ...head, ledgerId: 'other' }); denied(() => f.status(), /Invalid independent/);
  f.setAnchor(genesis); denied(() => f.status(), /checkpoint mismatch/);
});
test('stale matching anchor plus stale DB is an explicitly documented detection limit', t => {
  const f = fixture(t), p = f.finance(); f.send('propose', p);
  const stale = f.getAnchor(); f.approve(p); corruptible(f.db);
  f.db.exec('DELETE FROM audit_events WHERE seq=2'); f.setAnchor(stale);
  assert.equal(f.status().seq, 1); // Custodian violated freshness: cryptography cannot know newer head existed.
});
test('CAS denial rolls back SQLite insertion, nonce and derived state consistently', t => {
  let allow = true;
  const f = fixture(t, o => {
    const cas = o.anchor.compareAndSwap;
    o.anchor.compareAndSwap = (old, next) => allow && cas(old, next);
  });
  const p = f.finance(), r = f.request('propose', p);
  allow = false; denied(() => f.api.dispatch(r), /CAS failed/);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM audit_events').get().n, 0);
  assert.equal(f.status().seq, 0); assert.deepEqual(f.status().proposals, []);
  allow = true; f.api.dispatch(r); assert.equal(f.status().seq, 1);
  allow = false; denied(() => f.approve(p), /CAS failed/);
  assert.equal(f.status().seq, 1); assert.equal(f.status().proposals[0].approved, false);
  allow = true; f.approve(p); assert.equal(f.status().seq, 2);
});
test('SQLite insertion failure preserves anchor and pending state', t => {
  const f = fixture(t), p = f.finance(); f.send('propose', p); const before = f.getAnchor();
  f.db.exec("CREATE TRIGGER synthetic_failure AFTER INSERT ON audit_events BEGIN SELECT RAISE(ABORT,'synthetic insertion failure'); END;");
  denied(() => f.approve(p), /synthetic insertion failure/);
  assert.deepEqual(f.getAnchor(), before); assert.equal(f.status().seq, 1); assert.equal(f.status().proposals[0].approved, false);
  f.db.exec('DROP TRIGGER synthetic_failure'); f.approve(p);
});
test('COMMIT failure after durable anchor update rolls back DB and halts on anchor-ahead mismatch', t => {
  const f = fixture(t), original = f.db.exec.bind(f.db);
  f.db.exec = function (sql) { if (sql === 'COMMIT') throw Error('synthetic commit failure'); return original(sql); };
  denied(() => f.send('propose', f.finance()), /synthetic commit failure/);
  f.db.exec = original;
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM audit_events').get().n, 0);
  assert.equal(f.getAnchor().seq, 1);
  denied(() => f.status(), /checkpoint mismatch/);
});
test('configuration rejects weak, reused keys, unknown roles and missing independent anchor', () => {
  const base = () => ({ filename: ':memory:', ledgerId: 'cfg', auditKey: randomBytes(32), checkpointKey: randomBytes(32),
    principals: [{ id: 'p', roles: ['audit'], key: randomBytes(32) }], evidenceIssuers: [{ id: 'e', kinds: ['finance.post'], key: randomBytes(32) }],
    anchor: { read: () => null, compareAndSwap: () => false }, now: () => 1 });
  let o = base(); o.auditKey = randomBytes(31); denied(() => createAuditCommand(o), /at least 32/);
  o = base(); o.checkpointKey = o.auditKey; denied(() => createAuditCommand(o), /separate keys/);
  o = base(); o.principals[0].roles = ['admin']; denied(() => createAuditCommand(o), /configuration/);
  o = base(); o.anchor = {}; denied(() => createAuditCommand(o), /fields/);
  o = base(); denied(() => createAuditCommand(o));
});
test('trusted config is copied, API is immutable and status responses cannot mutate ledger state', t => {
  const f = fixture(t), p = f.finance(); f.send('propose', p);
  f.options.principals[0].roles.length = 0;
  f.options.principals[0].key.fill(0); // Does not erase the API's independently copied credential.
  const status = f.status(); status.proposals[0].approved = true;
  assert.equal(f.status().proposals[0].approved, false);
  assert.equal(Object.isFrozen(f.api), true); assert.equal(Object.hasOwn(f.api, 'db'), false);
  f.api.close(); denied(() => f.status(), /closed/);
});

test('explicit state hashes bind proposal, currency and approval state and match current receipts', t => {
  const f = fixture(t), p = f.finance();
  const genesis = f.status().stateHash;
  const pending = f.send('propose', p);
  assert.notEqual(genesis, pending.stateHash); assert.equal(f.status().stateHash, pending.stateHash);
  const approved = f.approve(p);
  assert.notEqual(pending.stateHash, approved.stateHash); assert.equal(f.status().stateHash, approved.stateHash);
  const rows = f.db.prepare('SELECT event FROM audit_events ORDER BY seq').all();
  assert.equal(JSON.parse(rows[0].event).stateHash, pending.stateHash);
  assert.equal(JSON.parse(rows[1].event).stateHash, approved.stateHash);
});
test('middle-record removal breaks sequence even when the remaining tail is authentic', t => {
  const f = fixture(t), a = f.finance('a'), b = f.finance('b');
  f.send('propose', a); f.approve(a); f.send('propose', b); corruptible(f.db);
  f.db.exec('DELETE FROM audit_events WHERE seq=2'); denied(() => f.status(), /Broken audit sequence/);
});
test('anchor exception before advancement leaves SQLite fully rolled back', t => {
  let reject = false;
  const f = fixture(t, o => {
    const cas = o.anchor.compareAndSwap;
    o.anchor.compareAndSwap = (old, next) => { if (reject) throw Error('synthetic anchor unavailable'); return cas(old, next); };
  });
  reject = true; denied(() => f.send('propose', f.finance()), /anchor unavailable/);
  assert.equal(f.status().seq, 0); assert.deepEqual(f.status().proposals, []);
  reject = false; f.send('propose', f.finance()); assert.equal(f.status().seq, 1);
});
test('a reentrant checkpoint callback cannot bypass the authenticated transaction boundary', t => {
  let reenter;
  const f = fixture(t, o => {
    const cas = o.anchor.compareAndSwap;
    o.anchor.compareAndSwap = (old, next) => { if (reenter) reenter(); return cas(old, next); };
  });
  reenter = () => f.status(); denied(() => f.send('propose', f.finance()), /reentrant/);
  assert.equal(f.status().seq, 0);
});
