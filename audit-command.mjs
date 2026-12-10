import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

/**
 * Aegis Command — LOCAL SYNTHETIC INTEGRATION ONLY, not a production ledger.
 * No network, provider, customs, tax, financial, shipping or UI API is called.
 * No user data is transmitted anywhere. File persistence is opt-in via filename.
 * Node 22's experimental node:sqlite is the only persistence dependency.
 *
 * SECURITY CONTRACT / SCHEMAS (every object rejects extra fields/accessors):
 * createAuditCommand({filename,ledgerId,auditKey,checkpointKey,principals,
 *   evidenceIssuers,anchor,now})
 *   filename: ':memory:' or a local SQLite filename, supplied by trusted host.
 *   principals: [{id,roles,key}], roles drawn from ROLES below (trusted config).
 *   evidenceIssuers: [{id,kinds,key}], kinds drawn from KINDS below.
 *   anchor: {read(),compareAndSwap(expected,next)} synchronous trusted boundary.
 *     read returns a checkpoint; CAS must DURABLY hold the latest checkpoint
 *     independently of this database/backups and return exactly true on success.
 *   now: required synchronous trusted millisecond clock function, e.g. Date.now.
 *   All keys are separately injected Buffers >=32 bytes, distinct across every
 *   principal, issuer and domain; no defaults or environment credential loading.
 *
 * Request: {principal,action,payload,nonce,expiresAt,mac}. Signed over
 *   {domain:'aegis.request.v1',ledgerId,request:<all fields except mac>}.
 *   action='propose': payload is a proposal described below.
 *   action='approve': payload={proposalId,proposalHash,evidence}.
 *   action='status': payload={} (role 'audit'; authenticated read, not appended).
 * Mutation nonces are persisted atomically and can never be reused per principal.
 * Read request replay is harmless and allowed until expiry; status never mutates.
 *
 * Proposal schemas:
 * finance.post: {proposalId,kind,amountMinor,currency,reference}
 *   amountMinor is a positive decimal integer string, <=999999999999;
 *   currency is AED or OMR only. No floats, conversion, rounding or tax math.
 * shipment.clearance: {proposalId,kind,shipmentId,originCountry:'OM',
 *   destinationCountry:'AE',mode:'road',factoryId}.
 * shipment.delivery: {proposalId,kind,shipmentId,clearanceProposalId,deliveryProofId}
 *   References an already approved same-shipment clearance; proof is distinct.
 *
 * Evidence: {issuer,id,proposalHash,kind,expiresAt,facts,mac}, signed externally
 * over {domain:'aegis.evidence.v1',ledgerId,evidence:<all fields except mac>}.
 * Trusted issuer must attest these exact facts; we VERIFY THE ATTESTATION ONLY,
 * not the underlying real-world documents, tax, customs, authorization or event:
 * finance.post facts: {authorized:true,ledgerReconciled:true}
 * shipment.clearance facts: {taxVerified:true,customsVerified:true,
 *   approvedFactoryVerified:true,roadRouteVerified:true}
 * shipment.delivery facts: {delivered:true,proofId,clearanceEvidenceId}
 *   proofId must match the proposed delivery proof, and differ from clearance
 *   evidence ID; clearanceEvidenceId must match the prior approved clearance.
 * Attestations are strictly bound to the whole canonical proposal hash, so route,
 * amount, currency, factory and reference cannot be substituted. Evidence IDs,
 * proof IDs and approved shipment stages are single-use. No evidence is generated
 * here. Production use would need an independently validated external boundary,
 * identity lifecycle, key custody/rotation, retention and crash recovery design.
 *
 * Each mutation stores its signed request and trusted timestamp, sequence,
 * previous SHA-256 digest, SHA-256 link digest and domain-separated HMAC-SHA256.
 * Each event also binds a deterministic SHA-256 of the entire derived state,
 * including proposals, financial references, approvals and consumed identities.
 * Canonical format: recursively sorted own string keys, JSON strings/booleans/
 * null and nonnegative safe integers only; NO floating point, -0, unsupported
 * values, cycles or prototypes other than plain/null objects. It is a documented
 * local format, not a claim of RFC 8785 compatibility. All strings are literal
 * Unicode (no normalization); valid UTF-16 only. Full history is verified/replayed
 * on open and every request, including all stored request/evidence signatures.
 * SQLite uses BEGIN IMMEDIATE, rollback, WAL/FULL sync and immutable-row triggers.
 * Triggers defend mistakes, not a malicious database-file owner; crypto and the
 * independent checkpoint defend integrity. No raw DB handle is exposed.
 *
 * CHECKPOINT LIMIT: a checkpoint protects exactly the state it anchored. If its
 * custodian returns a stale checkpoint together with a matching old DB snapshot,
 * this module CANNOT detect that rollback. Custodian freshness/anti-rollback is
 * essential. Anchors must not be in the same DB, file snapshot, or rollback domain.
 * CAS is performed before SQLite COMMIT while the write lock is held. This avoids
 * acknowledged unanchored writes, but two storage systems cannot commit atomically:
 * a crash/COMMIT failure after durable CAS leaves an anchor ahead of the DB and
 * MUST halt subsequent operations. No automatic reset/repair is provided. Caller
 * must reconcile with independent evidence. CAS must not reenter this module.
 * A failed request may therefore be indeterminate only on a persistence/anchor
 * failure; never retry by resetting the anchor. Recheck/reconcile explicitly.
 *
 * API usage: const api=createAuditCommand(trustedOptions);
 * api.dispatch(signedRequest) returns a cloned receipt or authenticated status;
 * api.close(). Validation denials throw AuditError; SQLite, corrupt JSON or
 * trusted-callback failures may throw native errors. Any throw denies operation.
 * Receipt: {syntheticOnly:true,ledgerId,seq,digest,stateHash,checkpoint,
 *   proposalId,proposalHash,outcome:'pending'|'approved.synthetic-only'}.
 * Status: {syntheticOnly:true,ledgerId,seq,digest,stateHash,proposals:[...]},
 *   each proposal has {proposal,proposalHash,requester,approved} and, only when
 *   approved, {reviewer,evidenceId}. There are NO live side effects.
 * createGenesisCheckpoint is for explicit one-time EXTERNAL anchor provisioning,
 * never for resetting an existing ledger. signRequest is a caller-side utility;
 * never expose signing keys to an untrusted route or accept JSON-supplied roles.
 */
export const KINDS = Object.freeze(['finance.post', 'shipment.clearance', 'shipment.delivery']);
export const ROLES = Object.freeze(['finance.requester', 'finance.reviewer', 'logistics.requester', 'logistics.reviewer', 'audit']);
const ZERO = '0'.repeat(64);
const MAX_WINDOW = 300_000;
export class AuditError extends Error {
  constructor(message) { super(message); this.name = 'AuditError'; }
}
function fail(message) { throw new AuditError(message); }
function plain(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('Expected plain object');
  const p = Object.getPrototypeOf(value);
  if (p !== Object.prototype && p !== null) fail('Non-plain prototype');
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !Object.getOwnPropertyDescriptor(value, key)?.enumerable ||
      !('value' in Object.getOwnPropertyDescriptor(value, key))) fail('Non-data object field');
  }
}
function exact(value, fields) {
  plain(value);
  const keys = Object.keys(value).sort();
  if (keys.length !== fields.length || keys.some((k, i) => k !== [...fields].sort()[i])) fail('Unexpected or missing fields');
}
function text(value, max = 160) {
  if (typeof value !== 'string' || value.length < 1 || value.length > max || !value.isWellFormed()) fail('Invalid string');
}
function id(value) { if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/.test(value)) fail('Invalid identifier'); }
function integer(value) { if (!Number.isSafeInteger(value) || value < 0 || Object.is(value, -0)) fail('Invalid integer'); }
function hex(value) { if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) fail('Invalid digest'); }
function equal(a, b) { hex(a); hex(b); return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex')); }
function key(value) { if (!Buffer.isBuffer(value) || value.length < 32) fail('Key must be a Buffer of at least 32 bytes'); return Buffer.from(value); }
export function canonical(value) {
  const seen = new Set();
  function visit(v, depth) {
    if (depth > 32) fail('Canonical nesting limit');
    if (v === null || typeof v === 'boolean') return JSON.stringify(v);
    if (typeof v === 'string') { if (!v.isWellFormed()) fail('Invalid Unicode'); return JSON.stringify(v); }
    if (typeof v === 'number') { integer(v); return String(v); }
    if (typeof v !== 'object') fail('Unsupported canonical value');
    if (seen.has(v)) fail('Canonical cycle');
    seen.add(v);
    let result;
    if (Array.isArray(v)) {
      const keys = Reflect.ownKeys(v);
      if (keys.length !== v.length + 1 || keys.at(-1) !== 'length') fail('Non-canonical array');
      const elements = [];
      for (let i = 0; i < v.length; i++) {
        const d = Object.getOwnPropertyDescriptor(v, String(i));
        if (!d || !('value' in d) || !d.enumerable) fail('Non-canonical array element');
        elements.push(visit(d.value, depth + 1));
      }
      result = '[' + elements.join(',') + ']';
    } else {
      plain(v);
      result = '{' + Object.keys(v).sort().map(k => {
        if (!k.isWellFormed()) fail('Invalid Unicode key');
        return JSON.stringify(k) + ':' + visit(v[k], depth + 1);
      }).join(',') + '}';
    }
    seen.delete(v);
    return result;
  }
  const encoded = visit(value, 0);
  if (Buffer.byteLength(encoded) > 64 * 1024) fail('Canonical payload too large');
  return encoded;
}
const clone = value => JSON.parse(canonical(value));
export const sha256 = value => createHash('sha256').update(canonical(value), 'utf8').digest('hex');
const hmac = (secret, value) => createHmac('sha256', secret).update(canonical(value), 'utf8').digest('hex');
const unsigned = object => Object.fromEntries(Object.entries(object).filter(([name]) => name !== 'mac'));
export function signRequest(ledgerId, request, secret) {
  id(ledgerId);
  exact(request, ['principal', 'action', 'payload', 'nonce', 'expiresAt']);
  const copy = clone(request);
  return { ...copy, mac: hmac(key(secret), { domain: 'aegis.request.v1', ledgerId, request: copy }) };
}
export function createGenesisCheckpoint(ledgerId, secret) {
  id(ledgerId);
  const body = { ledgerId, seq: 0, digest: ZERO };
  return { ...body, mac: hmac(key(secret), { domain: 'aegis.checkpoint.v1', checkpoint: body }) };
}
function proposal(p) {
  plain(p);
  if (p.kind === 'finance.post') {
    exact(p, ['proposalId', 'kind', 'amountMinor', 'currency', 'reference']);
    if (typeof p.amountMinor !== 'string' || !/^[1-9][0-9]{0,11}$/.test(p.amountMinor)) fail('Invalid minor-unit amount');
    if (!['AED', 'OMR'].includes(p.currency)) fail('Unsupported currency');
    text(p.reference);
  } else if (p.kind === 'shipment.clearance') {
    exact(p, ['proposalId', 'kind', 'shipmentId', 'originCountry', 'destinationCountry', 'mode', 'factoryId']);
    id(p.shipmentId); id(p.factoryId);
    if (p.originCountry !== 'OM' || p.destinationCountry !== 'AE' || p.mode !== 'road') fail('Route forbidden');
  } else if (p.kind === 'shipment.delivery') {
    exact(p, ['proposalId', 'kind', 'shipmentId', 'clearanceProposalId', 'deliveryProofId']);
    id(p.shipmentId); id(p.clearanceProposalId); id(p.deliveryProofId);
  } else fail('Unsupported proposal kind');
  id(p.proposalId);
}
function family(kind) { return kind === 'finance.post' ? 'finance' : 'logistics'; }

function stateHash(state) {
  return sha256({
    proposals: [...state.proposals].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
    nonces: [...state.nonces].sort(), evidenceIds: [...state.evidenceIds].sort(),
    proofIds: [...state.proofIds].sort(), stages: [...state.stages].sort(),
    references: [...state.references].sort()
  });
}

export function createAuditCommand(options) {
  exact(options, ['filename', 'ledgerId', 'auditKey', 'checkpointKey', 'principals', 'evidenceIssuers', 'anchor', 'now']);
  const { filename, ledgerId, anchor, now } = options;
  id(ledgerId); text(filename, 4096);
  if (typeof now !== 'function') fail('Trusted clock required');
  exact(anchor, ['read', 'compareAndSwap']);
  if (typeof anchor.read !== 'function' || typeof anchor.compareAndSwap !== 'function') fail('Trusted independent anchor required');
  const readAnchor = anchor.read.bind(anchor);
  const casAnchor = anchor.compareAndSwap.bind(anchor);
  const auditKey = key(options.auditKey), checkpointKey = key(options.checkpointKey);
  const allKeys = [auditKey, checkpointKey];
  if (!Array.isArray(options.principals) || !options.principals.length || !Array.isArray(options.evidenceIssuers) || !options.evidenceIssuers.length) fail('Trusted identities required');
  const principals = new Map(), issuers = new Map();
  for (const p of options.principals) {
    exact(p, ['id', 'roles', 'key']); id(p.id);
    if (principals.has(p.id) || !Array.isArray(p.roles) || !p.roles.length || new Set(p.roles).size !== p.roles.length || p.roles.some(r => !ROLES.includes(r))) fail('Invalid principal configuration');
    const secret = key(p.key); allKeys.push(secret);
    principals.set(p.id, { roles: [...p.roles], key: secret });
  }
  for (const e of options.evidenceIssuers) {
    exact(e, ['id', 'kinds', 'key']); id(e.id);
    if (issuers.has(e.id) || !Array.isArray(e.kinds) || !e.kinds.length || new Set(e.kinds).size !== e.kinds.length || e.kinds.some(k => !KINDS.includes(k))) fail('Invalid issuer configuration');
    const secret = key(e.key); allKeys.push(secret);
    issuers.set(e.id, { kinds: [...e.kinds], key: secret });
  }
  if (new Set(allKeys.map(k => k.toString('hex'))).size !== allKeys.length) fail('All key domains and identities must use separate keys');
  const checkpoint = (seq, digest) => {
    const body = { ledgerId, seq, digest };
    return { ...body, mac: hmac(checkpointKey, { domain: 'aegis.checkpoint.v1', checkpoint: body }) };
  };
  function readCheckpoint() {
    const c = clone(readAnchor());
    exact(c, ['ledgerId', 'seq', 'digest', 'mac']); integer(c.seq); hex(c.digest); hex(c.mac);
    if (c.ledgerId !== ledgerId || !equal(c.mac, checkpoint(c.seq, c.digest).mac) || (c.seq === 0 && c.digest !== ZERO)) fail('Invalid independent checkpoint');
    return c;
  }
  function authenticate(r, time) {
    exact(r, ['principal', 'action', 'payload', 'nonce', 'expiresAt', 'mac']);
    id(r.principal); id(r.nonce); integer(r.expiresAt); hex(r.mac);
    if (!['propose', 'approve', 'status'].includes(r.action)) fail('Unsupported action');
    const p = principals.get(r.principal);
    if (!p || !equal(r.mac, hmac(p.key, { domain: 'aegis.request.v1', ledgerId, request: unsigned(r) }))) fail('Unauthenticated request');
    if (r.expiresAt <= time || r.expiresAt - time > MAX_WINDOW) fail('Request expired or outside validity window');
    return p;
  }
  function evidence(e, p, state, time) {
    exact(e, ['issuer', 'id', 'proposalHash', 'kind', 'expiresAt', 'facts', 'mac']);
    id(e.issuer); id(e.id); hex(e.proposalHash); hex(e.mac); integer(e.expiresAt);
    const issuer = issuers.get(e.issuer);
    if (!issuer || !issuer.kinds.includes(e.kind) || e.kind !== p.kind || e.proposalHash !== sha256(p) || e.expiresAt <= time ||
      !equal(e.mac, hmac(issuer.key, { domain: 'aegis.evidence.v1', ledgerId, evidence: unsigned(e) }))) fail('Evidence attestation denied');
    if (state.evidenceIds.has(e.id) || state.proofIds.has(e.id)) fail('Evidence already used');
    if (p.kind === 'finance.post') {
      exact(e.facts, ['authorized', 'ledgerReconciled']);
      if (e.facts.authorized !== true || e.facts.ledgerReconciled !== true) fail('Finance evidence incomplete');
    } else if (p.kind === 'shipment.clearance') {
      exact(e.facts, ['taxVerified', 'customsVerified', 'approvedFactoryVerified', 'roadRouteVerified']);
      if (Object.values(e.facts).some(v => v !== true)) fail('Trusted tax/customs/factory/route boundary not verified');
    } else {
      exact(e.facts, ['delivered', 'proofId', 'clearanceEvidenceId']);
      id(e.facts.proofId); id(e.facts.clearanceEvidenceId);
      const prior = state.proposals.get(p.clearanceProposalId);
      if (!prior?.approved || prior.proposal.kind !== 'shipment.clearance' || prior.proposal.shipmentId !== p.shipmentId ||
        e.facts.delivered !== true || e.facts.proofId !== p.deliveryProofId || e.facts.clearanceEvidenceId !== prior.evidenceId ||
        e.facts.proofId === prior.evidenceId || e.facts.proofId === e.id || state.evidenceIds.has(e.facts.proofId) || state.proofIds.has(e.facts.proofId)) fail('Distinct final delivery proof missing');
    }
  }
  function apply(r, time, state) {
    const actor = authenticate(r, time);
    if (r.action === 'status') fail('Read request cannot be a journal event');
    const nonce = r.principal + '\0' + r.nonce;
    if (state.nonces.has(nonce)) fail('Duplicate mutation nonce');
    if (r.action === 'propose') {
      proposal(r.payload);
      const p = r.payload;
      if (!actor.roles.includes(family(p.kind) + '.requester')) fail('Requester role denied');
      if (state.proposals.has(p.proposalId)) fail('Duplicate proposal');
      if (p.kind === 'finance.post') {
        if (state.references.has(p.reference)) fail('Duplicate financial reference');
        state.references.add(p.reference);
      }
      if (p.kind === 'shipment.delivery') {
        const prior = state.proposals.get(p.clearanceProposalId);
        if (!prior?.approved || prior.proposal.kind !== 'shipment.clearance' || prior.proposal.shipmentId !== p.shipmentId) fail('Approved same-shipment clearance required');
      }
      state.proposals.set(p.proposalId, { proposal: p, proposalHash: sha256(p), requester: r.principal, approved: false });
    } else {
      exact(r.payload, ['proposalId', 'proposalHash', 'evidence']); id(r.payload.proposalId); hex(r.payload.proposalHash);
      const pending = state.proposals.get(r.payload.proposalId);
      if (!pending || pending.approved || pending.proposalHash !== r.payload.proposalHash) fail('Missing, mismatched or duplicate approval');
      if (!actor.roles.includes(family(pending.proposal.kind) + '.reviewer') || pending.requester === r.principal) fail('Distinct authenticated reviewer required');
      evidence(r.payload.evidence, pending.proposal, state, time);
      const stage = pending.proposal.kind + ':' + (pending.proposal.shipmentId ?? pending.proposal.proposalId);
      if (state.stages.has(stage)) fail('Shipment stage already approved');
      state.stages.add(stage); state.evidenceIds.add(r.payload.evidence.id);
      if (pending.proposal.kind === 'shipment.delivery') state.proofIds.add(pending.proposal.deliveryProofId);
      pending.approved = true; pending.reviewer = r.principal; pending.evidenceId = r.payload.evidence.id;
    }
    state.nonces.add(nonce);
  }
  // Validate the external anchor BEFORE opening/creating the local database.
  readCheckpoint();
  let db;
  try {
    db = new DatabaseSync(filename);
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=2000;
      CREATE TABLE IF NOT EXISTS audit_events (
        seq INTEGER PRIMARY KEY CHECK(seq > 0), previous_digest TEXT NOT NULL,
        event TEXT NOT NULL, digest TEXT NOT NULL UNIQUE, mac TEXT NOT NULL);
      CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit_events
        BEGIN SELECT RAISE(ABORT, 'immutable audit event'); END;
      CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit_events
        BEGIN SELECT RAISE(ABORT, 'immutable audit event'); END;`);
  } catch (error) { db?.close(); throw error; }
  let closed = false, busy = false;
  function scan() {
    const state = { proposals: new Map(), nonces: new Set(), evidenceIds: new Set(), proofIds: new Set(), stages: new Set(), references: new Set() };
    let seq = 0, digest = ZERO, lastTime = 0;
    for (const row of db.prepare('SELECT seq, previous_digest, event, digest, mac FROM audit_events ORDER BY seq').all()) {
      if (row.seq !== seq + 1 || row.previous_digest !== digest) fail('Broken audit sequence');
      const event = JSON.parse(row.event);
      exact(event, ['request', 'timestamp', 'stateHash']); integer(event.timestamp); hex(event.stateHash);
      if (event.timestamp < lastTime || canonical(event) !== row.event) fail('Noncanonical or regressing event');
      const expected = sha256({ seq: row.seq, previousDigest: digest, event });
      if (!equal(expected, row.digest) || !equal(row.mac, hmac(auditKey, { domain: 'aegis.link.v1', ledgerId, seq: row.seq, digest: expected }))) fail('Audit link authentication failed');
      apply(event.request, event.timestamp, state);
      if (event.stateHash !== stateHash(state)) fail('Derived state hash mismatch');
      seq = row.seq; digest = expected; lastTime = event.timestamp;
    }
    const anchorValue = readCheckpoint();
    if (anchorValue.seq !== seq || anchorValue.digest !== digest) fail('Independent checkpoint mismatch: tail deletion, rollback or unanchored state');
    return { state, seq, digest, lastTime, anchorValue };
  }
  try { db.exec('BEGIN IMMEDIATE'); scan(); db.exec('COMMIT'); }
  catch (error) { try { db.exec('ROLLBACK'); } catch {} db.close(); throw error; }
  function dispatch(input) {
    if (closed || busy) fail('Audit interface closed or reentrant');
    busy = true;
    let transaction = false;
    try {
      const r = clone(input);
      const time = now(); integer(time);
      // Authenticate before any history/state access; do not trust JSON roles.
      const actor = authenticate(r, time);
      db.exec('BEGIN IMMEDIATE'); transaction = true;
      const current = scan();
      if (time < current.lastTime) fail('Trusted clock regressed');
      if (r.action === 'status') {
        exact(r.payload, []);
        if (!actor.roles.includes('audit')) fail('Audit role denied');
        const result = { syntheticOnly: true, ledgerId, seq: current.seq, digest: current.digest,
          stateHash: stateHash(current.state), proposals: [...current.state.proposals.values()] };
        db.exec('COMMIT'); transaction = false;
        return clone(result);
      }
      apply(r, time, current.state);
      const event = { request: r, timestamp: time, stateHash: stateHash(current.state) }, seq = current.seq + 1;
      integer(seq);
      const digest = sha256({ seq, previousDigest: current.digest, event });
      const mac = hmac(auditKey, { domain: 'aegis.link.v1', ledgerId, seq, digest });
      db.prepare('INSERT INTO audit_events(seq,previous_digest,event,digest,mac) VALUES(?,?,?,?,?)')
        .run(seq, current.digest, canonical(event), digest, mac);
      const next = checkpoint(seq, digest);
      if (casAnchor(clone(current.anchorValue), clone(next)) !== true) fail('Independent checkpoint CAS failed');
      db.exec('COMMIT'); transaction = false;
      return clone({ syntheticOnly: true, ledgerId, seq, digest, stateHash: event.stateHash, checkpoint: next,
        proposalId: r.payload.proposalId, proposalHash: current.state.proposals.get(r.payload.proposalId).proposalHash,
        outcome: r.action === 'propose' ? 'pending' : 'approved.synthetic-only' });
    } finally {
      if (transaction) { try { db.exec('ROLLBACK'); } catch {} }
      busy = false;
    }
  }
  return Object.freeze({ dispatch, close() {
    if (busy) fail('Cannot close during operation');
    if (!closed) { db.close(); closed = true; allKeys.forEach(k => k.fill(0)); }
  } });
}
