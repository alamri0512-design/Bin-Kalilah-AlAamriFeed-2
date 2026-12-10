import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomBytes, scryptSync } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { makeServer } from './server.mjs';

// Throwaway generated fixtures only. Never inspect a live gallery, attachment or launcher.
const API = '/api/owner/backgrounds?studio=1';
const SESSION = '/api/owner/session';
const HOST = 'studio-test.example.invalid';
const FORWARDED = { Host: HOST, Origin: `https://${HOST}`, 'X-Forwarded-Proto': 'https' };
const STUDIO_FILES = ['studio-portal-test.js', 'background-library-test.js', 'studio-portal-test.css'];
const FINANCE_FILES = ['owner-workspace-test.js', 'invoice-portal-test.js', 'invoice-math-test.js'];

async function fixture(t, { flag = '1', publicMedia = '1' } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aegis-studio-test-'));
  const distDir = path.join(root, 'dist');
  await fs.mkdir(path.join(distDir, 'assets'), { recursive: true });
  await fs.writeFile(path.join(distDir, 'index.html'), '<!doctype html><title>Generated studio fixture</title>');
  for (const file of [...STUDIO_FILES, ...FINANCE_FILES]) await fs.writeFile(path.join(distDir, 'assets', file), '/* generated test asset */');
  const access = randomBytes(32).toString('hex');
  const salt = randomBytes(32);
  const env = { STAGING_OWNER_ACCESS: access, STAGING_INVOICE_ACCESS_HASH: `${salt.toString('hex')}:${scryptSync(access, salt, 32).toString('hex')}`, STAGING_INVOICE_HOST: HOST, STAGING_INVOICE_PROXY_ADDRESS: '127.0.0.1', STAGING_STUDIO_PREVIEW: flag, STAGING_PUBLIC_MEDIA: publicMedia };
  const backgroundsDir = path.join(root, 'private');
  let server;
  const start = async () => { server = makeServer({ distDir, backgroundsDir, env }); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); };
  const stop = async () => { if (server?.listening) await new Promise(resolve => server.close(resolve)); };
  await start();
  t.after(async () => { await stop(); await fs.rm(root, { recursive: true, force: true }); });
  const request = (url, { method = 'GET', body, cookie, forwarded = true, headers = {}, localAddress } = {}) => new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({ hostname: '127.0.0.1', port: server.address().port, agent: false, path: url, method, localAddress, headers: { ...(forwarded ? FORWARDED : {}), ...(cookie ? { Cookie: cookie } : {}), ...(data === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }), ...headers } }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk)); res.on('error', reject);
      res.on('end', () => { const bytes = Buffer.concat(chunks); let json; try { json = JSON.parse(bytes.toString()); } catch {} resolve({ status: res.statusCode, headers: res.headers, bytes, json }); });
    });
    req.setTimeout(5000, () => req.destroy(new Error('Fixture timeout'))); req.on('error', reject); req.end(data);
  });
  const login = async (scope = 'studio', cookie) => { const r = await request(SESSION, { method: 'POST', body: { accessCode: access, ...(scope === undefined ? {} : { scope }) }, cookie }); assert.equal(r.status, 200); return r.headers['set-cookie'][0].split(';')[0]; };
  const stream = () => new Promise((resolve, reject) => {
    const chunks = [];
    const req = http.get({ hostname: '127.0.0.1', port: server.address().port, agent: false, path: '/api/preview-media/events', headers: FORWARDED }, res => {
      res.on('error', () => {});
      res.on('data', chunk => { chunks.push(chunk.toString()); if (chunks.join('').includes('event: ready')) resolve({ req, res, chunks, status: res.statusCode }); });
      if (res.statusCode !== 200) { res.resume(); resolve({ req, res, chunks, status: res.statusCode }); }
    }); req.on('error', reject);
  });
  return { request, login, access, backgroundsDir, stream, stop, restart: async () => { await stop(); await start(); } };
}

async function generatedFiles() {
  const width = 1280, height = 960;
  const data = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) { const offset = (y * width + x) * 3; data[offset] = Math.floor(x / width * 255); data[offset + 1] = Math.floor(y / height * 255); data[offset + 2] = x % 64 < 32 ? 210 : 40; }
  const input = await sharp(data, { raw: { width, height, channels: 3 } }).jpeg().withExif({ IFD0: { Artist: 'Synthetic test metadata' } }).toBuffer();
  return ['private-test-original.jpg', 'unselected-private.jpg'].map(name => ({ name, data: input.toString('base64') }));
}
async function initial(f, cookie) { const r = await f.request(API, { cookie }); assert.equal(r.status, 200); return r.json.state; }
async function upload(f, cookie, state, publishSlideshow = false) { const r = await f.request('/api/owner/backgrounds/upload?studio=1', { method: 'POST', cookie, body: { rev: state.rev, scope: 'all', files: await generatedFiles(), publishSlideshow } }); assert.equal(r.status, 200); return r.json.state; }
async function patch(f, cookie, state, op) { const r = await f.request(API, { method: 'PATCH', cookie, body: { rev: state.rev, op } }); assert.equal(r.status, 200); return r.json.state; }
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

test('studio is opt-in, pinned HTTPS only on the remote channel, and never unlocks finance', async t => {
  const f = await fixture(t);
  const cookie = await f.login();
  const session = await f.request('/api/owner/tabs', { cookie });
  assert.equal(session.json.scope, 'studio'); assert.ok(session.json.remainingMs > 0);
  const state = await initial(f, cookie); assert.deepEqual(state.studio.groups, []);
  for (const file of STUDIO_FILES) assert.equal((await f.request('/assets/' + file, { cookie })).status, 200);
  for (const file of FINANCE_FILES) for (const method of ['GET', 'HEAD']) assert.equal((await f.request('/assets/' + file, { cookie, method })).status, 401);
  for (const [url, method, body] of [['/api/owner/cost', 'POST', {}], ['/api/owner/draft', 'GET'], ['/api/owner/draft', 'PUT', {}], ['/api/owner/telemetry', 'GET']]) assert.equal((await f.request(url, { cookie, method, body })).status, 401);
  assert.equal((await f.request(SESSION, { cookie, forwarded: false })).status, 401);
  for (const headers of [{ Host: 'other.example.invalid' }, { 'X-Forwarded-Proto': 'http' }]) assert.ok([401, 403].includes((await f.request(SESSION, { cookie, headers })).status));
  assert.equal((await f.request(SESSION, { cookie, localAddress: '127.0.0.2' })).status, 401);
  assert.equal((await f.request(API, { cookie, headers: { Origin: 'https://foreign.example.invalid' } })).status, 403);
  for (const file of STUDIO_FILES) assert.equal((await f.request('/assets/' + file)).status, 401);
  const invoice = await f.login('invoice');
  assert.equal((await f.request(SESSION, { cookie: invoice })).json.scope, 'invoice');
  assert.equal((await f.request(API, { cookie: invoice })).status, 401);
  for (const file of STUDIO_FILES) assert.equal((await f.request('/assets/' + file, { cookie: invoice })).status, 401);
  for (const file of FINANCE_FILES.filter(file => file.startsWith('invoice'))) assert.equal((await f.request('/assets/' + file, { cookie: invoice })).status, 200);
});

test('unknown, nonliteral and escalating scopes are rejected; successful switching revokes old token', async t => {
  const f = await fixture(t);
  let cookie = await f.login();
  for (const scope of ['admin', '', null, ['studio'], 'owner']) {
    const r = await f.request(SESSION, { method: 'POST', cookie, body: { accessCode: f.access, scope } });
    assert.equal(r.status, scope === 'owner' ? 401 : 422);
    assert.equal(r.headers['set-cookie'], undefined);
    assert.equal((await f.request(SESSION, { cookie })).status, 200);
    cookie = await f.login('studio', cookie);
  }
  const wrong = await f.request(SESSION, { method: 'POST', cookie, body: { accessCode: 'wrong-generated-code', scope: 'invoice' } });
  assert.equal(wrong.status, 401); assert.equal((await f.request(SESSION, { cookie })).status, 200);
  const invoice = await f.login('invoice', cookie);
  assert.equal((await f.request(SESSION, { cookie })).status, 401);
  const studio = await f.login('studio', invoice);
  assert.equal((await f.request(SESSION, { cookie: invoice })).status, 401);
  assert.equal((await f.request(SESSION, { cookie: studio })).json.scope, 'studio');
  for (const flag of [null, '0', 'true', '01']) {
    const disabled = await fixture(t, { flag });
    const denied = await disabled.request(SESSION, { method: 'POST', body: { accessCode: disabled.access, scope: 'studio' } });
    assert.equal(denied.status, 401);
    const legacy = await disabled.login('invoice'); assert.equal((await disabled.request(SESSION, { cookie: legacy })).json.scope, 'invoice');
  }
});

test('private uploads require selection, publish as grouped derivatives, crop durably and revoke immediately', async t => {
  const f = await fixture(t); let cookie = await f.login();
  assert.deepEqual((await f.request('/api/preview-media?studio=1')).json, { slots: {} });
  await assert.rejects(fs.access(f.backgroundsDir), { code: 'ENOENT' });
  let state = await upload(f, cookie, await initial(f, cookie));
  const [a, b] = state.items.map(item => item.id), group = state.studio.groups[0].id;
  const original = (await f.request('/api/owner/backgrounds/image/' + a, { cookie })).bytes;
  assert.deepEqual((await f.request('/api/preview-media?studio=1')).json.studio.groups, []);
  for (const id of [a, b]) assert.equal((await f.request('/api/preview-media/' + id)).status, 404);
  state = await patch(f, cookie, state, { type: 'playlist', group, images: [{ id: a, opacity: 37 }] });
  const feed = (await f.request('/api/preview-media?studio=1')).json;
  assert.deepEqual(feed.slots, {}); assert.equal(feed.studio.intervalMs, 2000);
  assert.equal(feed.studio.groups.length, 1); assert.equal(feed.studio.groups[0].images.length, 1); assert.equal(feed.studio.groups[0].images[0].opacity, 37);
  assert.equal(JSON.stringify(feed).includes('private-test-original'), false); assert.equal(JSON.stringify(feed).includes(b), false);
  assert.equal((await f.request('/api/preview-media/' + b + '?size=mobile')).status, 404);
  for (const size of ['source', 'thumb', 'raw', '../private']) assert.equal((await f.request('/api/preview-media/' + a + '?size=' + size)).status, 404);
  const mobile = await f.request(feed.studio.groups[0].images[0].mobileUrl), desktop = await f.request(feed.studio.groups[0].images[0].url);
  const mm = await sharp(mobile.bytes).metadata(), dm = await sharp(desktop.bytes).metadata();
  assert.ok(mm.width <= 768); assert.ok(dm.width <= 1600); assert.equal(mm.width / mm.height, 9 / 16); assert.equal(mm.exif, undefined); assert.equal(dm.exif, undefined);
  assert.ok(mobile.bytes.length < original.length); assert.ok(desktop.bytes.length < original.length);
  const oldRevision = state.rev;
  state = await patch(f, cookie, state, { type: 'frame', id: a, frame: { x: 100, y: 0, zoom: 200 } });
  const nextFeed = (await f.request('/api/preview-media?studio=1')).json;
  assert.notEqual(nextFeed.studio.groups[0].images[0].url, feed.studio.groups[0].images[0].url);
  const cropped = await f.request(nextFeed.studio.groups[0].images[0].url); assert.notDeepEqual(cropped.bytes, desktop.bytes);
  assert.deepEqual((await f.request('/api/owner/backgrounds/image/' + a, { cookie })).bytes, original, 'Framing never changes the retained private source');
  const head = await f.request(nextFeed.studio.groups[0].images[0].url, { method: 'HEAD' }); assert.equal(head.bytes.length, 0); assert.equal(Number(head.headers['content-length']), cropped.bytes.length);
  const stale = await f.request(API, { method: 'PATCH', cookie, body: { rev: oldRevision, op: { type: 'frame', id: a, frame: { x: 0, y: 0, zoom: 100 } } } });
  assert.equal(stale.status, 409); assert.deepEqual(stale.json.state, state);
  for (const op of [{ type: 'frame', id: a, frame: { x: -1, y: 50, zoom: 100 } }, { type: 'frame', id: a, frame: { x: 50, y: 50, zoom: 301 } }, { type: 'playlist', group, images: [{ id: a, opacity: 101 }] }, { type: 'playlist', group, images: [{ id: a, opacity: 30 }, { id: a, opacity: 40 }] }]) assert.equal((await f.request(API, { method: 'PATCH', cookie, body: { rev: state.rev, op } })).status, 422);
  await f.restart(); cookie = await f.login(); assert.deepEqual(await initial(f, cookie), state);
  state = await patch(f, cookie, state, { type: 'playlist', group, images: [] });
  for (const method of ['GET', 'HEAD']) assert.equal((await f.request('/api/preview-media/' + a, { method })).status, 404);
  assert.deepEqual((await f.request('/api/preview-media?studio=1')).json.studio.groups, []);
  assert.deepEqual((await f.request('/api/owner/backgrounds/image/' + a, { cookie })).bytes, original);
  state = await upload(f, cookie, state, true); assert.equal((await f.request('/api/preview-media?studio=1')).json.studio.groups[0].images.length, 2, 'The explicit publish upload action selects its entire batch');
  const published = state.studio.groups.find(group => group.images.some(image => image.published));
  state = await patch(f, cookie, state, { type: 'remove', id: published.images[0].id });
  assert.equal((await f.request('/api/preview-media?studio=1')).json.studio.groups[0].images.length, 1);
});

test('SSE notifications contain no private data, connections are bounded and close drains streams', async t => {
  const f = await fixture(t); const cookie = await f.login();
  const stream = await f.stream(); assert.equal(stream.status, 200);
  let state = await initial(f, cookie);
  state = await patch(f, cookie, state, { type: 'settings', scope: 'all', patch: { visibility: 71 } });
  for (let i = 0; i < 30 && !stream.chunks.join('').includes('event: change'); i++) await delay(10);
  assert.match(stream.chunks.join(''), /event: change\ndata: \{\}/); assert.equal(stream.chunks.join('').includes('visibility'), false);
  const streams = [stream]; for (let i = 1; i < 64; i++) streams.push(await f.stream());
  const limit = await f.stream(); assert.equal(limit.status, 503);
  streams[0].req.destroy(); await delay(30);
  const replacement = await f.stream(); assert.equal(replacement.status, 200);
  const ended = new Promise(resolve => replacement.res.once('end', resolve));
  await Promise.race([f.stop(), delay(2000).then(() => { throw new Error('SSE shutdown did not drain'); })]);
  await ended;
});

test('disabled public media cannot publish or create anonymous streams', async t => {
  const f = await fixture(t, { publicMedia: '0' }); const cookie = await f.login();
  assert.equal((await f.request('/api/preview-media/events')).status, 204);
  const state = await initial(f, cookie); assert.equal('previewSlots' in state, false);
  const upload = await f.request('/api/owner/backgrounds/upload?studio=1', { method: 'POST', cookie, body: { rev: state.rev, scope: 'all', files: await generatedFiles(), publishSlideshow: true } });
  assert.equal(upload.status, 422); assert.deepEqual((await f.request('/api/preview-media?studio=1')).json, { slots: {} });
});

test('concurrent first-load derivative requests queue without transient missing images', async t => {
  const f = await fixture(t); const cookie = await f.login();
  const state = await initial(f, cookie);
  const data = await sharp({ create: { width: 96, height: 64, channels: 3, background: '#458855' } }).png().toBuffer();
  const r = await f.request('/api/owner/backgrounds/upload?studio=1', { method: 'POST', cookie, body: { rev: state.rev, scope: 'all', publishSlideshow: true, files: Array.from({ length: 8 }, (_, index) => ({ name: `synthetic-${index}.png`, data: data.toString('base64') })) } });
  assert.equal(r.status, 200);
  const results = await Promise.all(r.json.state.items.flatMap(item => ['desktop', 'mobile', 'mobile-wide'].map(size => f.request('/api/preview-media/' + item.id + '?size=' + size))));
  for (const result of results) { assert.equal(result.status, 200); assert.equal((await sharp(result.bytes).metadata()).format, 'webp'); }
});
