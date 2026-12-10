import { DatabaseSync } from 'node:sqlite';
import { promises as fs, constants } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { PREVIEW_MEDIA_SLOTS } from './integration/feed-scope.mjs';

export const BACKGROUND_SCOPES = Object.freeze(['all', 'cattle', 'camels', 'sheep-goats', 'poultry', 'birds', 'aquaculture', 'raw-materials']);
export { PREVIEW_MEDIA_SLOTS };
export const BACKGROUND_LIMITS = Object.freeze({ fileBytes: 12 * 1024 * 1024, batchFiles: 8, batchBytes: 32 * 1024 * 1024, jsonBytes: 45 * 1024 * 1024, galleryItems: 40, galleryBytes: 150 * 1024 * 1024, inputPixels: 25_000_000, dimension: 3000 });
const scopes = new Set(BACKGROUND_SCOPES);
const defaults = () => ({ selected: null, visibility: 95, glass: 8, blur: 0, interval: 2, mode: 'full' });
const inside = (base, candidate) => candidate === base || candidate.startsWith(base + path.sep);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
const exact = (value, keys) => object(value) && Object.keys(value).every(key => keys.includes(key));
const idPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const fail = (code, status = 422, state) => { const error = new Error(code); error.code = code; error.status = status; if (state) error.state = state; throw error; };
const frameDefault = () => ({ x: 50, y: 50, zoom: 100 });
const validFrame = value => exact(value, ['x', 'y', 'zoom']) && integer(value.x, 0, 100) && integer(value.y, 0, 100) && integer(value.zoom, 100, 300);
const storageFailure = error => { if (error?.status && ['IMAGE_REJECTED', 'STORAGE_FULL', 'VALIDATION', 'CONFLICT', 'STORAGE_ERROR', 'UNAUTHORIZED'].includes(error.code)) throw error; fail('STORAGE_ERROR', 500); };

const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const imageFormat = input => input.subarray(0, 8).equals(pngSignature) ? 'png'
  : input[0] === 0xff && input[1] === 0xd8 && input[2] === 0xff ? 'jpeg'
  : input.length >= 12 && input.toString('ascii', 0, 4) === 'RIFF' && input.toString('ascii', 8, 12) === 'WEBP' ? 'webp' : null;

/**
 * Private local-preview storage. STAGING_BACKGROUNDS_DIR must be an absolute,
 * owner-only (0700) directory outside dist/public/the HTTP serve root. The
 * default is ~/.local/share/aegis-staging/backgrounds; the database and image
 * BLOBs are never placed under the build output. Construction has no disk side
 * effects. Private methods require authenticated routes; gated preview methods
 * expose only explicit assignments and never create a fresh gallery. Tests should
 * inject their own temporary 0700 directory and close the store afterwards.
 */
export function createBackgroundStore({ directory = path.join(os.homedir(), '.local', 'share', 'aegis-staging', 'backgrounds'), distDir, now = Date.now, publicMedia = false } = {}) {
  let db = null;
  let opening = null;
  let closed = false;
  const derivatives = new Map();
  const decodeQueue = [];
  let activeDecodes = 0;
  const enterDecode = () => activeDecodes < 4 ? (activeDecodes++, Promise.resolve()) : new Promise(resolve => decodeQueue.push(resolve));
  const leaveDecode = () => { const next = decodeQueue.shift(); if (next) next(); else activeDecodes--; };
  async function open() {
    if (closed) fail('STORAGE_ERROR', 500);
    if (db) return db;
    if (opening) return opening;
    opening = (async () => {
      let candidate;
      try {
        if (typeof directory !== 'string' || !path.isAbsolute(directory) || !distDir) fail('STORAGE_ERROR', 500);
        const dir = path.resolve(directory);
        const dist = path.resolve(distDir);
        const roots = [dist, path.join(path.dirname(dist), 'public'), path.dirname(fileURLToPath(import.meta.url))];
        // Resolve the nearest existing ancestor first: mkdir must not follow a
        // symlink into the serve/public root before the containment check.
        async function canonicalFuture(filename) {
          let ancestor = filename;
          const tail = [];
          for (;;) {
            try { return path.join(await fs.realpath(ancestor), ...tail); }
            catch (error) {
              if (error.code !== 'ENOENT') throw error;
              const parent = path.dirname(ancestor);
              if (parent === ancestor) throw error;
              tail.unshift(path.basename(ancestor));
              ancestor = parent;
            }
          }
        }
        const realRoots = await Promise.all(roots.map(canonicalFuture));
        const prospectiveDir = await canonicalFuture(dir);
        if (roots.some(root => inside(root, dir)) || realRoots.some(root => inside(root, prospectiveDir))) fail('STORAGE_ERROR', 500);
        await fs.mkdir(dir, { recursive: true, mode: 0o700 });
        const dirStat = await fs.lstat(dir);
        if (!dirStat.isDirectory() || dirStat.isSymbolicLink() || (dirStat.mode & 0o777) !== 0o700 || (typeof process.getuid === 'function' && dirStat.uid !== process.getuid())) fail('STORAGE_ERROR', 500);
        const realDir = await fs.realpath(dir);
        if (realRoots.some(root => inside(root, realDir))) fail('STORAGE_ERROR', 500);
        const filename = path.join(realDir, 'backgrounds.sqlite');
        // SQLite may create these itself; reject existing links or shared files.
        for (const suffix of ['', '-journal', '-wal', '-shm']) {
          try {
            const stat = await fs.lstat(filename + suffix);
            if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || (typeof process.getuid === 'function' && stat.uid !== process.getuid())) fail('STORAGE_ERROR', 500);
          } catch (error) { if (error.code !== 'ENOENT') throw error; }
        }
        try {
          const handle = await fs.open(filename, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
          await handle.close();
        } catch (error) { if (error.code !== 'EEXIST') throw error; }
        candidate = new DatabaseSync(filename);
        candidate.exec(`PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;
          CREATE TABLE IF NOT EXISTS gallery_meta (singleton INTEGER PRIMARY KEY CHECK(singleton=1), rev INTEGER NOT NULL, updated_at TEXT);
          INSERT OR IGNORE INTO gallery_meta VALUES (1, 0, NULL);
          CREATE TABLE IF NOT EXISTS gallery_items (
            id TEXT PRIMARY KEY, name TEXT NOT NULL, scope TEXT NOT NULL, opacity INTEGER NOT NULL,
            bytes INTEGER NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL, position INTEGER NOT NULL, data BLOB NOT NULL
          );
          CREATE TABLE IF NOT EXISTS gallery_settings (scope TEXT PRIMARY KEY, value TEXT NOT NULL);`);
        if (publicMedia) candidate.exec(`CREATE TABLE IF NOT EXISTS preview_media_slots (
          slot TEXT PRIMARY KEY, image_id TEXT NOT NULL, opacity INTEGER NOT NULL
        );`);
        candidate.exec(`CREATE TABLE IF NOT EXISTS studio_frames (image_id TEXT PRIMARY KEY, value TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS studio_groups (id TEXT PRIMARY KEY, scope TEXT NOT NULL, created_at TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS studio_group_items (group_id TEXT NOT NULL, image_id TEXT PRIMARY KEY, position INTEGER NOT NULL);
          CREATE TABLE IF NOT EXISTS studio_playlist (image_id TEXT PRIMARY KEY, opacity INTEGER NOT NULL);
          CREATE TABLE IF NOT EXISTS studio_derivatives (image_id TEXT NOT NULL, variant TEXT NOT NULL, frame TEXT NOT NULL, data BLOB NOT NULL, PRIMARY KEY(image_id,variant));`);
        if (closed) { candidate.close(); candidate = null; fail('STORAGE_ERROR', 500); }
        db = candidate;
        return db;
      } catch (error) {
        if (candidate && candidate !== db) { try { candidate.close(); } catch {} }
        storageFailure(error);
      }
    })();
    try { return await opening; } finally { opening = null; }
  }
  function state() {
    const meta = db.prepare('SELECT rev, updated_at FROM gallery_meta WHERE singleton=1').get();
    const items = db.prepare('SELECT id, name, scope, opacity, bytes, width, height FROM gallery_items ORDER BY position, id').all().map(row => ({ ...row }));
    const settings = Object.fromEntries(BACKGROUND_SCOPES.map(scope => [scope, defaults()]));
    for (const row of db.prepare('SELECT scope, value FROM gallery_settings').all()) if (scopes.has(row.scope)) settings[row.scope] = { ...defaults(), ...JSON.parse(row.value) };
    return { rev: meta.rev, updatedAt: meta.updated_at, items, settings, ...(publicMedia ? { previewSlots: assignedSlots() } : {}) };
  }
  function assignedSlots() {
    const result = {};
    for (const row of db.prepare('SELECT s.slot, s.image_id, s.opacity FROM preview_media_slots s JOIN gallery_items i ON i.id=s.image_id').all()) {
      if (PREVIEW_MEDIA_SLOTS.includes(row.slot) && idPattern.test(row.image_id) && integer(row.opacity, 0, 100)) result[row.slot] = { id: row.image_id, opacity: row.opacity };
    }
    return result;
  }
  function studioState(base = state()) {
    const frames = Object.fromEntries(db.prepare('SELECT image_id, value FROM studio_frames').all().map(row => [row.image_id, JSON.parse(row.value)]));
    const groups = db.prepare('SELECT id, scope, created_at FROM studio_groups ORDER BY created_at,id').all().map(group => ({
      id: group.id, scope: group.scope, createdAt: group.created_at,
      images: db.prepare('SELECT g.image_id AS id, p.opacity FROM studio_group_items g JOIN gallery_items i ON i.id=g.image_id LEFT JOIN studio_playlist p ON p.image_id=g.image_id WHERE g.group_id=? ORDER BY i.position,i.id').all(group.id).map(row => ({ id: row.id, published: row.opacity !== null, opacity: row.opacity ?? 95 })),
    })).filter(group => group.images.length);
    // Older private items are available for explicit selection without rewriting them.
    const grouped = new Set(groups.flatMap(group => group.images.map(image => image.id)));
    const legacy = base.items.filter(item => !grouped.has(item.id));
    if (legacy.length) groups.unshift({ id: 'legacy', scope: 'all', createdAt: null, images: legacy.map(item => { const entry = db.prepare('SELECT opacity FROM studio_playlist WHERE image_id=?').get(item.id); return { id: item.id, published: Boolean(entry), opacity: entry?.opacity ?? 95 }; }) });
    return { ...base, studio: { frames, groups, intervalMs: 2000 } };
  }
  function saveSettings(scope, value) {
    db.prepare('INSERT INTO gallery_settings(scope,value) VALUES (?,?) ON CONFLICT(scope) DO UPDATE SET value=excluded.value').run(scope, JSON.stringify(value));
  }
  function checkRevision(rev) {
    if (!integer(rev, 0, Number.MAX_SAFE_INTEGER)) fail('VALIDATION');
    if (db.prepare('SELECT rev FROM gallery_meta WHERE singleton=1').get().rev !== rev) fail('CONFLICT', 409, state());
  }
  function transaction(rev, isAuthorized, action) {
    if (closed || !db) fail('STORAGE_ERROR', 500);
    let begun = false;
    try {
      db.exec('BEGIN IMMEDIATE'); begun = true;
      if (!isAuthorized()) fail('UNAUTHORIZED', 401);
      checkRevision(rev);
      action();
      const stamp = new Date(now()).toISOString();
      db.prepare('UPDATE gallery_meta SET rev=rev+1, updated_at=? WHERE singleton=1').run(stamp);
      const result = state();
      db.exec('COMMIT'); begun = false;
      return result;
    } catch (error) {
      if (begun) { try { db.exec('ROLLBACK'); } catch {} }
      storageFailure(error);
    }
  }
  async function derivative(id, variant) {
    if (!['thumb', 'source', 'mobile', 'mobile-wide', 'desktop'].includes(variant)) return null;
    const row = db.prepare('SELECT width,height FROM gallery_items WHERE id=?').get(id);
    if (!row) return null;
    const value = db.prepare('SELECT value FROM studio_frames WHERE image_id=?').get(id)?.value || JSON.stringify(frameDefault());
    const cached = db.prepare('SELECT frame,data FROM studio_derivatives WHERE image_id=? AND variant=?').get(id, variant);
    if (cached?.frame === value) return Buffer.from(cached.data);
    const key = `${id}:${variant}:${value}`;
    if (derivatives.has(key)) return derivatives.get(key);
    // Bound expensive decodes and pending promises under concurrent public requests.
    if (derivatives.size >= 128) return null;
    const work = (async () => {
      await enterDecode();
      try {
      if (closed || !db) return null;
      const source = db.prepare('SELECT data FROM gallery_items WHERE id=?').get(id);
      if (!source) return null;
      const sharp = (await import('sharp')).default;
      let image = sharp(Buffer.from(source.data), { limitInputPixels: BACKGROUND_LIMITS.inputPixels });
      if (variant === 'thumb') image = image.resize({ width: 320, height: 240, fit: 'inside', withoutEnlargement: true });
      else if (variant === 'source') image = image.resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true });
      else {
        const frame = JSON.parse(value);
        const ratio = variant === 'mobile' ? 9 / 16 : 16 / 9;
        const width = Math.max(1, Math.floor(Math.min(row.width, row.height * ratio) * 100 / frame.zoom));
        const height = Math.max(1, Math.floor(Math.min(row.height, row.width / ratio) * 100 / frame.zoom));
        const left = Math.round((row.width - width) * frame.x / 100);
        const top = Math.round((row.height - height) * frame.y / 100);
        image = image.extract({ left, top, width, height }).resize({ width: variant.startsWith('mobile') ? 768 : 1600, withoutEnlargement: true });
      }
      const data = await image.webp({ quality: variant === 'desktop' ? 82 : 76, effort: 3 }).toBuffer();
      if (closed || !db) return null;
      const latest = db.prepare('SELECT value FROM studio_frames WHERE image_id=?').get(id)?.value || JSON.stringify(frameDefault());
      if (latest !== value || !db.prepare('SELECT id FROM gallery_items WHERE id=?').get(id)) return null;
      db.prepare('INSERT INTO studio_derivatives VALUES (?,?,?,?) ON CONFLICT(image_id,variant) DO UPDATE SET frame=excluded.frame,data=excluded.data').run(id, variant, value, data);
      return data;
      } finally { leaveDecode(); }
    })();
    derivatives.set(key, work);
    try { return await work; } finally { derivatives.delete(key); }
  }
  function uploadPreflight(body) {
    if (!exact(body, ['rev', 'scope', 'files', 'publishSlideshow']) || ('publishSlideshow' in body && (typeof body.publishSlideshow !== 'boolean' || body.publishSlideshow && !publicMedia)) || !integer(body.rev, 0, Number.MAX_SAFE_INTEGER) || !scopes.has(body.scope) || !Array.isArray(body.files) || body.files.length < 1 || body.files.length > BACKGROUND_LIMITS.batchFiles) fail('VALIDATION');
    let total = 0;
    return body.files.map(file => {
      if (!exact(file, ['name', 'data']) || typeof file.name !== 'string' || !file.name.trim() || file.name.length > 200 || /[\x00-\x1f\x7f]/.test(file.name) || typeof file.data !== 'string') fail('VALIDATION');
      // Strict BASE64 ONLY, never a data URL. Check encoded lengths before decoding.
      const encoded = file.data;
      if (!encoded.length || encoded.length > 4 * Math.ceil(BACKGROUND_LIMITS.fileBytes / 3)) fail('IMAGE_REJECTED');
      if (encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) fail('IMAGE_REJECTED');
      const bytes = encoded.length / 4 * 3 - (encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0);
      if (bytes < 1 || bytes > BACKGROUND_LIMITS.fileBytes) fail('IMAGE_REJECTED');
      total += bytes;
      if (total > BACKGROUND_LIMITS.batchBytes) fail('STORAGE_FULL', 413);
      const input = Buffer.from(encoded, 'base64');
      if (input.length !== bytes || input.toString('base64') !== encoded) fail('IMAGE_REJECTED');
      return { name: file.name.trim(), input };
    });
  }
  return {
    async getState() {
      try { await open(); return state(); } catch (error) { storageFailure(error); }
    },
    async studioState(base) {
      try { await open(); return studioState(base); } catch (error) { storageFailure(error); }
    },
    async upload(body, isAuthorized = () => true) {
      const files = uploadPreflight(body);
      await open();
      // Fail stale uploads before expensive image work, and check again inside
      // the transaction after decoding so simultaneous clients cannot overwrite.
      checkRevision(body.rev);
      const initial = state();
      if (initial.items.length + files.length > BACKGROUND_LIMITS.galleryItems) fail('STORAGE_FULL', 413);
      let sharp;
      try { sharp = (await import('sharp')).default; } catch { fail('STORAGE_ERROR', 500); }
      const decoded = [];
      for (const file of files) {
        try {
          const format = imageFormat(file.input);
          if (!format) fail('IMAGE_REJECTED');
          const image = sharp(file.input, { limitInputPixels: BACKGROUND_LIMITS.inputPixels, failOn: 'warning', animated: false, sequentialRead: true });
          const metadata = await image.metadata();
          if (metadata.format !== format || !integer(metadata.width, 1, BACKGROUND_LIMITS.inputPixels) || !integer(metadata.height, 1, BACKGROUND_LIMITS.inputPixels) || metadata.width * metadata.height > BACKGROUND_LIMITS.inputPixels || (metadata.pages || 1) !== 1) fail('IMAGE_REJECTED');
          // toBuffer forces a complete decode; no metadata preservation call is
          // made, and the browser only ever receives a newly encoded still WebP.
          const { data, info } = await image.rotate().resize({ width: BACKGROUND_LIMITS.dimension, height: BACKGROUND_LIMITS.dimension, fit: 'inside', withoutEnlargement: true }).webp({ quality: 85, effort: 4 }).toBuffer({ resolveWithObject: true });
          decoded.push({ id: randomUUID(), name: file.name, data, bytes: data.length, width: info.width, height: info.height });
        } catch (error) {
          if (error.code === 'IMAGE_REJECTED') throw error;
          fail('IMAGE_REJECTED');
        }
      }
      return transaction(body.rev, isAuthorized, () => {
        const current = state();
        const bytes = current.items.reduce((sum, item) => sum + item.bytes, 0) + decoded.reduce((sum, item) => sum + item.bytes, 0);
        if (current.items.length + decoded.length > BACKGROUND_LIMITS.galleryItems || bytes > BACKGROUND_LIMITS.galleryBytes) fail('STORAGE_FULL', 413);
        let position = db.prepare('SELECT COALESCE(MAX(position),0) AS position FROM gallery_items').get().position;
        const insert = db.prepare('INSERT INTO gallery_items(id,name,scope,opacity,bytes,width,height,position,data) VALUES (?,?,?,?,?,?,?,?,?)');
        for (const item of decoded) insert.run(item.id, item.name, body.scope, 100, item.bytes, item.width, item.height, ++position, item.data);
        const group = randomUUID();
        db.prepare('INSERT INTO studio_groups VALUES (?,?,?)').run(group, body.scope, new Date(now()).toISOString());
        for (const [index, item] of decoded.entries()) {
          db.prepare('INSERT INTO studio_group_items VALUES (?,?,?)').run(group, item.id, index);
          if (body.publishSlideshow === true) db.prepare('INSERT INTO studio_playlist VALUES (?,?)').run(item.id, 95);
        }
        const settings = current.settings[body.scope];
        if (!settings.selected) saveSettings(body.scope, { ...settings, selected: current.items.find(item => item.scope === body.scope)?.id || decoded[0].id });
      });
    },
    async patch(body, isAuthorized = () => true) {
      if (!exact(body, ['rev', 'op']) || !integer(body.rev, 0, Number.MAX_SAFE_INTEGER) || !object(body.op)) fail('VALIDATION');
      const op = body.op;
      if (op.type === 'settings') {
        if (!exact(op, ['type', 'scope', 'patch']) || !scopes.has(op.scope) || !exact(op.patch, ['selected', 'visibility', 'glass', 'blur', 'interval', 'mode']) || Object.keys(op.patch).length === 0) fail('VALIDATION');
        const p = op.patch;
        if ('selected' in p && p.selected !== null && (typeof p.selected !== 'string' || !idPattern.test(p.selected))) fail('VALIDATION');
        for (const [key, min, max] of [['visibility', 0, 100], ['glass', 0, 60], ['blur', 0, 20], ['interval', 2, 10]]) if (key in p && !integer(p[key], min, max)) fail('VALIDATION');
        if ('mode' in p && !['full', 'overlay', 'glass', 'off'].includes(p.mode)) fail('VALIDATION');
      } else if (op.type === 'opacity') {
        if (!exact(op, ['type', 'id', 'opacity']) || !integer(op.opacity, 0, 100)) fail('VALIDATION');
      } else if (op.type === 'move') {
        if (!exact(op, ['type', 'scope', 'id', 'delta']) || !scopes.has(op.scope) || ![1, -1].includes(op.delta)) fail('VALIDATION');
      } else if (op.type === 'remove') {
        if (!exact(op, ['type', 'id'])) fail('VALIDATION');
      } else if (op.type === 'frame') {
        if (!exact(op, ['type', 'id', 'frame']) || !validFrame(op.frame)) fail('VALIDATION');
      } else if (op.type === 'playlist' && publicMedia) {
        if (!exact(op, ['type', 'group', 'images']) || !(op.group === 'legacy' || idPattern.test(op.group)) || !Array.isArray(op.images) || op.images.length > BACKGROUND_LIMITS.galleryItems || new Set(op.images.map(image => image?.id)).size !== op.images.length || op.images.some(image => !exact(image, ['id', 'opacity']) || !idPattern.test(image.id) || !integer(image.opacity, 0, 100))) fail('VALIDATION');
      } else if (op.type === 'preview-slot' && publicMedia) {
        if (!exact(op, ['type', 'slot', 'id', 'opacity']) || !PREVIEW_MEDIA_SLOTS.includes(op.slot) || !integer(op.opacity, 0, 100) || (op.id !== null && (typeof op.id !== 'string' || !idPattern.test(op.id)))) fail('VALIDATION');
      } else fail('VALIDATION');
      if (!['settings', 'preview-slot', 'playlist'].includes(op.type) && (typeof op.id !== 'string' || !idPattern.test(op.id))) fail('VALIDATION');
      await open();
      return transaction(body.rev, isAuthorized, () => {
        const current = state();
        if (op.type === 'playlist') {
          let group = studioState(current).studio.groups.find(group => group.id === op.group);
          if (!group || op.images.some(image => !group.images.some(member => member.id === image.id))) fail('VALIDATION');
          for (const image of group.images) db.prepare('DELETE FROM studio_playlist WHERE image_id=?').run(image.id);
          for (const image of op.images) db.prepare('INSERT INTO studio_playlist VALUES (?,?)').run(image.id, image.opacity);
          return;
        }
        if (op.type === 'preview-slot') {
          if (op.id === null) db.prepare('DELETE FROM preview_media_slots WHERE slot=?').run(op.slot);
          else {
            if (!current.items.some(item => item.id === op.id)) fail('VALIDATION');
            db.prepare('INSERT INTO preview_media_slots(slot,image_id,opacity) VALUES (?,?,?) ON CONFLICT(slot) DO UPDATE SET image_id=excluded.image_id, opacity=excluded.opacity').run(op.slot, op.id, op.opacity);
          }
          return;
        }
        if (op.type === 'settings') {
          if (op.patch.selected !== undefined && op.patch.selected !== null && !current.items.some(item => item.id === op.patch.selected && item.scope === op.scope)) fail('VALIDATION');
          saveSettings(op.scope, { ...current.settings[op.scope], ...op.patch });
          return;
        }
        const item = current.items.find(item => item.id === op.id);
        if (!item) fail('VALIDATION');
        if (op.type === 'opacity') db.prepare('UPDATE gallery_items SET opacity=? WHERE id=?').run(op.opacity, op.id);
        if (op.type === 'frame') {
          db.prepare('INSERT INTO studio_frames VALUES (?,?) ON CONFLICT(image_id) DO UPDATE SET value=excluded.value').run(item.id, JSON.stringify(op.frame));
          db.prepare('DELETE FROM studio_derivatives WHERE image_id=?').run(item.id);
        }
        if (op.type === 'move') {
          if (item.scope !== op.scope) fail('VALIDATION');
          const ordered = current.items.filter(row => row.scope === op.scope);
          const index = ordered.findIndex(row => row.id === op.id);
          const next = ordered[index + op.delta];
          if (next) {
            const a = db.prepare('SELECT position FROM gallery_items WHERE id=?').get(item.id).position;
            const b = db.prepare('SELECT position FROM gallery_items WHERE id=?').get(next.id).position;
            db.prepare('UPDATE gallery_items SET position=? WHERE id=?').run(b, item.id);
            db.prepare('UPDATE gallery_items SET position=? WHERE id=?').run(a, next.id);
          }
        }
        if (op.type === 'remove') {
          if (publicMedia) db.prepare('DELETE FROM preview_media_slots WHERE image_id=?').run(item.id);
          for (const table of ['studio_frames', 'studio_derivatives', 'studio_playlist', 'studio_group_items']) db.prepare(`DELETE FROM ${table} WHERE image_id=?`).run(item.id);
          db.prepare('DELETE FROM studio_groups WHERE id NOT IN (SELECT group_id FROM studio_group_items)').run();
          db.prepare('DELETE FROM gallery_items WHERE id=?').run(item.id);
          const settings = current.settings[item.scope];
          if (settings.selected === item.id) saveSettings(item.scope, { ...settings, selected: current.items.find(row => row.scope === item.scope && row.id !== item.id)?.id || null });
        }
      });
    },
    async image(id, { head = false } = {}) {
      if (typeof id !== 'string' || !idPattern.test(id)) return null;
      try {
        await open();
        const row = db.prepare(head ? 'SELECT bytes FROM gallery_items WHERE id=?' : 'SELECT bytes, data FROM gallery_items WHERE id=?').get(id);
        return row ? { bytes: row.bytes, type: 'image/webp', data: head ? null : Buffer.from(row.data) } : null;
      } catch (error) { storageFailure(error); }
    },
    async previewMedia({ studio = false } = {}) {
      if (!publicMedia) return { slots: {} };
      try {
        // Anonymous reads must not create a new private database or directory.
        if (!db) await fs.access(path.join(directory, 'backgrounds.sqlite'));
        await open();
        const payload = { slots: Object.fromEntries(Object.entries(assignedSlots()).map(([slot, value]) => [slot, { url: '/api/preview-media/' + value.id, opacity: value.opacity }])) };
        if (studio) {
          const revision = state().rev;
          payload.slots = Object.fromEntries(Object.entries(payload.slots).map(([slot, value]) => [slot, { ...value, version: revision, url: value.url + '?size=desktop&v=' + revision, mobileUrl: value.url + '?size=mobile-wide&v=' + revision }]));
          const groups = studioState().studio.groups.map(group => ({ id: group.id, scope: group.scope, images: group.images.filter(image => image.published).map(image => ({ id: image.id, opacity: image.opacity, url: '/api/preview-media/' + image.id + '?size=desktop&v=' + revision, mobileUrl: '/api/preview-media/' + image.id + '?size=mobile&v=' + revision })) })).filter(group => group.images.length);
          payload.studio = { revision, intervalMs: 2000, groups };
        }
        return payload;
      } catch { return { slots: {} }; }
    },
    async previewImage(id, { head = false, size = 'desktop' } = {}) {
      if (!publicMedia || typeof id !== 'string' || !idPattern.test(id) || !['desktop', 'mobile', 'mobile-wide'].includes(size)) return null;
      try {
        if (!db) await fs.access(path.join(directory, 'backgrounds.sqlite'));
        await open();
        // A UUID alone never grants access: membership is checked on every read,
        // including HEAD, so replacing/removing the final slot revokes old URLs.
        if (!Object.values(assignedSlots()).some(value => value.id === id) && !db.prepare('SELECT image_id FROM studio_playlist WHERE image_id=?').get(id)) return null;
        const data = await derivative(id, size);
        // Re-check after async image work: publication may have been revoked meanwhile.
        if (!Object.values(assignedSlots()).some(value => value.id === id) && !db.prepare('SELECT image_id FROM studio_playlist WHERE image_id=?').get(id)) return null;
        return data ? { bytes: data.length, type: 'image/webp', data: head ? null : data } : null;
      } catch { return null; }
    },
    async derivative(id, { head = false, size = 'thumb' } = {}) {
      if (typeof id !== 'string' || !idPattern.test(id)) return null;
      await open();
      const data = await derivative(id, size);
      return data ? { bytes: data.length, type: 'image/webp', data: head ? null : data } : null;
    },
    close() {
      closed = true;
      if (db) { try { db.close(); } finally { db = null; } }
    },
  };
}
