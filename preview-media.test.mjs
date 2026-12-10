import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { makeServer } from './server.mjs';

// Local fixtures only: no source secrets, existing databases, shared ports or demo credentials.
const API = '/api/owner/backgrounds';
const SLOTS = ['hero', 'feed', 'salalah', 'swaihan'];
async function fixture(t, { flag = '1', broken = false } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aegis-public-media-'));
  const distDir = path.join(root, 'dist');
  const privateDir = path.join(root, 'private');
  await fs.mkdir(distDir);
  await fs.writeFile(path.join(distDir, 'index.html'), '<!doctype html><title>Generated test</title>');
  if (broken) await fs.writeFile(privateDir, 'blocked fixture');
  const credential = randomBytes(32).toString('hex');
  let server, origin;
  const start = async enabled => {
    server = makeServer({ distDir, backgroundsDir: privateDir, env: { STAGING_OWNER_ACCESS: credential, ...(enabled === undefined ? {} : { STAGING_PUBLIC_MEDIA: enabled }) } });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${server.address().port}`;
  };
  const stop = async () => { await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }); };
  await start(flag);
  t.after(async () => { await stop(); await fs.rm(root, { recursive: true, force: true }); });
  const request = async (url, { method = 'GET', body, cookie, headers = {} } = {}) => {
    const res = await fetch(origin + url, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const bytes = Buffer.from(await res.arrayBuffer());
    let json;
    try { json = JSON.parse(bytes.toString()); } catch {}
    return { status: res.status, headers: res.headers, bytes, json };
  };
  const login = async () => {
    const r = await request('/api/owner/session', { method: 'POST', body: { accessCode: credential } });
    assert.equal(r.status, 200);
    return r.headers.get('set-cookie').split(';')[0];
  };
  return { request, login, privateDir, restart: async enabled => { await stop(); await start(enabled); } };
}
async function upload(f, cookie, state) {
  const source = await sharp({ create: { width: 16, height: 12, channels: 3, background: '#558844' } }).jpeg().withExif({ IFD0: { Artist: 'Generated fixture only' } }).toBuffer();
  const r = await f.request(API + '/upload', { method: 'POST', cookie, body: { rev: state.rev, scope: 'all', files: ['private-sensitive-name.jpg', 'other-private.jpg'].map(name => ({ name, data: source.toString('base64') })) } });
  assert.equal(r.status, 200);
  return r.json.state;
}
async function patch(f, cookie, state, op) {
  const r = await f.request(API, { method: 'PATCH', cookie, body: { rev: state.rev, op } });
  assert.equal(r.status, 200);
  return r.json.state;
}
const slot = (name, id, opacity = 95) => ({ type: 'preview-slot', slot: name, id, opacity });

test('explicit assignments only, four slots, no private metadata, auth, sanitization and revoke', async t => {
  const f = await fixture(t);
  assert.deepEqual((await f.request('/api/preview-media')).json, { slots: {} });
  await assert.rejects(fs.access(f.privateDir), { code: 'ENOENT' });
  assert.equal((await f.request(API)).status, 401);
  const cookie = await f.login();
  let state = (await f.request(API, { cookie })).json.state;
  assert.deepEqual(state.previewSlots, {});
  state = await upload(f, cookie, state);
  const [a, b] = state.items.map(item => item.id);
  assert.deepEqual((await f.request('/api/preview-media')).json, { slots: {} });
  for (const id of [a, b]) {
    assert.equal((await f.request('/api/preview-media/' + id)).status, 404);
    assert.equal((await f.request(API + '/image/' + id)).status, 401);
  }
  assert.equal((await f.request(API, { method: 'PATCH', body: { rev: state.rev, op: slot('hero', a) } })).status, 401);
  assert.equal((await f.request(API, { cookie, method: 'PATCH', headers: { Origin: 'https://foreign.invalid' }, body: { rev: state.rev, op: slot('hero', a) } })).status, 403);
  const privateSettings = structuredClone(state.settings);
  for (const name of SLOTS) state = await patch(f, cookie, state, slot(name, a, 95));
  assert.deepEqual(state.settings, privateSettings);
  const listing = await f.request('/api/preview-media');
  assert.deepEqual(listing.json, { slots: Object.fromEntries(SLOTS.map(name => [name, { url: '/api/preview-media/' + a, opacity: 95 }])) });
  assert.equal(listing.bytes.includes(Buffer.from('private-sensitive-name')), false);
  assert.equal(listing.headers.get('cache-control'), 'no-store');
  assert.equal(listing.headers.get('access-control-allow-origin'), null);
  const image = await f.request('/api/preview-media/' + a);
  assert.equal(image.status, 200);
  assert.equal(image.headers.get('content-type'), 'image/webp');
  assert.equal(image.headers.get('cross-origin-resource-policy'), 'same-origin');
  const metadata = await sharp(image.bytes).metadata();
  assert.equal(metadata.format, 'webp');
  assert.equal(metadata.exif, undefined);
  assert.equal(metadata.xmp, undefined);
  const head = await f.request('/api/preview-media/' + a, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.bytes.length, 0);
  assert.equal(Number(head.headers.get('content-length')), image.bytes.length);
  assert.equal((await f.request('/api/preview-media/' + b)).status, 404);
  assert.equal((await f.request('/api/preview-media', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  for (const suffix of ['../not-an-image', '%2e%2e%2fsecret', a + '/extra', a + '.webp', '%00', 'not-a-uuid']) assert.equal((await f.request('/api/preview-media/' + suffix)).status, 404);
  assert.equal((await f.request('/api/preview-media', { method: 'POST', body: {} })).status, 404);
  assert.equal((await f.request(API, { method: 'PATCH', cookie, body: { rev: state.rev - 1, op: slot('hero', b) } })).status, 409);
  for (const op of [slot('unknown', a), slot('flour', a), slot('pasta', a), slot('hero', b, 101), slot('hero', b, -1), slot('hero', b, '95'), slot('hero', '00000000-0000-4000-8000-000000000000'), { ...slot('hero', a), url: 'https://foreign.invalid/image' }]) assert.equal((await f.request(API, { method: 'PATCH', cookie, body: { rev: state.rev, op } })).status, 422);
  const saved = structuredClone(state);
  await f.restart('1');
  const fresh = await f.login();
  assert.deepEqual((await f.request(API, { cookie: fresh })).json.state, saved);
  assert.equal((await f.request('/api/preview-media/' + a)).status, 200);
  state = await patch(f, fresh, state, slot('hero', b, 37));
  assert.deepEqual((await f.request('/api/preview-media')).json.slots.hero, { url: '/api/preview-media/' + b, opacity: 37 });
  for (const name of SLOTS.slice(1)) state = await patch(f, fresh, state, slot(name, null));
  for (const method of ['GET', 'HEAD']) assert.equal((await f.request('/api/preview-media/' + a, { method })).status, 404);
  assert.equal((await f.request(API + '/image/' + a, { cookie: fresh })).status, 200, 'Revocation must not delete private image');
  state = await patch(f, fresh, state, { type: 'remove', id: b });
  assert.deepEqual(state.previewSlots, {});
  assert.deepEqual((await f.request('/api/preview-media')).json, { slots: {} });
  assert.equal((await f.request('/api/preview-media/' + b)).status, 404);
  state = await patch(f, fresh, state, slot('hero', a));
  await f.restart(undefined);
  assert.deepEqual((await f.request('/api/preview-media')).json, { slots: {} });
  assert.equal((await f.request('/api/preview-media/' + a)).status, 404);
  const disabledCookie = await f.login();
  const disabled = (await f.request(API, { cookie: disabledCookie })).json.state;
  assert.equal('previewSlots' in disabled, false);
  assert.equal((await f.request(API, { method: 'PATCH', cookie: disabledCookie, body: { rev: disabled.rev, op: slot('hero', a) } })).status, 422);
});

test('storage failures return empty public listing and no image data', async t => {
  const f = await fixture(t, { broken: true });
  assert.deepEqual((await f.request('/api/preview-media')).json, { slots: {} });
  assert.equal((await f.request('/api/preview-media/00000000-0000-4000-8000-000000000000')).status, 404);
  const cookie = await f.login();
  assert.equal((await f.request(API, { cookie })).json.code, 'STORAGE_ERROR');
  assert.equal((await f.request('/')).status, 200);
});

test('nonliteral feature flags do not enable public media or initialize storage', async t => {
  for (const flag of ['0', 'true', '01', '']) {
    const f = await fixture(t, { flag });
    assert.deepEqual((await f.request('/api/preview-media')).json, { slots: {} });
    await assert.rejects(fs.access(f.privateDir), { code: 'ENOENT' });
    const cookie = await f.login();
    assert.equal('previewSlots' in (await f.request(API, { cookie })).json.state, false);
  }
});
