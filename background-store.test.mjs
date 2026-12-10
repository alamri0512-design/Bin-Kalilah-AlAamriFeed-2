import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';

// Run with: node --test background-store.test.mjs
// All fixtures are generated locally. No attached/user images or real credentials
// are read. Every server runs in a fresh process and an isolated temporary root.
const SERVER_URL = new URL('./server.mjs', import.meta.url).href;
const API = '/api/owner/backgrounds';
const SCOPES = ['all', 'cattle', 'camels', 'sheep-goats', 'poultry', 'birds', 'aquaculture', 'raw-materials'];
const ITEM_KEYS = ['id', 'name', 'scope', 'opacity', 'bytes', 'width', 'height'];
const SETTING_KEYS = ['selected', 'visibility', 'glass', 'blur', 'interval', 'mode'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHILD_CODE = `
  const { makeServer } = await import(${JSON.stringify(SERVER_URL)});
  const server = makeServer({
    env: {
      STAGING_OWNER_ACCESS: process.env.STAGING_OWNER_ACCESS,
      STAGING_BACKGROUNDS_DIR: process.env.STAGING_BACKGROUNDS_DIR,
    },
    distDir: process.env.TEST_DIST_DIR,
  });
  server.on('error', () => process.exit(1));
  server.listen(0, '127.0.0.1', () => process.send({ port: server.address().port }));
  process.on('message', message => {
    if (message === 'stop') {
      server.close(() => process.exit(0));
      server.closeIdleConnections?.();
    }
  });
`;

async function startProcess({ root, dist, privateDir, access }) {
  const child = spawn(process.execPath, ['--input-type=module', '--eval', CHILD_CODE], {
    cwd: root,
    env: { ...process.env, STAGING_OWNER_ACCESS: access, STAGING_BACKGROUNDS_DIR: privateDir, TEST_DIST_DIR: dist },
    // Never forward server output: even unexpected logging cannot expose codes.
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  try {
    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error('Local fixture server startup timed out')), 10_000);
      const onMessage = message => {
        if (Number.isInteger(message?.port)) finish(null, message.port);
      };
      const onError = () => finish(new Error('Local fixture server could not start'));
      const onExit = () => finish(new Error('Local fixture server exited before startup'));
      function finish(error, value) {
        clearTimeout(timer);
        child.off('message', onMessage);
        child.off('error', onError);
        child.off('exit', onExit);
        if (error) reject(error); else resolve(value);
      }
      child.on('message', onMessage);
      child.once('error', onError);
      child.once('exit', onExit);
    });
    return { child, port };
  } catch (error) {
    child.kill('SIGKILL');
    throw error;
  }
}

async function stopProcess(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise(resolve => {
    const timer = setTimeout(() => child.kill('SIGKILL'), 5_000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    if (child.connected) child.send('stop', error => { if (error) child.kill('SIGKILL'); });
    else child.kill('SIGKILL');
  });
}

async function fixture(t, { unusableStorage = false } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aegis-background-contract-'));
  const dist = path.join(root, 'dist');
  const privateDir = path.join(root, 'private-backgrounds');
  const access = randomBytes(32).toString('hex');
  let active;
  t.after(async () => {
    await stopProcess(active?.child);
    await fs.rm(root, { recursive: true, force: true });
  });
  await fs.mkdir(dist);
  if (unusableStorage) await fs.writeFile(privateDir, 'A regular file cannot be a storage directory');
  else await fs.mkdir(privateDir, { mode: 0o700 });
  await fs.writeFile(path.join(dist, 'index.html'), '<!doctype html><title>Isolated local fixture</title>');
  const config = { root, dist, privateDir, access };
  active = await startProcess(config);

  function request(url, { method = 'GET', body, rawBody, headers = {} } = {}) {
    return new Promise((resolve, reject) => {
      const data = rawBody !== undefined ? rawBody : body === undefined ? undefined : JSON.stringify(body);
      const req = http.request({
        hostname: '127.0.0.1', port: active.port, path: url, method,
        headers: {
          Connection: 'close',
          ...(data !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
          ...headers,
        },
      }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => {
          const bytes = Buffer.concat(chunks);
          const text = bytes.toString('utf8');
          let json;
          try { json = JSON.parse(text); } catch { /* Images and HEAD need not be JSON. */ }
          resolve({ status: res.statusCode, headers: res.headers, bytes, text, json });
        });
      });
      req.setTimeout(10_000, () => req.destroy(new Error('Local fixture request timed out')));
      req.on('error', reject);
      req.end(data);
    });
  }
  async function login() {
    const response = await request('/api/owner/session', { method: 'POST', body: { accessCode: access } });
    assert.equal(response.status, 200, 'Synthetic owner session must be accepted');
    const first = response.headers['set-cookie']?.[0];
    assert.ok(first, 'Use the first Set-Cookie header');
    assert.match(first, /HttpOnly/i);
    assert.match(first, /SameSite=Strict/i);
    return { Cookie: first.split(';')[0] };
  }
  return {
    request, login, privateDir,
    get origin() { return `http://127.0.0.1:${active.port}`; },
    async restart() {
      const previousPid = active.child.pid;
      await stopProcess(active.child);
      active = await startProcess(config);
      assert.notEqual(active.child.pid, previousPid, 'Persistence must survive a genuinely fresh process');
    },
  };
}

async function image(name = 'generated-pattern.png', seed = 1, width = 32, height = 24) {
  const pixels = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = (y * width + x) * 3;
      pixels[offset] = (x * 7 + seed * 31) % 256;
      pixels[offset + 1] = (y * 11 + seed * 17) % 256;
      pixels[offset + 2] = ((x + y) * 3 + seed * 13) % 256;
    }
  }
  const bytes = await sharp(pixels, { raw: { width, height, channels: 3 } }).png().toBuffer();
  return { file: { name, data: bytes.toString('base64') }, width, height };
}

function stateOf(response) {
  assert.equal(response.json?.ok, true, 'Successful response must contain ok:true');
  const state = response.json.state;
  assert.ok(state && typeof state === 'object');
  assert.deepEqual(Object.keys(state).sort(), ['rev', 'updatedAt', 'items', 'settings'].sort());
  assert.ok(Number.isSafeInteger(state.rev) && state.rev >= 0);
  if (state.rev === 0) {
    assert.equal(state.updatedAt, null, 'Initial revision has no update timestamp');
  } else {
    assert.equal(typeof state.updatedAt, 'string', 'Updated state has an ISO timestamp');
    assert.ok(Number.isFinite(Date.parse(state.updatedAt)), 'Timestamp must be parseable');
    assert.equal(new Date(state.updatedAt).toISOString(), state.updatedAt, 'Timestamp is canonical ISO');
  }
  assert.ok(Array.isArray(state.items));
  assert.deepEqual(Object.keys(state.settings).sort(), [...SCOPES].sort());
  for (const item of state.items) {
    assert.deepEqual(Object.keys(item).sort(), [...ITEM_KEYS].sort(), 'Metadata must expose exactly the public contract fields');
    assert.match(item.id, UUID);
    assert.equal(typeof item.name, 'string');
    assert.ok(SCOPES.includes(item.scope));
    assert.ok(Number.isFinite(item.opacity) && item.opacity >= 0 && item.opacity <= 100);
    for (const key of ['bytes', 'width', 'height']) assert.ok(Number.isSafeInteger(item[key]) && item[key] > 0);
  }
  assert.equal(new Set(state.items.map(item => item.id)).size, state.items.length);
  for (const scope of SCOPES) {
    const setting = state.settings[scope];
    assert.deepEqual(Object.keys(setting).sort(), [...SETTING_KEYS].sort());
    for (const [key, min, max] of [['visibility', 0, 100], ['glass', 0, 60], ['blur', 0, 20], ['interval', 2, 10]]) {
      assert.ok(Number.isFinite(setting[key]) && setting[key] >= min && setting[key] <= max, `${scope}.${key} bounds`);
    }
    assert.ok(['full', 'overlay', 'glass', 'off'].includes(setting.mode));
  }
  return state;
}

async function readState(f, headers) {
  const response = await f.request(API, { headers });
  assert.equal(response.status, 200, 'Background-library GET must exist and be authenticated');
  assert.equal(response.headers['cache-control'], 'no-store');
  return stateOf(response);
}

async function upload(f, headers, state, scope, files) {
  const response = await f.request(`${API}/upload`, { method: 'POST', headers, body: { rev: state.rev, scope, files } });
  assert.ok([200, 201].includes(response.status), 'Valid generated image batch must be accepted');
  const next = stateOf(response);
  assert.ok(next.rev > state.rev, 'Successful upload advances the revision');
  return next;
}

async function patch(f, headers, state, op) {
  const response = await f.request(API, { method: 'PATCH', headers, body: { rev: state.rev, op } });
  assert.equal(response.status, 200, `Valid ${op.type} operation must be accepted`);
  const next = stateOf(response);
  assert.ok(next.rev > state.rev, 'Successful mutation advances the revision');
  return next;
}

async function privateSnapshot(directory) {
  const entries = [];
  async function visit(current, prefix = '') {
    for (const entry of await fs.readdir(current, { withFileTypes: true })) {
      const relative = path.join(prefix, entry.name);
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await visit(full, relative);
      else if (entry.isFile()) entries.push([relative, createHash('sha256').update(await fs.readFile(full)).digest('hex')]);
      else assert.fail('Private generated fixture must not contain links or special files');
    }
  }
  await visit(directory);
  return entries.sort(([a], [b]) => a.localeCompare(b));
}

// The contract does not specify whether selected is one ID or an ID list.
// Preserve the representation advertised by the initial state, then test it exactly.
const selection = (setting, ids) => Array.isArray(setting.selected) ? ids : (ids[0] ?? null);

test('background endpoints require a session, including a known private image UUID', async t => {
  const f = await fixture(t);
  const guessed = '00000000-0000-4000-8000-000000000001';
  for (const [url, method, body] of [
    [API, 'GET'], [API, 'PATCH', { rev: 0, op: { type: 'settings', scope: 'all', patch: { mode: 'off' } } }],
    [`${API}/upload`, 'POST', { rev: 0, scope: 'all', files: [] }],
    [`${API}/image/${guessed}`, 'GET'], [`${API}/image/${guessed}`, 'HEAD'],
  ]) assert.equal((await f.request(url, { method, body })).status, 401, `${method} ${url}`);
  const headers = await f.login();
  const initial = await readState(f, headers);
  const generated = await image();
  const state = await upload(f, headers, initial, 'all', [generated.file]);
  const url = `${API}/image/${state.items[0].id}`;
  for (const method of ['GET', 'HEAD']) {
    const response = await f.request(url, { method });
    assert.equal(response.status, 401, 'Knowing the exposed UUID must not confer access');
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(response.headers['access-control-allow-origin'], undefined);
    if (method === 'HEAD') assert.equal(response.bytes.length, 0);
    else assert.equal(response.json?.ok, false);
  }
});

test('two real images and exact state/image bytes persist across a process restart and fresh session', async t => {
  const f = await fixture(t);
  const headers = await f.login();
  let state = await readState(f, headers);
  assert.deepEqual(state.items, []);
  const generated = [await image('first-pattern.png', 1, 32, 24), await image('second-pattern.png', 2, 40, 28)];
  state = await upload(f, headers, state, 'all', generated.map(value => value.file));
  assert.equal(state.items.length, 2);
  const originals = new Map();
  for (const value of generated) {
    const item = state.items.find(candidate => candidate.name === value.file.name);
    assert.ok(item, 'Original filename metadata is preserved');
    assert.equal(item.scope, 'all');
    assert.equal(item.width, value.width);
    assert.equal(item.height, value.height);
    const response = await f.request(`${API}/image/${item.id}`, { headers });
    assert.equal(response.status, 200);
    assert.match(response.headers['content-type'], /^image\/(png|jpeg|webp|avif)(?:;|$)/);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(response.headers['x-content-type-options'], 'nosniff');
    assert.equal(response.bytes.length, item.bytes, 'Metadata bytes describes the actual stored image');
    const metadata = await sharp(response.bytes).metadata();
    assert.equal(metadata.width, value.width);
    assert.equal(metadata.height, value.height);
    originals.set(item.id, response.bytes);
    const head = await f.request(`${API}/image/${item.id}`, { method: 'HEAD', headers });
    assert.equal(head.status, 200);
    assert.equal(head.bytes.length, 0);
    assert.equal(Number(head.headers['content-length']), item.bytes);
    assert.equal(head.headers['content-type'], response.headers['content-type']);
    assert.equal(head.headers['cache-control'], 'no-store');
  }
  const firstId = state.items[0].id;
  state = await patch(f, headers, state, { type: 'opacity', id: firstId, opacity: 37 });
  assert.equal(state.items.find(item => item.id === firstId).opacity, 37);
  const expectedSettings = {
    selected: selection(state.settings.all, state.items.map(item => item.id)),
    visibility: 61, glass: 42, blur: 13, interval: 7, mode: 'glass',
  };
  state = await patch(f, headers, state, { type: 'settings', scope: 'all', patch: expectedSettings });
  assert.deepEqual(state.settings.all, expectedSettings);
  state = await patch(f, headers, state, { type: 'move', scope: 'all', id: firstId, delta: 1 });
  assert.deepEqual(state.items.map(item => item.id), [...originals.keys()].reverse());
  const expected = structuredClone(state);
  const diskBefore = await privateSnapshot(f.privateDir);
  assert.ok(diskBefore.length > 0, 'Durable private files must exist');
  await f.restart();
  assert.equal((await f.request(API, { headers })).status, 401, 'Old sessions are not persisted');
  const fresh = await f.login();
  assert.deepEqual(await readState(f, fresh), expected, 'All metadata, ordering, settings, revision and timestamp survive restart exactly');
  for (const item of expected.items) {
    const response = await f.request(`${API}/image/${item.id}`, { headers: fresh });
    assert.equal(response.status, 200);
    assert.deepEqual(response.bytes, originals.get(item.id), 'Restart preserves stored image bytes exactly');
  }
  assert.deepEqual(await privateSnapshot(f.privateDir), diskBefore, 'Restart/read must not rewrite the saved store');
});

test('all eight scopes, setting boundaries, opacity, move and remove are supported', async t => {
  const f = await fixture(t);
  const headers = await f.login();
  let state = await readState(f, headers);
  for (const [index, scope] of SCOPES.entries()) {
    const value = await image(`${scope}-pattern.png`, index + 1);
    state = await upload(f, headers, state, scope, [value.file]);
    assert.equal(state.items.find(item => item.name === value.file.name)?.scope, scope);
    for (const bounds of [
      { visibility: 0, glass: 0, blur: 0, interval: 2, mode: 'off' },
      { visibility: 100, glass: 60, blur: 20, interval: 10, mode: 'full' },
      { mode: 'overlay' }, { mode: 'glass' },
    ]) {
      const before = structuredClone(state.settings);
      state = await patch(f, headers, state, { type: 'settings', scope, patch: bounds });
      assert.deepEqual(state.settings[scope], { ...before[scope], ...bounds });
      for (const other of SCOPES.filter(value => value !== scope)) assert.deepEqual(state.settings[other], before[other]);
    }
  }
  const extra = await image('all-extra.png', 12);
  state = await upload(f, headers, state, 'all', [extra.file]);
  const allIds = state.items.filter(item => item.scope === 'all').map(item => item.id);
  state = await patch(f, headers, state, { type: 'move', scope: 'all', id: allIds[1], delta: -1 });
  assert.deepEqual(state.items.filter(item => item.scope === 'all').map(item => item.id), allIds.toReversed());
  const id = allIds[0];
  for (const opacity of [0, 100]) {
    state = await patch(f, headers, state, { type: 'opacity', id, opacity });
    assert.equal(state.items.find(item => item.id === id).opacity, opacity);
  }
  state = await patch(f, headers, state, { type: 'remove', id });
  assert.equal(state.items.some(item => item.id === id), false);
  for (const method of ['GET', 'HEAD']) assert.equal((await f.request(`${API}/image/${id}`, { method, headers })).status, 404);
  await f.restart();
  assert.deepEqual(await readState(f, await f.login()), state, 'Removal and scope settings are durable');
});

test('stale PATCH and upload return 409 with current state and never overwrite it', async t => {
  const f = await fixture(t);
  const headers = await f.login();
  const initial = await readState(f, headers);
  const value = await image();
  const current = await upload(f, headers, initial, 'cattle', [value.file]);
  const disk = await privateSnapshot(f.privateDir);
  for (const [url, method, body] of [
    [API, 'PATCH', { rev: initial.rev, op: { type: 'settings', scope: 'all', patch: { mode: 'off' } } }],
    [`${API}/upload`, 'POST', { rev: initial.rev, scope: 'all', files: [(await image('stale.png', 3)).file] }],
  ]) {
    const response = await f.request(url, { method, headers, body });
    assert.equal(response.status, 409);
    assert.equal(response.json?.ok, false);
    assert.deepEqual(response.json.state, current, 'Conflict includes the complete current state');
    assert.deepEqual(await readState(f, headers), current);
    assert.deepEqual(await privateSnapshot(f.privateDir), disk);
  }
});

test('cross-site and foreign-origin mutations are denied without touching private state', async t => {
  const f = await fixture(t);
  const headers = await f.login();
  const state = await readState(f, headers);
  const value = await image();
  const disk = await privateSnapshot(f.privateDir);
  for (const extra of [
    { Origin: 'https://other.example.invalid' },
    { Origin: 'null' },
    { Origin: `${f.origin}/path` },
    { Origin: f.origin, 'Sec-Fetch-Site': 'cross-site' },
    { 'Sec-Fetch-Site': 'cross-site' },
  ]) {
    for (const [url, method, body] of [
      [API, 'PATCH', { rev: state.rev, op: { type: 'settings', scope: 'all', patch: { mode: 'off' } } }],
      [`${API}/upload`, 'POST', { rev: state.rev, scope: 'all', files: [value.file] }],
    ]) {
      const response = await f.request(url, { method, headers: { ...headers, ...extra }, body });
      assert.equal(response.status, 403);
      assert.equal(response.headers['access-control-allow-origin'], undefined);
    }
  }
  assert.deepEqual(await readState(f, headers), state);
  assert.deepEqual(await privateSnapshot(f.privateDir), disk);
  const accepted = await f.request(API, {
    method: 'PATCH', headers: { ...headers, Origin: f.origin, 'Sec-Fetch-Site': 'same-origin' },
    body: { rev: state.rev, op: { type: 'settings', scope: 'all', patch: { mode: 'overlay' } } },
  });
  assert.equal(accepted.status, 200, 'Same-origin authenticated mutation remains usable');
});

test('invalid image batches reject every file, including earlier valid files, without changing state', async t => {
  const f = await fixture(t);
  const headers = await f.login();
  const initial = await readState(f, headers);
  const good = await image();
  const state = await upload(f, headers, initial, 'all', [good.file]);
  const disk = await privateSnapshot(f.privateDir);
  const invalid = [
    { name: 'fake.png', data: Buffer.from('ordinary text, not an image').toString('base64') },
    { name: 'vector.svg', data: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="blue"/></svg>').toString('base64') },
    { name: 'renamed.png', data: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64') },
    { name: 'bad-base64.png', data: 'not valid base64!?' },
    { name: 'empty.png', data: '' },
    { name: 'truncated.png', data: Buffer.from(good.file.data, 'base64').subarray(0, 16).toString('base64') },
    { name: 'data-url.png', data: `data:image/png;base64,${good.file.data}` },
  ];
  for (const bad of invalid) {
    for (const files of [[good.file, bad], [bad, good.file]]) {
      const response = await f.request(`${API}/upload`, { method: 'POST', headers, body: { rev: state.rev, scope: 'all', files } });
      assert.ok([400, 415, 422].includes(response.status), `Invalid generated ${bad.name} batch is rejected, not a server error`);
      assert.equal(response.json?.ok, false);
      assert.deepEqual(await readState(f, headers), state, 'Malformed batch must be atomic');
      assert.deepEqual(await privateSnapshot(f.privateDir), disk, 'No partial image or state file survives a rejected batch');
    }
  }
});

test('invalid options and ordinary malformed input cannot mutate the background store', async t => {
  const f = await fixture(t);
  const headers = await f.login();
  let state = await readState(f, headers);
  const good = await image();
  state = await upload(f, headers, state, 'cattle', [good.file]);
  const id = state.items[0].id;
  const disk = await privateSnapshot(f.privateDir);
  const invalidOps = [
    ...[['visibility', -1], ['visibility', 101], ['glass', -1], ['glass', 61], ['blur', -1], ['blur', 21], ['interval', 1], ['interval', 11], ['mode', 'unknown'], ['mode', null], ['visibility', '50']]
      .map(([key, value]) => ({ type: 'settings', scope: 'all', patch: { [key]: value } })),
    { type: 'settings', scope: 'unknown', patch: { mode: 'full' } },
    { type: 'opacity', id, opacity: -1 }, { type: 'opacity', id, opacity: 101 }, { type: 'opacity', id, opacity: '50' },
    { type: 'move', scope: 'cattle', id, delta: 0 }, { type: 'move', scope: 'cattle', id, delta: 2 },
    { type: 'move', scope: 'unknown', id, delta: 1 },
    { type: 'remove', id: '../not-an-id' }, { type: 'unknown' }, null,
  ];
  for (const op of invalidOps) {
    const response = await f.request(API, { method: 'PATCH', headers, body: { rev: state.rev, op } });
    assert.ok([400, 404, 422].includes(response.status), 'Invalid option is a controlled client error');
    assert.equal(response.json?.ok, false);
    assert.deepEqual(await readState(f, headers), state);
  }
  for (const body of [
    { rev: state.rev, scope: 'unknown', files: [good.file] },
    { rev: state.rev, scope: 'all', files: [] },
    { rev: state.rev, scope: 'all', files: 'not-a-list' },
    { rev: state.rev, scope: 'all', files: [{ name: 'missing-data.png' }] },
    { rev: state.rev, scope: 'all', files: [null] },
    { rev: state.rev, scope: 'all', files: [{ name: 'bad-data.png', data: 123 }] },
  ]) {
    const response = await f.request(`${API}/upload`, { method: 'POST', headers, body });
    assert.ok([400, 422].includes(response.status));
    assert.equal(response.json?.ok, false);
    assert.deepEqual(await readState(f, headers), state);
  }
  for (const url of [API, `${API}/upload`]) {
    const method = url === API ? 'PATCH' : 'POST';
    assert.equal((await f.request(url, { method, headers, rawBody: '{"rev":' })).status, 400);
    assert.equal((await f.request(url, { method, headers: { ...headers, 'Content-Type': 'text/plain' }, rawBody: '{}' })).status, 415);
  }
  assert.deepEqual(await readState(f, headers), state);
  assert.deepEqual(await privateSnapshot(f.privateDir), disk);
});

test('malformed private image paths fail closed, and no public gallery or publication route exists', async t => {
  const f = await fixture(t);
  const headers = await f.login();
  const initial = await readState(f, headers);
  const good = await image('private-pattern.png');
  const state = await upload(f, headers, initial, 'all', [good.file]);
  const id = state.items[0].id;
  for (const suffix of ['', 'not-a-uuid', '../index.html', '%2e%2e/index.html', '%252e%252e/index.html', '%GG', '%00', '%5cnot-a-file', `${id}/extra`, `${id}.png`, `${id}%2fextra`]) {
    for (const method of ['GET', 'HEAD']) {
      const response = await f.request(`${API}/image/${suffix}`, { method, headers });
      assert.ok([400, 404].includes(response.status), 'Malformed image path must produce a controlled client error');
      assert.equal(response.bytes.includes(Buffer.from('Isolated local fixture')), false);
      if (method === 'HEAD') assert.equal(response.bytes.length, 0);
    }
  }
  for (const url of ['/api/backgrounds', '/api/backgrounds/gallery', `/api/backgrounds/image/${id}`, '/backgrounds', '/gallery', `/backgrounds/${id}`, `/media/${id}`, `/private-backgrounds/${id}`, '/api/owner/backgrounds/gallery']) {
    for (const auth of [{}, headers]) {
      const expected = url === `${API}/gallery` && !auth.Cookie ? 401 : 404;
      assert.equal((await f.request(url, { headers: auth })).status, expected, 'No public gallery or private-store static alias; owner namespace still requires authentication');
    }
  }
  for (const url of ['/publish', '/api/publish', '/api/owner/publish', `${API}/publish`]) {
    assert.equal((await f.request(url, { method: 'POST', headers, body: {} })).status, 404, 'No publication API');
  }
  assert.deepEqual(await readState(f, headers), state);
});


test('unusable private storage returns STORAGE_ERROR without breaking legacy page or owner session routes', async t => {
  const f = await fixture(t, { unusableStorage: true });
  const before = await fs.readFile(f.privateDir);
  const page = await f.request('/');
  assert.equal(page.status, 200, 'Legacy page serving remains available when private storage fails');
  assert.ok(page.text.includes('Isolated local fixture'));
  assert.equal((await f.request(API)).status, 401, 'Storage errors must not bypass authentication');
  const headers = await f.login();
  const value = await image('disk-failure.png');
  for (const [url, method, body] of [
    [API, 'GET'],
    [API, 'PATCH', { rev: 0, op: { type: 'settings', scope: 'all', patch: { mode: 'off' } } }],
    [`${API}/upload`, 'POST', { rev: 0, scope: 'all', files: [value.file] }],
  ]) {
    const response = await f.request(url, { method, headers, body });
    assert.equal(response.status, 500, 'Real filesystem failure is a controlled storage error');
    assert.equal(response.json?.ok, false);
    assert.equal(response.json?.code, 'STORAGE_ERROR', JSON.stringify(response.json));
    assert.equal(response.headers['cache-control'], 'no-store');
  }
  assert.deepEqual(await fs.readFile(f.privateDir), before, 'Failure does not overwrite the obstructing file');
  assert.equal((await f.request('/')).status, 200);
  await f.login();
});

test('uploaded generated JPEG EXIF metadata is stripped from stored image bytes', async t => {
  const f = await fixture(t);
  const headers = await f.login();
  const generated = await image('metadata-source.png');
  const jpeg = await sharp(Buffer.from(generated.file.data, 'base64'))
    .jpeg()
    .withExif({ IFD0: { Artist: 'Synthetic fixture author', ImageDescription: 'Locally generated test pixels' } })
    .toBuffer();
  assert.ok((await sharp(jpeg).metadata()).exif, 'Generated source must actually carry EXIF');
  const state = await upload(f, headers, await readState(f, headers), 'all', [
    { name: 'synthetic-metadata.jpg', data: jpeg.toString('base64') },
  ]);
  const response = await f.request(`${API}/image/${state.items[0].id}`, { headers });
  assert.equal(response.status, 200);
  const metadata = await sharp(response.bytes).metadata();
  assert.equal(metadata.exif, undefined, 'Stored image must not expose source EXIF');
  assert.equal(metadata.width, generated.width);
  assert.equal(metadata.height, generated.height);
});
