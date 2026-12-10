import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeServer } from './server.mjs';

const ACCESS = randomBytes(32).toString('hex');
const inquiry = { name: 'Preview Tester', contactMethod: 'email', contact: 'preview@example.invalid', country: 'AE', emirate: 'DXB', address: 'Test address, Dubai', category: ['poultry'], quantity: '25' };

async function fixture(t, { env = {}, clock } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aegis-own-code-test-'));
  const dist = path.join(root, 'dist');
  await fs.mkdir(path.join(dist, 'assets'), { recursive: true });
  await fs.mkdir(path.join(dist, 'media'));
  await fs.mkdir(path.join(root, 'src'));
  await fs.mkdir(path.join(root, 'public'));
  await fs.writeFile(path.join(dist, 'index.html'), '<h1>Local staging preview</h1>');
  await fs.writeFile(path.join(dist, 'assets', 'app.js'), '/* staged built asset */');
  await fs.writeFile(path.join(dist, 'assets', 'owner-workspace-test.js'), '/* protected staged owner chunk */');
  await fs.writeFile(path.join(dist, 'media', 'sample.svg'), '<svg/>');
  await fs.writeFile(path.join(root, 'src', 'private.txt'), 'not a built asset');
  await fs.writeFile(path.join(root, 'public', 'unbuilt.txt'), 'not published');
  await fs.writeFile(path.join(dist, '.hidden'), 'not published');
  await fs.symlink(path.join(root, 'src', 'private.txt'), path.join(dist, 'assets', 'linked.js'));
  await fs.symlink(path.join(root, 'src'), path.join(dist, 'media', 'linked'));
  const effectiveEnv = typeof env === 'function' ? env(root, dist) : env;
  const server = makeServer({ distDir: dist, env: effectiveEnv, ...(clock ? { now: clock } : {}) });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  t.after(async () => {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await fs.rm(root, { recursive: true, force: true });
  });
  function request(url, { method = 'GET', body, headers = {} } = {}) {
    return new Promise((resolve, reject) => {
      const data = body === undefined ? undefined : JSON.stringify(body);
      const req = http.request({ hostname: '127.0.0.1', port, path: url, method, headers: { ...(data !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}), ...headers } }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json;
          try { json = JSON.parse(text); } catch { /* Static files need not be JSON. */ }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      });
      req.on('error', reject);
      req.end(data);
    });
  }
  return { request, root, dist, origin: `http://127.0.0.1:${port}` };
}

test('valid inquiries fail closed by default, without a reference or stored data', async t => {
  const { request, root } = await fixture(t);
  for (const body of [inquiry, { name: inquiry.name, contactMethod: inquiry.contactMethod, contact: inquiry.contact, country: 'AE', emirate: 'AD', address: inquiry.address }]) {
    const response = await request('/api/inquiries', { method: 'POST', body });
    assert.equal(response.status, 503);
    assert.deepEqual(response.json, { ok: false, code: 'PREVIEW_ONLY' });
    assert.equal(response.json.reference, undefined);
  }
  assert.deepEqual((await fs.readdir(root)).sort(), ['dist', 'public', 'src']);
  assert.equal((await request('/api/inquiries')).status, 404);
});

test('only UAE destinations and valid emirates, contact, category and whole kg are accepted', async t => {
  const { request } = await fixture(t);
  for (const country of ['YE', 'US', 'SA', 'ae', '', null, undefined]) {
    const response = await request('/api/inquiries', { method: 'POST', body: { ...inquiry, country } });
    assert.equal(response.status, 422);
    assert.equal(response.json.code, 'UAE_ONLY');
  }
  const invalid = [
    { emirate: 'Dubai' }, { emirate: 'ZZ' }, { name: '' }, { contact: 'bad' }, { contact: 'not an email address' }, { address: '' },
    { category: ['unverified-product'] }, { category: ['flour'] }, { category: ['pasta'] }, { category: ['poultry', 'livestock'] }, { category: 'poultry' }, { category: [] },
    { quantity: '0' }, { quantity: '-1' }, { quantity: '1.5' }, { quantity: 2 }, { quantity: '2 kg' }, { quantity: '1e3' },
    { category: undefined, quantity: '2' }, { products: ['not-verified'] },
    { contactMethod: undefined }, { contactMethod: 'phone' }, { contactMethod: 'fax' }, { contactMethod: 'email', contact: '+971501234567' },
  ];
  for (const patch of invalid) {
    const response = await request('/api/inquiries', { method: 'POST', body: { ...inquiry, ...patch } });
    assert.equal(response.status, 422, JSON.stringify(patch));
    assert.equal(response.json.code, 'INVALID_INQUIRY');
  }
  for (const emirate of ['AD', 'DXB', 'SHJ', 'AJM', 'UAQ', 'RAK', 'FUJ']) {
    assert.equal((await request('/api/inquiries', { method: 'POST', body: { ...inquiry, emirate } })).status, 503);
  }
  for (const category of ['camels', 'cattle', 'poultry', 'sheep-goats', 'aquaculture', 'raw-materials']) {
    assert.equal((await request('/api/inquiries', { method: 'POST', body: { ...inquiry, category: [category] } })).status, 503);
  }
});

test('inquiries remain preview-only even when a legacy staging directory variable is supplied', async t => {
  const { request, root } = await fixture(t, { env: root => ({ STAGING_INQUIRY_DIR: path.join(root, 'isolated-inquiries') }) });
  const responses = await Promise.all([1, 2].map(() => request('/api/inquiries', { method: 'POST', body: inquiry })));
  for (const response of responses) {
    assert.equal(response.status, 503);
    assert.deepEqual(response.json, { ok: false, code: 'PREVIEW_ONLY' });
  }
  assert.deepEqual((await fs.readdir(root)).sort(), ['dist', 'public', 'src']);
  assert.equal((await request('/api/inquiries')).status, 404);
  assert.equal((await request('/isolated-inquiries/anything.json')).status, 404);
  assert.equal((await request('/api/inquiries', { method: 'POST', body: { ...inquiry, contactMethod: 'email' } })).status, 503);
  assert.equal((await request('/api/inquiries', { method: 'POST', body: { ...inquiry, contactMethod: 'phone', contact: '+971501234567' } })).status, 503);
});

test('owner denies absent, short, and wrong credentials and unauthorized tab reads', async t => {
  for (const env of [{}, { STAGING_OWNER_ACCESS: 'short' }, { STAGING_OWNER_ACCESS: ACCESS }]) {
    const { request } = await fixture(t, { env });
    for (const url of ['/api/owner/session', '/api/owner/tabs']) assert.equal((await request(url)).status, 401);
    assert.equal((await request('/api/owner/session', { method: 'DELETE' })).status, 401);
    const response = await request('/api/owner/session', { method: 'POST', body: { accessCode: 'wrong' } });
    assert.equal(response.status, 401);
    assert.equal(response.headers['set-cookie'], undefined);
    assert.equal(response.text.includes(ACCESS), false);
  }
});

test('owner sessions are opaque, HttpOnly, strict, expire, and logout revokes access', async t => {
  let time = Date.now();
  const { request } = await fixture(t, { env: { STAGING_OWNER_ACCESS: ACCESS }, clock: () => time });
  const login = await request('/api/owner/session', { method: 'POST', body: { accessCode: ACCESS } });
  assert.equal(login.status, 200);
  assert.deepEqual(login.json, { ok: true });
  const setCookie = login.headers['set-cookie'][0];
  assert.match(setCookie, /^aegis_staging_owner=[a-f0-9]{64};/);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  assert.match(setCookie, /Max-Age=1800/);
  assert.doesNotMatch(setCookie, /; Secure/);
  const headers = { Cookie: setCookie.split(';')[0] };
  assert.deepEqual((await request('/api/owner/session', { headers })).json, { ok: true });
  assert.deepEqual((await request('/api/owner/tabs', { headers })).json, { ok: true });
  const logout = await request('/api/owner/session', { method: 'DELETE', headers });
  assert.equal(logout.status, 200);
  assert.match(logout.headers['set-cookie'][0], /Max-Age=0/);
  assert.equal((await request('/api/owner/tabs', { headers })).status, 401);
  const next = await request('/api/owner/session', { method: 'POST', body: { accessCode: ACCESS } });
  time += 30 * 60 * 1000 + 1;
  assert.equal((await request('/api/owner/session', { headers: { Cookie: next.headers['set-cookie'][0].split(';')[0] } })).status, 401);
});

test('owner login is locally rate limited without trusting forwarded client identities', async t => {
  let time = Date.now();
  const { request } = await fixture(t, { env: { STAGING_OWNER_ACCESS: ACCESS }, clock: () => time });
  for (let i = 0; i < 5; i++) assert.equal((await request('/api/owner/session', { method: 'POST', body: { accessCode: 'wrong' }, headers: { 'X-Forwarded-For': `192.0.2.${i}` } })).status, 401);
  const limited = await request('/api/owner/session', { method: 'POST', body: { accessCode: ACCESS } });
  assert.equal(limited.status, 429);
  assert.equal(limited.headers['retry-after'], '60');
  time += 60_001;
  assert.equal((await request('/api/owner/session', { method: 'POST', body: { accessCode: ACCESS } })).status, 200);
});

test('cross-origin state mutations are denied; localhost and forwarded HTTPS origins work', async t => {
  const { request, origin } = await fixture(t, { env: { STAGING_OWNER_ACCESS: ACCESS } });
  for (const badOrigin of ['https://other.example', 'null', `${origin}.evil.example`, `${origin}/path`]) {
    assert.equal((await request('/api/inquiries', { method: 'POST', body: inquiry, headers: { Origin: badOrigin } })).status, 403);
    assert.equal((await request('/api/owner/session', { method: 'POST', body: { accessCode: ACCESS }, headers: { Origin: badOrigin } })).status, 403);
  }
  assert.equal((await request('/api/inquiries', { method: 'POST', body: inquiry, headers: { Origin: origin } })).status, 503);
  assert.equal((await request('/api/inquiries', { method: 'POST', body: inquiry, headers: { Origin: origin, 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  const local = await request('/api/owner/session', { method: 'POST', body: { accessCode: ACCESS }, headers: { Host: 'localhost:4173', Origin: 'http://localhost:4173' } });
  assert.equal(local.status, 200);
  const forwarded = await request('/api/owner/session', { method: 'POST', body: { accessCode: ACCESS }, headers: { Host: 'staging.example.invalid', Origin: 'https://staging.example.invalid', 'X-Forwarded-Proto': 'https' } });
  assert.equal(forwarded.status, 200);
  assert.match(forwarded.headers['set-cookie'][0], /; Secure/);
  assert.equal(forwarded.headers['access-control-allow-origin'], undefined);
  assert.equal((await request('/api/owner/session', { method: 'OPTIONS' })).headers['access-control-allow-origin'], undefined);
});

test('static serving is restricted to dist index, built assets and media; no publication endpoint exists', async t => {
  const { request } = await fixture(t);
  for (const url of ['/', '/index.html', '/assets/app.js', '/media/sample.svg']) {
    const response = await request(url);
    assert.equal(response.status, 200, url);
    assert.equal(response.headers['x-content-type-options'], 'nosniff');
    assert.match(response.headers['content-security-policy'], /connect-src 'self'/);
  }
  const head = await request('/assets/app.js', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.text, '');
  for (const url of ['/src/private.txt', '/public/unbuilt.txt', '/server.mjs', '/package.json', '/.env', '/.hidden', '/assets/linked.js', '/media/linked/private.txt', '/assets/../index.html', '/assets/%2e%2e/index.html', '/assets/%252e%252e/index.html', '/assets/%2e%2e/%2e%2e/src/private.txt', '/assets/%5c..%5cprivate.js', '/assets/%00.js', '/assets/%GG.js', '/assets/', '/api/inquiries', '/api/publish', '/publish']) {
    assert.equal((await request(url)).status, 404, url);
  }
  for (const url of ['/api/publish', '/publish', '/api/owner/publish']) assert.equal((await request(url, { method: 'POST', body: {} })).status, 404);
});

test('invalid JSON and oversized input are rejected and no inquiry directory is exposed', async t => {
  const { request } = await fixture(t);
  const tooLarge = await request('/api/inquiries', { method: 'POST', body: { ...inquiry, address: 'a'.repeat(17000) } });
  assert.equal(tooLarge.status, 413);
  assert.equal((await request('/api/inquiries', { method: 'POST', body: null })).status, 400);
  assert.equal((await request('/api/inquiries', { method: 'POST', body: inquiry, headers: { 'Content-Type': 'text/plain' } })).status, 415);
});

const validDraft = { layout: 'editorial', order: [1, 0], opacity: 80, blur: 12, interval: 5, approved: false };
const validCost = { currency: 'AED', originCountry: 'OM', destinationCountry: 'AE', mode: 'ROAD', factory: 'Preview factory', loadingAddress: 'Preview loading address', emirate: 'DXB', deliveryAddress: 'Preview delivery address', borderCrossing: '', quantity: '1000', unit: '1.25', freight: '100.00', handlingMode: 'included', handling: '', logisticsMode: 'not-applicable', logistics: '', feeMode: 'not-applicable', fees: '', profitMode: 'supply-only', netRevenue: '' };
async function login(request) {
  const response = await request('/api/owner/session', { method: 'POST', body: { accessCode: ACCESS } });
  assert.equal(response.status, 200);
  assert.match(response.headers['set-cookie'][0], /Path=\/;/);
  return { Cookie: response.headers['set-cookie'][0].split(';')[0] };
}

test('protected owner chunks require authentication for GET and HEAD, including encoded paths', async t => {
  const { request } = await fixture(t, { env: { STAGING_OWNER_ACCESS: ACCESS } });
  for (const url of ['/assets/owner-workspace-test.js', '/assets/%6fwner-workspace-test.js']) {
    for (const method of ['GET', 'HEAD']) {
      const denied = await request(url, { method });
      assert.equal(denied.status, 401);
      assert.equal(denied.headers['cache-control'], 'no-store');
      assert.equal(denied.text.includes('protected staged owner chunk'), false);
    }
  }
  for (const url of ['/assets//owner-workspace-test.js', '/assets/%2fowner-workspace-test.js']) {
    assert.equal((await request(url)).status, 404);
  }
  const headers = await login(request);
  for (const method of ['GET', 'HEAD']) {
    const response = await request('/assets/owner-workspace-test.js', { method, headers });
    assert.equal(response.status, 200);
    assert.equal(response.headers['cache-control'], 'no-store');
  }
  await request('/api/owner/session', { method: 'DELETE', headers });
  assert.equal((await request('/assets/owner-workspace-test.js', { headers })).status, 401);
});

test('owner draft reads and writes are separately protected and session-scoped memory only', async t => {
  const { request, root } = await fixture(t, { env: { STAGING_OWNER_ACCESS: ACCESS } });
  assert.equal((await request('/api/owner/draft')).status, 401);
  assert.equal((await request('/api/owner/draft', { method: 'PUT', body: validDraft })).status, 401);
  const first = await login(request);
  const second = await login(request);
  assert.deepEqual((await request('/api/owner/draft', { headers: first })).json, { ok: true, draft: null });
  const saved = await request('/api/owner/draft', { method: 'PUT', body: validDraft, headers: first });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.json, { ok: true, draft: validDraft });
  assert.equal(saved.headers['cache-control'], 'no-store');
  assert.deepEqual((await request('/api/owner/draft', { headers: first })).json, { ok: true, draft: validDraft });
  assert.deepEqual((await request('/api/owner/draft', { headers: second })).json, { ok: true, draft: null });
  const invalid = [{ publish: true }, { layout: 'other' }, { order: [] }, { order: [0, 0] }, { order: [2] }, { order: ['0'] }, { opacity: 69 }, { opacity: 93 }, { blur: -1 }, { blur: 25 }, { blur: 1.5 }, { interval: 1 }, { interval: 11 }, { approved: 'yes' }];
  for (const patch of invalid) {
    const response = await request('/api/owner/draft', { method: 'PUT', body: { ...validDraft, ...patch }, headers: first });
    assert.equal(response.status, 422, JSON.stringify(patch));
    assert.equal(response.json.code, 'VALIDATION');
  }
  const crossOrigin = await request('/api/owner/draft', { method: 'PUT', body: validDraft, headers: { ...first, Origin: 'https://other.example' } });
  assert.equal(crossOrigin.status, 403);
  assert.deepEqual((await fs.readdir(root)).sort(), ['dist', 'public', 'src']);
});

test('owner cost route is authenticated, validates inputs, and returns exact string totals', async t => {
  const { request } = await fixture(t, { env: { STAGING_OWNER_ACCESS: ACCESS } });
  assert.equal((await request('/api/owner/cost', { method: 'POST', body: validCost })).status, 401);
  const headers = await login(request);
  const supply = await request('/api/owner/cost', { method: 'POST', body: validCost, headers });
  assert.equal(supply.status, 200);
  assert.deepEqual(supply.json, { ok: true, supply: '1350.00', profit: null });
  const profit = await request('/api/owner/cost', { method: 'POST', body: { ...validCost, profitMode: 'approved-inputs', netRevenue: '1600.00' }, headers });
  assert.deepEqual(profit.json, { ok: true, supply: '1350.00', profit: '250.00' });
  const invalid = await request('/api/owner/cost', { method: 'POST', body: { ...validCost, destinationCountry: 'SA' }, headers });
  assert.equal(invalid.status, 422);
  assert.deepEqual(invalid.json, { ok: false, code: 'VALIDATION' });
  assert.equal((await request('/api/owner/cost', { method: 'POST', body: validCost, headers: { ...headers, Origin: 'https://other.example' } })).status, 403);
  assert.equal((await request('/api/owner/publish', { method: 'POST', body: {}, headers })).status, 404);
});
