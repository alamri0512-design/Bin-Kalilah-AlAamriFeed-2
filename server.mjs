import http from 'node:http';
import { randomBytes, timingSafeEqual, createHash, scryptSync } from 'node:crypto';
import { isIP } from 'node:net';
import { promises as fs, constants } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { calculateCost } from './cost.mjs';
import { createBackgroundStore, BACKGROUND_LIMITS } from './background-store.mjs';
import { createPreviewTelemetry } from './integration/telemetry.mjs';
import { FEED_CATEGORY_IDS } from './integration/feed-scope.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const STAGED_CATEGORIES = FEED_CATEGORY_IDS;
const EMIRATES = new Set(['AD', 'DXB', 'SHJ', 'AJM', 'UAQ', 'RAK', 'FUJ']);
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.avif': 'image/avif', '.gif': 'image/gif', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.mp3': 'audio/mpeg', '.mp4': 'video/mp4', '.webm': 'video/webm', '.pdf': 'application/pdf' };
const GENERATED_VOICE = /^media\/assistant-voice\/[a-zA-Z0-9][a-zA-Z0-9_-]*\.mp3$/;
const HOSTNAME = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/;
const COOKIE = 'aegis_staging_owner';
const SESSION_MS = 30 * 60 * 1000;
const inside = (base, candidate) => candidate === base || candidate.startsWith(base + path.sep);
const loopback = address => address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
const digest = value => createHash('sha256').update(value).digest();

/** Preview by default. Explicit release hosts must be served behind a local HTTPS reverse proxy. */
export function makeServer({ distDir = path.join(HERE, 'dist'), env = process.env, stagedCategories = STAGED_CATEGORIES, now = Date.now, backgroundsDir = env.STAGING_BACKGROUNDS_DIR } = {}) {
  const dist = path.resolve(distDir);
  const publicHost = env.AEGIS_PUBLIC_HOST;
  const ownerHost = env.AEGIS_OWNER_HOST;
  const releaseMode = publicHost !== undefined || ownerHost !== undefined;
  if (releaseMode && (!HOSTNAME.test(publicHost ?? '') || !HOSTNAME.test(ownerHost ?? '') || publicHost === ownerHost || !path.isAbsolute(backgroundsDir ?? '') || env.STAGING_PUBLIC_MEDIA !== '1' || env.STAGING_STUDIO_PREVIEW !== '1')) {
    throw new Error('Release requires separate HTTPS hosts, Studio and an absolute private storage path.');
  }
  const categories = new Set(STAGED_CATEGORIES.filter(id => stagedCategories.includes(id)));
  const sessions = new Map();
  const attempts = new Map();
  const publicMedia = env.STAGING_PUBLIC_MEDIA === '1';
  const studioPreview = env.STAGING_STUDIO_PREVIEW === '1';
  const mediaClients = new Set();
  const notifyMedia = () => { for (const client of mediaClients) { if (!client.write('event: change\ndata: {}\n\n')) client.end(); } };
  const telemetryEnabled = env.STAGING_TELEMETRY === '1';
  const telemetry = createPreviewTelemetry({ enabled: telemetryEnabled, now });
  // Lazy private SQLite storage. Public reads never initialize a fresh gallery.
  const backgrounds = createBackgroundStore({ directory: backgroundsDir, distDir: dist, now, publicMedia });
  let activeUploads = 0;
  // Capture configuration at startup; access codes are never included in responses or logs.
  const ownerAccess = typeof env.STAGING_OWNER_ACCESS === 'string' && env.STAGING_OWNER_ACCESS.length >= 24 && env.STAGING_OWNER_ACCESS.length <= 1024 ? env.STAGING_OWNER_ACCESS : null;
  if (releaseMode && !ownerAccess) throw new Error('Release requires a separate strong owner credential.');
  const invoiceHash = /^([a-f\d]{64}):([a-f\d]{64})$/.exec(env.STAGING_INVOICE_ACCESS_HASH ?? '');
  const invoiceHost = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(env.STAGING_INVOICE_HOST ?? '') ? env.STAGING_INVOICE_HOST : null;
  const invoiceProxy = isIP(env.STAGING_INVOICE_PROXY_ADDRESS ?? '') ? env.STAGING_INVOICE_PROXY_ADDRESS : null;
  const invoiceAllowed = !releaseMode && Boolean(invoiceHash && invoiceHost && invoiceProxy);
  const send = (res, status, data, extra = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra });
    res.end(JSON.stringify(data));
  };
  const invoiceForwarded = req => invoiceAllowed && (req.socket.remoteAddress === invoiceProxy || req.socket.remoteAddress === '::ffff:' + invoiceProxy) && req.headers.host === invoiceHost && req.headers['x-forwarded-proto'] === 'https';
  const secure = req => Boolean(req.socket.encrypted) || (loopback(req.socket.remoteAddress) && req.headers['x-forwarded-proto'] === 'https') || invoiceForwarded(req);
  const cookie = (req, token, maxAge) => `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure(req) ? '; Secure' : ''}`;
  const authorized = req => {
    if (releaseMode && req.headers.host !== ownerHost) return false;
    const scope = invoiceForwarded(req) ? 'invoice' : req.socket.encrypted || loopback(req.socket.remoteAddress) ? 'owner' : null;
    if (!scope) return false;
    const values = (req.headers.cookie || '').split(';').map(v => v.trim()).filter(v => v.startsWith(COOKIE + '='));
    if (values.length !== 1) return false;
    const token = values[0].slice(COOKIE.length + 1);
    if (!/^[a-f0-9]{64}$/.test(token)) return false;
    const session = sessions.get(token);
    if (!session || session.expiry <= now()) { sessions.delete(token); return false; }
    if (session.scope === 'studio') return studioPreview && session.transport === scope ? session : false;
    return session.scope === scope ? session : false;
  };
  const readBody = async (req, limit = 16384, gallery = false) => {
    if (!(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) throw { status: 415, code: gallery ? 'VALIDATION' : 'JSON_REQUIRED' };
    const length = req.headers['content-length'];
    if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > limit)) throw { status: 413, code: 'BODY_TOO_LARGE' };
    let size = 0;
    const chunks = [];
    for await (const chunk of req) {
      size += chunk.length;
      if (size > limit) throw { status: 413, code: 'BODY_TOO_LARGE' };
      chunks.push(chunk);
    }
    try {
      const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error();
      return data;
    } catch { throw { status: 400, code: gallery ? 'VALIDATION' : 'INVALID_JSON' }; }
  };
  const text = (value, min, max) => typeof value === 'string' && value.trim().length >= min && value.trim().length <= max && !/[\x00-\x1f\x7f]/.test(value);
  async function staticFile(req, res, pathname) {
    let decoded;
    try { decoded = decodeURIComponent(pathname); } catch { return send(res, 404, { ok: false, code: 'NOT_FOUND' }); }
    const parts = decoded.split('/');
    if (decoded.includes('//') || decoded.includes('\\') || decoded.includes('%') || parts.some(p => p.startsWith('.') || /[\x00-\x1f\x7f]/.test(p))) return send(res, 404, { ok: false, code: 'NOT_FOUND' });
    const relative = decoded === '/' || decoded === '/index.html' ? 'index.html' : decoded.slice(1);
    const extension = path.extname(relative).toLowerCase();
    if ((relative !== 'index.html' && !/^(assets|media)\/.+/.test(relative)) || !MIME[extension] || extension === '.html' && relative !== 'index.html') return send(res, 404, { ok: false, code: 'NOT_FOUND' });
    if (extension === '.mp3' && !GENERATED_VOICE.test(relative)) return send(res, 404, { ok: false, code: 'NOT_FOUND' });
    const filename = path.resolve(dist, relative);
    if (!inside(dist, filename)) return send(res, 404, { ok: false, code: 'NOT_FOUND' });
    if (/^assets\/owner-workspace-[^/]+\.js$/.test(relative) && authorized(req)?.scope !== 'owner') return send(res, 401, { ok: false, code: 'UNAUTHORIZED' });
    if (/^assets\/invoice-[\w-]+\.js$/.test(relative) && !['owner', 'invoice'].includes(authorized(req)?.scope)) return send(res, 401, { ok: false, code: 'UNAUTHORIZED' });
    if (/^assets\/(?:studio-portal|studio-workspace|background-library)-[^/]+\.(?:js|css)$/.test(relative) && !['owner', 'studio'].includes(authorized(req)?.scope)) return send(res, 401, { ok: false, code: 'UNAUTHORIZED' });
    try {
      let current = dist;
      for (const part of ['', ...relative.split('/')]) {
        if (part) current = path.join(current, part);
        if ((await fs.lstat(current)).isSymbolicLink()) throw new Error('Symlink denied');
      }
      if (!inside(await fs.realpath(dist), await fs.realpath(filename))) throw new Error('Outside static root');
      const handle = await fs.open(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const stat = await handle.stat();
        if (!stat.isFile()) throw new Error('Not a file');
        let length = stat.size;
        let content = req.method === 'HEAD' ? null : await handle.readFile();
        if (releaseMode && relative === 'index.html') {
          const source = content ?? await handle.readFile();
          const edition = req.headers.host === publicHost ? 'customer' : 'owner';
          const html = source.toString('utf8').replace('<html lang="ar" dir="rtl">', `<html lang="ar" dir="rtl" data-aegis-edition="${edition}">`).replace('Aegis Command | معاينة بن كليلة العامري', 'بن كليلة العامري | الأعلاف ومشتقاتها');
          if (!html.includes(`data-aegis-edition="${edition}"`)) throw new Error('Release entry is missing its edition marker');
          length = Buffer.byteLength(html);
          if (req.method !== 'HEAD') content = html;
        }
        res.writeHead(200, { 'Content-Type': MIME[extension], 'Content-Length': length, 'Cache-Control': 'no-store' });
        res.end(content);
      } finally { await handle.close(); }
    } catch { if (!res.headersSent) send(res, 404, { ok: false, code: 'NOT_FOUND' }); else res.end(); }
  }
  const server = http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    const customerHost = releaseMode && req.headers.host === publicHost;
    const previewFrame = !customerHost && /^\/(?:index\.html)?\?preview=(?:ar|en)(?:&|$)/.test(req.url||'');
    res.setHeader('Content-Security-Policy', `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; media-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-src 'self'; frame-ancestors ${previewFrame ? "'self'" : "'none'"}; form-action 'self'`);
    res.setHeader('X-Robots-Tag','noindex, nofollow');
    try {
      // Inspect raw paths before any URL normalization can remove traversal segments.
      const pathname = (req.url || '').split('?')[0];
      if (telemetryEnabled && pathname !== '/api/owner/telemetry') res.once('finish', () => telemetry.completion(res.statusCode));
      if (!pathname.startsWith('/') || pathname.startsWith('//')) return send(res, 400, { ok: false, code: 'BAD_REQUEST' });
      if (releaseMode && (![publicHost, ownerHost].includes(req.headers.host) || !secure(req))) return send(res, 404, { ok: false, code: 'NOT_FOUND' });
      const query = new URLSearchParams((req.url || '').split('?').slice(1).join('?'));
      const fullStudio = query.get('studio') === '1';
      const galleryState = async state => fullStudio ? backgrounds.studioState(state) : state;
      const galleryRoute = pathname === '/api/owner/backgrounds' || pathname.startsWith('/api/owner/backgrounds/');
      const previewMediaRoute = pathname === '/api/preview-media' || pathname.startsWith('/api/preview-media/');
      if (customerHost && ((pathname.startsWith('/api/') && !previewMediaRoute) || !['GET', 'HEAD'].includes(req.method))) return send(res, 404, { ok: false, code: 'NOT_FOUND' });
      // Gallery reads and image bytes also follow the owner cross-origin guard.
      if (galleryRoute || previewMediaRoute || !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
        if (req.headers['sec-fetch-site'] === 'cross-site') return send(res, 403, { ok: false, code: 'ORIGIN_DENIED' });
        if (req.headers.origin) {
          let origin;
          try { origin = new URL(req.headers.origin); } catch { return send(res, 403, { ok: false, code: 'ORIGIN_DENIED' }); }
          const expected = `${secure(req) ? 'https' : 'http'}://${req.headers.host}`;
          if (origin.origin !== expected || req.headers.origin !== origin.origin) return send(res, 403, { ok: false, code: 'ORIGIN_DENIED' });
        }
      }
      if (pathname === '/api/owner/telemetry' && req.method === 'GET') {
        if (authorized(req)?.scope !== 'owner') return send(res, 401, { ok: false, code: 'UNAUTHORIZED' });
        return send(res, 200, { ok: true, metrics: telemetry.snapshot() });
      }
      if (previewMediaRoute) {
        if (!['GET', 'HEAD'].includes(req.method)) return send(res, 404, { ok: false, code: 'NOT_FOUND' });
        if (pathname === '/api/preview-media/events') {
          if (!publicMedia || req.method === 'HEAD') { res.writeHead(204, { 'Cache-Control': 'no-store' }); return res.end(); }
          if (mediaClients.size >= 64) return send(res, 503, { ok: false, code: 'STREAM_LIMIT' });
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no', Connection: 'keep-alive' });
          res.write('retry: 3000\nevent: ready\ndata: {}\n\n');
          mediaClients.add(res);
          const heartbeat = setInterval(() => { if (!res.write(': keepalive\n\n')) res.end(); }, 25_000);
          const lifetime = setTimeout(() => res.end(), 15 * 60_000);
          const cleanup = () => { clearInterval(heartbeat); clearTimeout(lifetime); mediaClients.delete(res); };
          req.once('aborted', cleanup);
          res.once('close', cleanup);
          return;
        }
        if (pathname === '/api/preview-media') {
          const payload = publicMedia ? await backgrounds.previewMedia({ studio: fullStudio }) : { slots: {} };
          if (req.method === 'HEAD') { res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(); }
          return send(res, 200, payload);
        }
        const image = publicMedia ? await backgrounds.previewImage(pathname.slice('/api/preview-media/'.length), { head: req.method === 'HEAD', size: query.get('size') || 'desktop' }) : null;
        if (!image) return send(res, 404, { ok: false, code: 'NOT_FOUND' });
        res.writeHead(200, { 'Content-Type': image.type, 'Content-Length': image.bytes, 'Cache-Control': 'no-store' });
        return res.end(image.data);
      }
      if (galleryRoute) {
        const hasSession = () => ['owner', 'studio'].includes(authorized(req)?.scope);
        if (!hasSession()) return send(res, 401, { ok: false, code: 'UNAUTHORIZED' });
        if (pathname === '/api/owner/backgrounds' && req.method === 'GET') {
          const state = await galleryState(await backgrounds.getState());
          return hasSession() ? send(res, 200, { ok: true, state }) : send(res, 401, { ok: false, code: 'UNAUTHORIZED' });
        }
        if (pathname === '/api/owner/backgrounds/upload' && req.method === 'POST') {
          if (activeUploads >= 2) return send(res, 429, { ok: false, code: 'UPLOAD_BUSY' });
          activeUploads++;
          try {
            const body = await readBody(req, BACKGROUND_LIMITS.jsonBytes, true);
            if (!hasSession()) return send(res, 401, { ok: false, code: 'UNAUTHORIZED' });
            const state = await galleryState(await backgrounds.upload(body, hasSession));
            notifyMedia();
            return send(res, 200, { ok: true, state });
          } finally { activeUploads--; }
        }
        if (pathname === '/api/owner/backgrounds' && req.method === 'PATCH') {
          const body = await readBody(req, 16384, true);
          if (!hasSession()) return send(res, 401, { ok: false, code: 'UNAUTHORIZED' });
          const state = await galleryState(await backgrounds.patch(body, hasSession));
          notifyMedia();
          return send(res, 200, { ok: true, state });
        }
        if (pathname.startsWith('/api/owner/backgrounds/image/') && ['GET', 'HEAD'].includes(req.method)) {
          const id = pathname.slice('/api/owner/backgrounds/image/'.length);
          const image = query.has('size') ? await backgrounds.derivative(id, { head: req.method === 'HEAD', size: query.get('size') }) : await backgrounds.image(id, { head: req.method === 'HEAD' });
          if (!hasSession()) return send(res, 401, { ok: false, code: 'UNAUTHORIZED' });
          if (!image) return send(res, 404, { ok: false, code: 'NOT_FOUND' });
          res.writeHead(200, { 'Content-Type': image.type, 'Content-Length': image.bytes, 'Cache-Control': 'no-store' });
          return res.end(image.data);
        }
        return send(res, 404, { ok: false, code: 'NOT_FOUND' });
      }
      if (pathname === '/api/inquiries' && req.method === 'POST') {
        const body = await readBody(req);
        if (body.country !== 'AE') return send(res, 422, { ok: false, code: 'UAE_ONLY' });
        const categoryProvided = body.category !== undefined;
        const validCategory = !categoryProvided || Array.isArray(body.category) && body.category.length === 1 && categories.has(body.category[0]);
        const validQuantity = body.quantity === undefined || categoryProvided && typeof body.quantity === 'string' && /^[1-9]\d{0,8}$/.test(body.quantity);
        const email = text(body.contact, 5, 160) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.contact.trim());
        const phone = text(body.contact, 5, 160) && /^\+?[\d ()-]{7,40}$/.test(body.contact.trim()) && body.contact.replace(/\D/g, '').length >= 7;
        const validContact = body.contactMethod === 'email' ? email : body.contactMethod === 'phone' && phone;
        if (!EMIRATES.has(body.emirate) || !text(body.name, 2, 100) || !validContact || !text(body.address, 5, 500) || !validCategory || !validQuantity || Object.keys(body).some(key => !['name', 'contact', 'contactMethod', 'country', 'emirate', 'address', 'category', 'quantity'].includes(key))) return send(res, 422, { ok: false, code: 'INVALID_INQUIRY' });
        return send(res, 503, { ok: false, code: 'PREVIEW_ONLY' });
      }
      if (pathname === '/api/owner/session' && req.method === 'POST') {
        const remoteInvoice = invoiceForwarded(req);
        if (!remoteInvoice && !req.socket.encrypted && !loopback(req.socket.remoteAddress)) return send(res, 403, { ok: false, code: 'LOCAL_ONLY' });
        if (remoteInvoice && req.headers.origin !== `https://${invoiceHost}`) return send(res, 403, { ok: false, code: 'ORIGIN_DENIED' });
        const key = remoteInvoice ? 'invoice-forwarder' : req.socket.remoteAddress;
        const time = now();
        const windowMs = remoteInvoice ? 600_000 : 60_000;
        for (const [ip, entry] of attempts) if (entry.until <= time) attempts.delete(ip);
        const entry = attempts.get(key) || { count: 0, until: time + windowMs };
        if (entry.count >= 5) return send(res, 429, { ok: false, code: 'RATE_LIMITED' }, { 'Retry-After': String(remoteInvoice ? Math.ceil((entry.until-time)/1000) : 60) });
        entry.count += 1;
        attempts.set(key, entry);
        const body = await readBody(req);
        if ('scope' in body && !['owner', 'invoice', 'studio'].includes(body.scope)) return send(res, 422, { ok: false, code: 'VALIDATION' });
        const requestedScope = body.scope || (remoteInvoice ? 'invoice' : 'owner');
        if (requestedScope === 'studio' && !studioPreview || requestedScope !== 'studio' && requestedScope !== (remoteInvoice ? 'invoice' : 'owner')) return send(res, 401, { ok: false, code: 'UNAUTHORIZED' });
        const supplied = typeof body.accessCode === 'string' && body.accessCode.length <= 1024 ? body.accessCode : '';
        const configured = remoteInvoice || ownerAccess;
        const matches = remoteInvoice ? timingSafeEqual(scryptSync(supplied, Buffer.from(invoiceHash[1], 'hex'), 32), Buffer.from(invoiceHash[2], 'hex')) : timingSafeEqual(digest(supplied), digest(ownerAccess || 'disabled'));
        if (!configured || !matches) return send(res, 401, { ok: false, code: configured ? 'UNAUTHORIZED' : 'OWNER_DISABLED' });
        if (remoteInvoice) attempts.delete(key);
        // A successful role switch replaces, rather than leaves behind, an authorized session.
        if (authorized(req)) {
          const previous = (req.headers.cookie || '').split(';').map(value => value.trim()).find(value => value.startsWith(COOKIE + '='))?.slice(COOKIE.length + 1);
          sessions.delete(previous);
        }
        for (const [token, session] of sessions) if (session.expiry <= time) sessions.delete(token);
        if (sessions.size >= 1000) return send(res, 503, { ok: false, code: 'SESSION_LIMIT' });
        const token = randomBytes(32).toString('hex');
        sessions.set(token, { expiry: time + SESSION_MS, draft: null, scope: requestedScope, transport: remoteInvoice ? 'invoice' : 'owner' });
        return send(res, 200, requestedScope === 'owner' ? { ok: true } : { ok: true, scope: requestedScope }, { 'Set-Cookie': cookie(req, token, SESSION_MS / 1000) });
      }
      if ((pathname === '/api/owner/session' && ['GET', 'DELETE'].includes(req.method)) || pathname === '/api/owner/tabs' && req.method === 'GET') {
        const session = authorized(req);
        if (!session) return send(res, 401, { ok: false, code: 'UNAUTHORIZED' });
        if (req.method === 'DELETE') {
          const token = (req.headers.cookie || '').split(';').map(v => v.trim()).find(v => v.startsWith(COOKIE + '='))?.slice(COOKIE.length + 1);
          sessions.delete(token);
          return send(res, 200, { ok: true }, { 'Set-Cookie': cookie(req, '', 0) });
        }
        return send(res, 200, session.scope !== 'owner' ? { ok: true, scope: session.scope, remainingMs: Math.max(0, session.expiry - now()) } : { ok: true });
      }
      if (pathname === '/api/owner/draft' && ['GET', 'PUT'].includes(req.method)) {
        const session = authorized(req);
        if (session?.scope !== 'owner') return send(res, 401, { ok: false, code: 'UNAUTHORIZED' });
        if (req.method === 'PUT') {
          const draft = await readBody(req);
          const keys = ['layout', 'order', 'opacity', 'blur', 'interval', 'approved'];
          const integer = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
          if (Object.keys(draft).some(key => !keys.includes(key)) || !['editorial', 'balanced', 'compact'].includes(draft.layout) || !Array.isArray(draft.order) || draft.order.length < 1 || draft.order.length > 2 || draft.order.some(value => value !== 0 && value !== 1) || new Set(draft.order).size !== draft.order.length || !integer(draft.opacity, 70, 92) || !integer(draft.blur, 0, 24) || !integer(draft.interval, 2, 10) || draft.approved !== undefined && typeof draft.approved !== 'boolean') return send(res, 422, { ok: false, code: 'VALIDATION' });
          session.draft = draft;
        }
        return send(res, 200, { ok: true, draft: session.draft });
      }
      if (pathname === '/api/owner/cost' && req.method === 'POST') {
        if (authorized(req)?.scope !== 'owner') return send(res, 401, { ok: false, code: 'UNAUTHORIZED' });
        const body = await readBody(req);
        try {
          const { supply, profit } = calculateCost(body);
          if (![supply, profit].every(value => value === null || typeof value === 'string')) throw new Error('Invalid calculation result');
          return send(res, 200, { ok: true, supply, profit });
        } catch { return send(res, 422, { ok: false, code: 'VALIDATION' }); }
      }
      if (pathname.startsWith('/api/') || !['GET', 'HEAD'].includes(req.method)) return send(res, 404, { ok: false, code: 'NOT_FOUND' });
      await staticFile(req, res, pathname);
    } catch (error) {
      const galleryError = /^\/api\/owner\/backgrounds(?:\/|\?|$)/.test(req.url || '');
      if (error.code === 'CONFLICT' && error.state && new URLSearchParams((req.url || '').split('?')[1]).get('studio') === '1') error.state = await backgrounds.studioState(error.state);
      if (!res.headersSent) send(res, error.status || 500, { ok: false, code: error.code && error.status ? error.code : galleryError ? 'STORAGE_ERROR' : 'INTERNAL_ERROR', ...(error.code === 'CONFLICT' && error.state ? { state: error.state } : {}) });
      else res.end();
    }
  });
  server.requestTimeout = 90_000;
  server.headersTimeout = 10_000;
  server.maxRequestsPerSocket = 100;
  const close = server.close.bind(server);
  server.close = (...args) => { for (const client of mediaClients) client.end(); return close(...args); };
  server.on('close', () => { for (const client of mediaClients) client.end(); mediaClients.clear(); sessions.clear(); attempts.clear(); telemetry.clear(); backgrounds.close(); });
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.STAGING_PORT || 4173);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid STAGING_PORT');
  const server = makeServer();
  server.on('error', () => { console.error('Staging server could not start.'); process.exitCode = 1; });
  server.listen(port, '127.0.0.1', () => console.log(`Local preview only: http://127.0.0.1:${port} — not accepting customer orders.`));
}
