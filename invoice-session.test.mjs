import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomBytes, scryptSync } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeServer } from './server.mjs';

// Generated credentials, static text and private paths only: never inherit the
// process environment, contact a public host, or read user images/credentials.
const INVOICE_CODE = `synthetic-invoice-${randomBytes(24).toString('hex')}`;
const OWNER_CODE = `synthetic-owner-${randomBytes(24).toString('hex')}`;
const SALT = randomBytes(32);
const HASH = `${SALT.toString('hex')}:${scryptSync(INVOICE_CODE, SALT, 32).toString('hex')}`;
const HOST = 'invoice-preview.example.invalid';
const ORIGIN = `https://${HOST}`;
const SESSION = '/api/owner/session';
const TABS = '/api/owner/tabs';
const TTL = 30 * 60 * 1000;
const INVOICE_CHUNKS = ['/assets/invoice-workspace-test.js', '/assets/invoice-math-test.js', '/assets/invoice-test.js'];
const OWNER_CHUNK = '/assets/owner-workspace-test.js';
const PRIVATE_CHUNKS = [OWNER_CHUNK, ...INVOICE_CHUNKS];
const FORWARDED = { Host: HOST, Origin: ORIGIN, 'X-Forwarded-Proto': 'https' };

async function fixture(t, { env = {}, now = () => 1_000_000 } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aegis-invoice-session-test-'));
  const dist = path.join(root, 'dist');
  await fs.mkdir(path.join(dist, 'assets'), { recursive: true });
  await fs.writeFile(path.join(dist, 'index.html'), '<!doctype html><title>Synthetic preview</title>');
  for (const url of ['/assets/app-test.js', ...PRIVATE_CHUNKS]) {
    await fs.writeFile(path.join(dist, url.slice(1)), `/* generated fixture: ${path.basename(url)} */`);
  }
  const server = makeServer({
    distDir: dist,
    now,
    env: {
      STAGING_OWNER_ACCESS: OWNER_CODE,
      STAGING_INVOICE_ACCESS_HASH: HASH,
      STAGING_INVOICE_HOST: HOST,
      STAGING_INVOICE_PROXY_ADDRESS: '127.0.0.1',
      STAGING_BACKGROUNDS_DIR: path.join(root, 'private-backgrounds'),
      ...env,
    },
  });
  t.after(async () => {
    if (server.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await fs.rm(root, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  function request(url, { method = 'GET', body, headers = {}, localAddress = '127.0.0.1' } = {}) {
    return new Promise((resolve, reject) => {
      const data = body === undefined ? undefined : JSON.stringify(body);
      const req = http.request({
        // Host headers below are synthetic routing inputs, not DNS targets.
        hostname: '127.0.0.1', port, localAddress, agent: false, path: url, method,
        headers: {
          ...(data === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }),
          ...headers,
        },
      }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json;
          try { json = JSON.parse(text); } catch { /* HEAD and static fixture bytes are not JSON. */ }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      });
      req.setTimeout(5000, () => req.destroy(new Error('Local test request timed out')));
      req.on('error', reject);
      req.end(data);
    });
  }
  async function login({ owner = false } = {}) {
    const response = await request(SESSION, {
      method: 'POST', headers: owner ? {} : FORWARDED,
      body: { accessCode: owner ? OWNER_CODE : INVOICE_CODE },
    });
    assert.equal(response.status, 200, owner ? 'Synthetic local owner login' : 'Synthetic configured invoice login');
    return { response, cookie: response.headers['set-cookie'][0].split(';')[0] };
  }
  return { request, login, root };
}

function denied(response, status = 401, code = 'UNAUTHORIZED') {
  assert.equal(response.status, status);
  assert.deepEqual(response.json, { ok: false, code });
  assert.equal(response.headers['set-cookie'], undefined);
  assert.equal(response.headers['cache-control'], 'no-store');
  for (const secret of [INVOICE_CODE, OWNER_CODE, HASH]) assert.equal(response.text.includes(secret), false);
}

function invoiceState(response, remainingMs = TTL) {
  assert.equal(response.status, 200);
  assert.deepEqual(response.json, { ok: true, scope: 'invoice', remainingMs });
  assert.equal(response.headers['cache-control'], 'no-store');
}

test('invoice channel is opt-in: incomplete or invalid synthetic configuration cannot authenticate', async t => {
  const invalid = [
    { STAGING_INVOICE_ACCESS_HASH: undefined },
    { STAGING_INVOICE_ACCESS_HASH: 'not-a-hash' },
    { STAGING_INVOICE_ACCESS_HASH: `${SALT.toString('hex')}:00` },
    { STAGING_INVOICE_HOST: undefined },
    { STAGING_INVOICE_HOST: `https://${HOST}` },
    { STAGING_INVOICE_PROXY_ADDRESS: undefined },
    { STAGING_INVOICE_PROXY_ADDRESS: 'not-an-ip' },
  ];
  for (const env of invalid) {
    const f = await fixture(t, { env });
    denied(await f.request(SESSION, { method: 'POST', headers: FORWARDED, body: { accessCode: INVOICE_CODE } }));
    for (const url of [SESSION, TABS, ...PRIVATE_CHUNKS]) denied(await f.request(url, { headers: FORWARDED }));
  }
});

test('public shell stays available but invoice and owner chunks require a valid scoped session, including HEAD', async t => {
  const f = await fixture(t);
  for (const url of ['/', '/assets/app-test.js']) assert.equal((await f.request(url, { headers: FORWARDED })).status, 200);
  for (const url of [SESSION, TABS, ...PRIVATE_CHUNKS]) {
    denied(await f.request(url, { headers: FORWARDED }));
    denied(await f.request(url, { headers: { ...FORWARDED, Cookie: `aegis_staging_owner=${'0'.repeat(64)}` } }));
  }
  for (const url of PRIVATE_CHUNKS) {
    const head = await f.request(url, { method: 'HEAD', headers: FORWARDED });
    assert.equal(head.status, 401, url);
    assert.equal(head.text, '');
  }
  const { cookie } = await f.login();
  const headers = { ...FORWARDED, Cookie: cookie };
  for (const url of INVOICE_CHUNKS) {
    const get = await f.request(url, { headers });
    assert.equal(get.status, 200, url);
    assert.match(get.text, /generated fixture/);
    assert.equal(get.headers['cache-control'], 'no-store');
    const head = await f.request(url, { method: 'HEAD', headers });
    assert.equal(head.status, 200, url);
    assert.equal(head.text, '');
  }
  denied(await f.request(OWNER_CHUNK, { headers }));
});

test('invoice transport requires exact approved Host, pinned socket address and HTTPS forwarding', async t => {
  const f = await fixture(t);
  const { cookie } = await f.login();
  const invalidHeaders = [
    { Host: 'other-preview.example.invalid' },
    { Host: `${HOST}:443` },
    { Host: HOST.toUpperCase() },
    { 'X-Forwarded-Proto': undefined },
    { 'X-Forwarded-Proto': 'http' },
    { 'X-Forwarded-Proto': 'https,http' },
  ];
  for (const patch of invalidHeaders) {
    const headers = { ...FORWARDED, Cookie: cookie, ...patch };
    for (const key of Object.keys(headers)) if (headers[key] === undefined) delete headers[key];
    for (const url of [SESSION, TABS, ...PRIVATE_CHUNKS]) denied(await f.request(url, { headers }));
    const login = await f.request(SESSION, { method: 'POST', headers, body: { accessCode: INVOICE_CODE } });
    assert.ok([401, 403].includes(login.status), 'Invalid forwarding must never produce a session');
    assert.equal(login.headers['set-cookie'], undefined);
  }
  const unpinned = { ...FORWARDED, Cookie: cookie, 'X-Forwarded-For': '127.0.0.1', 'X-Real-IP': '127.0.0.1' };
  for (const url of [SESSION, TABS, ...PRIVATE_CHUNKS]) denied(await f.request(url, { headers: unpinned, localAddress: '127.0.0.2' }));
  const unpinnedLogin = await f.request(SESSION, { method: 'POST', headers: unpinned, localAddress: '127.0.0.2', body: { accessCode: INVOICE_CODE } });
  // Either guard can reject first: an untrusted peer cannot establish HTTPS
  // through forwarding headers, and is not eligible for a local owner login.
  assert.ok(['LOCAL_ONLY', 'ORIGIN_DENIED'].includes(unpinnedLogin.json?.code));
  denied(unpinnedLogin, 403, unpinnedLogin.json.code);
  // Failed transport checks must not revoke the legitimate invoice session.
  invoiceState(await f.request(SESSION, { headers: { ...FORWARDED, Cookie: cookie } }));
});

test('invoice and local owner sessions cannot be replayed across scopes or exchange credentials', async t => {
  const f = await fixture(t);
  denied(await f.request(SESSION, { method: 'POST', headers: FORWARDED, body: { accessCode: OWNER_CODE } }));
  denied(await f.request(SESSION, { method: 'POST', body: { accessCode: INVOICE_CODE } }));
  const invoice = await f.login();
  const owner = await f.login({ owner: true });
  for (const url of [SESSION, TABS, ...PRIVATE_CHUNKS]) {
    denied(await f.request(url, { headers: { Cookie: invoice.cookie } }));
    denied(await f.request(url, { headers: { ...FORWARDED, Cookie: owner.cookie } }));
  }
  for (const url of PRIVATE_CHUNKS) assert.equal((await f.request(url, { headers: { Cookie: owner.cookie } })).status, 200, url);
  assert.deepEqual((await f.request(SESSION, { headers: { Cookie: owner.cookie } })).json, { ok: true });
  invoiceState(await f.request(TABS, { headers: { ...FORWARDED, Cookie: invoice.cookie } }));
});

test('invoice login and logout require exact Origin and reject cross-site mutations', async t => {
  const f = await fixture(t);
  const badOrigins = [undefined, 'null', 'https://other.example.invalid', `http://${HOST}`, `${ORIGIN}/`, `${ORIGIN}/path`, `${ORIGIN}:443`, `${ORIGIN}.other.invalid`];
  for (const Origin of badOrigins) {
    const headers = { ...FORWARDED, Origin };
    if (Origin === undefined) delete headers.Origin;
    denied(await f.request(SESSION, { method: 'POST', headers, body: { accessCode: INVOICE_CODE } }), 403, 'ORIGIN_DENIED');
  }
  denied(await f.request(SESSION, { method: 'POST', headers: { ...FORWARDED, 'Sec-Fetch-Site': 'cross-site' }, body: { accessCode: INVOICE_CODE } }), 403, 'ORIGIN_DENIED');
  const { cookie } = await f.login();
  for (const Origin of badOrigins.filter(value => value !== undefined)) {
    denied(await f.request(SESSION, { method: 'DELETE', headers: { ...FORWARDED, Origin, Cookie: cookie } }), 403, 'ORIGIN_DENIED');
    invoiceState(await f.request(SESSION, { headers: { ...FORWARDED, Cookie: cookie } }));
  }
  denied(await f.request(SESSION, { method: 'DELETE', headers: { ...FORWARDED, Cookie: cookie, 'Sec-Fetch-Site': 'cross-site' } }), 403, 'ORIGIN_DENIED');
  assert.equal((await f.request(SESSION, { method: 'OPTIONS', headers: FORWARDED })).headers['access-control-allow-origin'], undefined);
});

test('invoice cookies are opaque, secure and strict; logout and exact expiry revoke all gated access', async t => {
  let time = 1_000_000;
  const f = await fixture(t, { now: () => time });
  const first = await f.login();
  assert.equal(first.response.json.scope, 'invoice', 'Remote POST login explicitly reports its restricted scope');
  const setCookie = first.response.headers['set-cookie'][0];
  assert.match(setCookie, /^aegis_staging_owner=[a-f0-9]{64};/);
  for (const flag of ['Path=/', 'HttpOnly', 'SameSite=Strict', 'Max-Age=1800', 'Secure']) assert.ok(setCookie.split('; ').includes(flag), flag);
  assert.doesNotMatch(setCookie, /Domain=/i);
  assert.equal(first.response.headers['cache-control'], 'no-store');
  assert.equal(first.response.headers['access-control-allow-origin'], undefined);
  const firstHeaders = { ...FORWARDED, Cookie: first.cookie };
  invoiceState(await f.request(SESSION, { headers: firstHeaders }));
  time += 1234;
  invoiceState(await f.request(TABS, { headers: firstHeaders }), TTL - 1234);
  const logout = await f.request(SESSION, { method: 'DELETE', headers: firstHeaders });
  assert.equal(logout.status, 200);
  assert.match(logout.headers['set-cookie'][0], /Max-Age=0/);
  assert.match(logout.headers['set-cookie'][0], /; Secure/);
  for (const url of [SESSION, TABS, ...PRIVATE_CHUNKS]) denied(await f.request(url, { headers: firstHeaders }));
  const second = await f.login();
  assert.notEqual(second.cookie, first.cookie);
  const headers = { ...FORWARDED, Cookie: second.cookie };
  time += TTL - 1;
  invoiceState(await f.request(SESSION, { headers }), 1);
  time += 1;
  for (const url of [SESSION, TABS, ...PRIVATE_CHUNKS]) denied(await f.request(url, { headers }));
  denied(await f.request(SESSION, { method: 'DELETE', headers }));
});

test('invoice scope never exposes backgrounds, draft or cost APIs or initializes private storage', async t => {
  const f = await fixture(t);
  const { cookie } = await f.login();
  const headers = { ...FORWARDED, Cookie: cookie };
  const routes = [
    ['/api/owner/backgrounds', 'GET'],
    ['/api/owner/backgrounds', 'PATCH', {}],
    ['/api/owner/backgrounds/upload', 'POST', {}],
    ['/api/owner/backgrounds/image/00000000-0000-4000-8000-000000000000', 'GET'],
    ['/api/owner/backgrounds/image/00000000-0000-4000-8000-000000000000', 'HEAD'],
    ['/api/owner/draft', 'GET'],
    ['/api/owner/draft', 'PUT', {}],
    ['/api/owner/cost', 'POST', {}],
  ];
  for (const [url, method, body] of routes) {
    const response = await f.request(url, { method, body, headers });
    if (method === 'HEAD') { assert.equal(response.status, 401); assert.equal(response.text, ''); }
    else denied(response);
  }
  assert.deepEqual(await fs.readdir(f.root), ['dist'], 'Denied requests must not initialize gallery storage');
  invoiceState(await f.request(SESSION, { headers }));
});

test('incorrect invoice codes share a ten-minute rate limit regardless of forwarded client claims', async t => {
  let time = 1_000_000;
  const f = await fixture(t, { now: () => time });
  for (let i = 0; i < 5; i++) {
    denied(await f.request(SESSION, {
      method: 'POST', headers: { ...FORWARDED, 'X-Forwarded-For': `192.0.2.${i + 1}`, 'X-Real-IP': `198.51.100.${i + 1}` },
      body: { accessCode: `synthetic-wrong-code-${i}` },
    }));
  }
  const limited = await f.request(SESSION, { method: 'POST', headers: FORWARDED, body: { accessCode: INVOICE_CODE } });
  denied(limited, 429, 'RATE_LIMITED');
  assert.equal(limited.headers['retry-after'], '600');
  time += 599_000;
  const stillLimited = await f.request(SESSION, { method: 'POST', headers: FORWARDED, body: { accessCode: INVOICE_CODE } });
  denied(stillLimited, 429, 'RATE_LIMITED');
  assert.equal(stillLimited.headers['retry-after'], '1');
  time += 1000;
  const { cookie } = await f.login();
  invoiceState(await f.request(SESSION, { headers: { ...FORWARDED, Cookie: cookie } }));
  // A successful invoice login clears prior failures, rather than consuming the
  // next window. Local owner authentication has an independent attempt bucket.
  for (let i = 0; i < 4; i++) denied(await f.request(SESSION, { method: 'POST', headers: FORWARDED, body: { accessCode: 'synthetic-wrong-after-success' } }));
  await f.login();
  await f.login({ owner: true });
});
