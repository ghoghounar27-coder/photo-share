'use strict';

/**
 * Consent-first photo share.
 *
 * The server cannot open a camera. It only stores a picture the friend's
 * page uploads after that person taps Send. The only upload route is the
 * friend-link POST. The gallery token and the friend token are different,
 * so a friend link cannot list photos.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const { resolveBackend, openSupabaseStore } = require('./store');

const MIME = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
const BIDI_AND_INVISIBLE = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF\u2028\u2029]/g;
const GALLERY_ROUTE = '/g/:token([a-fA-F0-9]{32,128})';
const SHARE_ROUTE = '/s/:token([a-fA-F0-9]{32,128})';

function cleanOwnerName(input) {
  const cleaned = String(input ?? '')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .replace(BIDI_AND_INVISIBLE, '')
    .replace(/[<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const name = Array.from(cleaned).slice(0, 60).join('').trim();
  return name || 'the owner';
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function normalizeToken(label, value) {
  const token = String(value || '').trim().toLowerCase();
  if (!/^[a-f0-9]{32,128}$/.test(token)) {
    throw new Error(
      `${label} must be 32 to 128 hex characters. Leave it unset to generate one, or use: openssl rand -hex 32`
    );
  }
  return token;
}

function tryChmod(file, mode) {
  try {
    fs.chmodSync(file, mode);
  } catch {
    /* Private mode is best-effort on this filesystem. */
  }
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
  tryChmod(file, 0o600);
}

function sniffImage(buffer) {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpg';
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(png)) return 'png';
  if (
    buffer.length >= 12
    && buffer.subarray(0, 4).toString('ascii') === 'RIFF'
    && buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'webp';
  }
  return null;
}

function fail(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function parseDataUrl(input, maxBytes) {
  if (typeof input !== 'string') throw fail(400, 'bad_image');
  const match = /^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=\r\n]+)$/i.exec(input.trim());
  if (!match) throw fail(400, 'bad_image');
  const declared = match[1].toLowerCase() === 'png' || match[1].toLowerCase() === 'webp' ? match[1].toLowerCase() : 'jpg';
  const b64 = match[2].replace(/\s+/g, '');
  if (!b64 || b64.length > Math.ceil(maxBytes * 4 / 3) + 8) throw fail(413, 'too_large');
  const buffer = Buffer.from(b64, 'base64');
  if (buffer.length < 4) throw fail(400, 'bad_image');
  if (buffer.length > maxBytes) throw fail(413, 'too_large');
  const ext = sniffImage(buffer);
  if (!ext || ext !== declared) throw fail(400, 'bad_image');
  return { buffer, ext };
}

function tokensMatch(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(provided.toLowerCase());
  const b = Buffer.from(expected.toLowerCase());
  if (a.length !== b.length || a.length === 0) return false;
  return crypto.timingSafeEqual(a, b);
}

function safeOrigin(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    return url.origin;
  } catch {
    return '';
  }
}

function requestHost(req, env) {
  const trust = env.TRUST_PROXY === '1';
  const forwarded = trust ? (req.get('x-forwarded-host') || '') : '';
  return (forwarded.split(',')[0] || req.get('host') || '').trim();
}

function externalBase(req, env) {
  const configured = env.PUBLIC_BASE_URL ? safeOrigin(env.PUBLIC_BASE_URL) : '';
  if (configured) return configured;
  const trust = env.TRUST_PROXY === '1';
  const forwardedProto = trust ? (req.get('x-forwarded-proto') || '') : '';
  const proto = (forwardedProto.split(',')[0] || req.protocol || 'http').trim() === 'https' ? 'https' : 'http';
  return `${proto}://${requestHost(req, env)}`;
}

function originOk(req, env) {
  const origin = req.get('origin');
  if (!origin) return true;
  let originHost = '';
  try {
    originHost = new URL(origin).host;
  } catch {
    return false;
  }
  return originHost === requestHost(req, env);
}

function isJson(req) {
  return (req.get('content-type') || '').toLowerCase().includes('application/json');
}

function safeIso(value) {
  if (typeof value !== 'string') return '';
  if (!/^\d{4}-\d{2}-\d{2}T[0-9:.+-Z]+$/.test(value)) return '';
  return value.slice(0, 40);
}

function cleanRevokedTokens(list, current) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    const token = String(item || '').trim().toLowerCase();
    if (!/^[a-f0-9]{32,128}$/.test(token)) continue;
    if (token === current) continue;
    if (!out.includes(token)) out.push(token);
  }
  return out.slice(-50);
}

function loadTemplates() {
  const dir = path.join(__dirname, 'views');
  return {
    home: fs.readFileSync(path.join(dir, 'home.html'), 'utf8'),
    consent: fs.readFileSync(path.join(dir, 'consent.html'), 'utf8'),
    gallery: fs.readFileSync(path.join(dir, 'gallery.html'), 'utf8'),
    inactive: fs.readFileSync(path.join(dir, 'inactive.html'), 'utf8'),
    notFound: fs.readFileSync(path.join(dir, 'not-found.html'), 'utf8'),
  };
}

function render(template, vars) {
  return template.replace(/\{\{([A-Z0-9_]+)\}\}/g, (match, key) => {
    if (!Object.prototype.hasOwnProperty.call(vars, key)) {
      throw new Error(`Missing template value ${key}`);
    }
    return vars[key];
  });
}

function loadOrCreateConfig(dataDir, options) {
  fs.mkdirSync(dataDir, { recursive: true });
  tryChmod(dataDir, 0o700);
  const uploadDir = path.join(dataDir, 'uploads');
  fs.mkdirSync(uploadDir, { recursive: true });
  tryChmod(uploadDir, 0o700);

  const configPath = path.join(dataDir, 'config.json');
  let saved = {};
  if (fs.existsSync(configPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) saved = parsed;
    } catch {
      saved = {};
    }
  }

  const env = options.env || {};
  const config = {
    ownerName: cleanOwnerName(options.ownerName || env.OWNER_NAME || saved.ownerName || 'the owner'),
    galleryToken: normalizeToken(
      'GALLERY_TOKEN',
      options.galleryToken || env.GALLERY_TOKEN || saved.galleryToken || crypto.randomBytes(32).toString('hex')
    ),
    shareToken: normalizeToken(
      'SHARE_TOKEN',
      options.shareToken || env.SHARE_TOKEN || saved.shareToken || crypto.randomBytes(32).toString('hex')
    ),
    namePinned: Boolean(env.OWNER_NAME),
    sharePinned: Boolean(env.SHARE_TOKEN),
    revokedShareTokens: cleanRevokedTokens(saved.revokedShareTokens, ''),
  };
  if (typeof saved.shareToken === 'string' && saved.shareToken.trim().toLowerCase() !== config.shareToken) {
    config.revokedShareTokens.push(saved.shareToken);
  }
  config.revokedShareTokens = cleanRevokedTokens(config.revokedShareTokens, config.shareToken);

  writeJsonAtomic(configPath, {
    ownerName: config.ownerName,
    galleryToken: config.galleryToken,
    shareToken: config.shareToken,
    revokedShareTokens: config.revokedShareTokens,
  });

  return { config, configPath, uploadDir };
}

function openLocalStore(dataDir, options, env) {
  const loaded = loadOrCreateConfig(dataDir, { ...options, env });
  const { config, configPath, uploadDir } = loaded;
  const photosFile = path.join(dataDir, 'photos.json');
  let tail = Promise.resolve();
  const lock = (fn) => {
    const run = tail.then(fn, fn);
    tail = run.then(() => {}, () => {});
    return run;
  };

  function readPhotos() {
    if (!fs.existsSync(photosFile)) return [];
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(photosFile, 'utf8'));
    } catch {
      throw fail(500, 'photos_unreadable');
    }
    if (!Array.isArray(parsed)) throw fail(500, 'photos_unreadable');
    return parsed;
  }

  function photoPath(photo) {
    if (!photo || typeof photo.id !== 'string' || !/^[a-f0-9]{32}$/.test(photo.id)) return null;
    if (!['jpg', 'png', 'webp'].includes(photo.ext)) return null;
    const name = `${photo.id}.${photo.ext}`;
    const root = path.resolve(uploadDir);
    const file = path.resolve(uploadDir, name);
    if (file !== path.join(root, name)) return null;
    return file;
  }

  return {
    kind: 'local',
    config,
    saveConfig() {
      return lock(async () => {
        config.revokedShareTokens = cleanRevokedTokens(config.revokedShareTokens, config.shareToken);
        writeJsonAtomic(configPath, {
          ownerName: config.ownerName,
          galleryToken: config.galleryToken,
          shareToken: config.shareToken,
          revokedShareTokens: config.revokedShareTokens,
        });
      });
    },
    async listPhotos() {
      return readPhotos();
    },
    addPhoto(entry, buffer, maxPhotos) {
      return lock(async () => {
        const photos = readPhotos();
        if (photos.length >= maxPhotos) throw fail(409, 'full');
        entry.seq = photos.reduce((max, photo) => Math.max(max, Number(photo && photo.seq) || 0), 0) + 1;
        const dest = photoPath(entry);
        if (!dest) throw fail(400, 'bad_image');
        fs.writeFileSync(dest, buffer, { mode: 0o600 });
        tryChmod(dest, 0o600);
        photos.unshift(entry);
        try {
          writeJsonAtomic(photosFile, photos);
        } catch (err) {
          if (fs.existsSync(dest)) fs.unlinkSync(dest);
          throw err;
        }
      });
    },
    async readPhoto(id) {
      const photo = readPhotos().find((item) => item && item.id === id);
      const file = photoPath(photo);
      if (!file || !fs.existsSync(file)) return null;
      return { photo, bytes: fs.readFileSync(file) };
    },
    deletePhoto(id) {
      return lock(async () => {
        const photos = readPhotos();
        const photo = photos.find((item) => item && item.id === id);
        const file = photoPath(photo);
        if (!photo || !file) return false;
        writeJsonAtomic(photosFile, photos.filter((item) => !item || item.id !== id));
        if (fs.existsSync(file)) fs.unlinkSync(file);
        return true;
      });
    },
  };
}

function createApp(options = {}) {
  const env = Object.prototype.hasOwnProperty.call(options, 'env') ? (options.env || {}) : process.env;
  const backend = resolveBackend(env);
  const dataDir = path.resolve(options.dataDir || env.DATA_DIR || path.join(__dirname, 'data'));
  const maxBytes = options.maxBytes || 8 * 1024 * 1024;
  const maxPhotos = options.maxPhotos || 1000;
  const templates = loadTemplates();
  let store;
  let ready;
  if (!backend) {
    store = openLocalStore(dataDir, options, env);
    ready = Promise.resolve(store);
  } else {
    ready = openSupabaseStore({
      backend,
      env,
      fetchImpl: options.fetchImpl,
      ownerName: options.ownerName,
      galleryToken: options.galleryToken,
      shareToken: options.shareToken,
      helpers: {
        normalizeToken,
        cleanOwnerName,
        cleanRevokedTokens,
        fail,
        randomToken: () => crypto.randomBytes(32).toString('hex'),
      },
    }).then((opened) => {
      store = opened;
      return opened;
    });
  }

  function sendInactive(req, res) {
    if (req.method !== 'GET' || (req.get('accept') || '').includes('application/json')) {
      return res.status(410).json({ error: 'inactive' });
    }
    return res.status(410).type('html').send(templates.inactive);
  }

  function shareIsRevoked(token, config) {
    return (config.revokedShareTokens || []).some((item) => tokensMatch(token, item));
  }

  async function current() {
    await ready;
    return store;
  }

  function sortPhotos(photos) {
    return photos.slice().sort((a, b) => {
      const aTime = typeof a.createdAt === 'string' ? a.createdAt : '';
      const bTime = typeof b.createdAt === 'string' ? b.createdAt : '';
      if (aTime !== bTime) return aTime < bTime ? 1 : -1;
      return (b.seq || 0) - (a.seq || 0);
    });
  }

  function photoFile(photo) {
    if (!photo || typeof photo.id !== 'string' || !/^[a-f0-9]{32}$/.test(photo.id)) return null;
    if (!['jpg', 'png', 'webp'].includes(photo.ext)) return null;
    return `${photo.id}.${photo.ext}`;
  }

  function renderPhotoItems(photos, galleryToken) {
    return photos.map((photo) => {
      const when = escapeHtml(safeIso(photo.createdAt));
      return `<li class="photo"><img src="/g/${galleryToken}/media/${photo.id}" alt="Photo received ${when}"><time datetime="${when}">${when}</time></li>`;
    }).join('');
  }

  function deny(req, res) {
    const wantsJson = req.method !== 'GET'
      || /\/(photos|media)(\/|$)/.test(req.path)
      || (req.get('accept') || '').includes('application/json');
    if (wantsJson) return res.status(404).json({ error: 'not_found' });
    return res.status(404).type('html').send(templates.notFound);
  }

  const app = express();
  app.disable('x-powered-by');
  app.locals.dataDir = dataDir;
  app.locals.env = env;
  app.locals.storeKind = backend ? 'supabase' : 'local';
  app.locals.ready = ready.then(() => {
    app.locals.store = store;
    app.locals.config = store.config;
  });
  if (store) {
    app.locals.store = store;
    app.locals.config = store.config;
  }
  if (env.TRUST_PROXY === '1') app.set('trust proxy', 1);

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=(), display-capture=()');
    res.setHeader('Content-Security-Policy', [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self'",
      "img-src 'self' blob:",
      "media-src 'self' blob:",
      "connect-src 'self'",
      "object-src 'none'",
      "base-uri 'self'",
      "frame-ancestors 'none'",
      "form-action 'self'",
    ].join('; '));
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  const jsonLimit = Math.min(Math.ceil(maxBytes * 4 / 3) + 128 * 1024, 15 * 1024 * 1024);
  app.use(express.json({ limit: jsonLimit }));
  app.use('/static', express.static(path.join(__dirname, 'public'), {
    index: false,
    dotfiles: 'deny',
    fallthrough: true,
  }));

  app.get('/', (req, res) => {
    res.type('html').send(templates.home);
  });

  app.get('/health', (req, res) => {
    res.json({ ok: true, store: app.locals.storeKind });
  });

  app.get('/robots.txt', (req, res) => {
    res.type('text/plain').send('User-agent: *\nDisallow: /\n');
  });

  function asyncRoute(fn) {
    return (req, res, next) => {
      Promise.resolve(fn(req, res)).catch(next);
    };
  }

  app.get(`${GALLERY_ROUTE}/photos`, asyncRoute(async (req, res) => {
    const active = await current();
    if (!tokensMatch(req.params.token, active.config.galleryToken)) return deny(req, res);
    const photos = sortPhotos(await active.listPhotos()).filter(photoFile).map((photo) => ({
      id: photo.id,
      createdAt: safeIso(photo.createdAt),
    }));
    res.json({ photos });
  }));

  app.get(`${GALLERY_ROUTE}/media/:id([a-fA-F0-9]{32})`, asyncRoute(async (req, res) => {
    const active = await current();
    if (!tokensMatch(req.params.token, active.config.galleryToken)) return deny(req, res);
    const found = await active.readPhoto(req.params.id.toLowerCase());
    if (!found) return res.status(404).json({ error: 'not_found' });
    res.setHeader('Content-Type', MIME[found.photo.ext]);
    res.setHeader('Content-Length', found.bytes.length);
    res.setHeader('Content-Disposition', `inline; filename="${found.photo.id}.${found.photo.ext}"`);
    res.end(found.bytes);
  }));

  app.delete(`${GALLERY_ROUTE}/media/:id([a-fA-F0-9]{32})`, asyncRoute(async (req, res) => {
    const active = await current();
    if (!tokensMatch(req.params.token, active.config.galleryToken)) return deny(req, res);
    if (!originOk(req, env)) return res.status(403).json({ error: 'bad_origin' });
    const removed = await active.deletePhoto(req.params.id.toLowerCase());
    if (!removed) return res.status(404).json({ error: 'not_found' });
    res.status(204).end();
  }));

  app.post(`${GALLERY_ROUTE}/owner-name`, asyncRoute(async (req, res) => {
    const active = await current();
    const config = active.config;
    if (!tokensMatch(req.params.token, config.galleryToken)) return deny(req, res);
    if (!originOk(req, env)) return res.status(403).json({ error: 'bad_origin' });
    if (!isJson(req)) return res.status(415).json({ error: 'json_only' });
    if (config.namePinned) return res.status(409).json({ error: 'pinned' });
    const raw = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body.ownerName : '';
    config.ownerName = cleanOwnerName(raw);
    await active.saveConfig();
    res.json({ ownerName: config.ownerName });
  }));

  app.post(`${GALLERY_ROUTE}/rotate-share`, asyncRoute(async (req, res) => {
    const active = await current();
    const config = active.config;
    if (!tokensMatch(req.params.token, config.galleryToken)) return deny(req, res);
    if (!originOk(req, env)) return res.status(403).json({ error: 'bad_origin' });
    if (config.sharePinned) return res.status(409).json({ error: 'pinned' });
    const previous = config.shareToken;
    config.shareToken = crypto.randomBytes(32).toString('hex');
    config.revokedShareTokens = cleanRevokedTokens(
      [...(config.revokedShareTokens || []), previous],
      config.shareToken
    );
    await active.saveConfig();
    res.json({ shareUrl: `${externalBase(req, env)}/s/${config.shareToken}` });
  }));

  app.get(GALLERY_ROUTE, asyncRoute(async (req, res) => {
    const active = await current();
    const config = active.config;
    if (!tokensMatch(req.params.token, config.galleryToken)) return deny(req, res);
    const photos = sortPhotos(await active.listPhotos()).filter(photoFile);
    const shareUrl = `${externalBase(req, env)}/s/${config.shareToken}`;
    const html = render(templates.gallery, {
      TITLE: 'Your photos',
      OWNER_NAME: escapeHtml(config.ownerName),
      GALLERY_TOKEN: config.galleryToken,
      SHARE_URL: escapeHtml(shareUrl),
      PHOTO_ITEMS: renderPhotoItems(photos, config.galleryToken),
      PHOTO_COUNT: escapeHtml(photos.length === 1 ? '1 photo' : `${photos.length} photos`),
      EMPTY_ATTR: photos.length ? ' hidden' : '',
      NAME_FORM_ATTR: config.namePinned ? ' hidden' : '',
      NAME_PIN_ATTR: config.namePinned ? '' : ' hidden',
      ROTATE_WRAP_ATTR: config.sharePinned ? ' hidden' : '',
      ROTATE_PIN_ATTR: config.sharePinned ? '' : ' hidden',
    });
    res.type('html').send(html);
  }));

  app.post(`${SHARE_ROUTE}/photo`, asyncRoute(async (req, res) => {
    const active = await current();
    const config = active.config;
    if (!tokensMatch(req.params.token, config.shareToken)) {
      if (shareIsRevoked(req.params.token, config)) return sendInactive(req, res);
      return deny(req, res);
    }
    if (!originOk(req, env)) return res.status(403).json({ error: 'bad_origin' });
    if (!isJson(req)) return res.status(415).json({ error: 'json_only' });
    try {
      const image = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body.image : '';
      const decoded = parseDataUrl(image, maxBytes);
      const entry = {
        id: crypto.randomBytes(16).toString('hex'),
        ext: decoded.ext,
        createdAt: new Date().toISOString(),
        seq: 0,
        bytes: decoded.buffer.length,
      };
      await active.addPhoto(entry, decoded.buffer, maxPhotos);
      res.status(201).json({ id: entry.id, createdAt: entry.createdAt });
    } catch (err) {
      if (err.status === 400 || err.status === 413 || err.status === 409) {
        return res.status(err.status).json({ error: err.message });
      }
      throw err;
    }
  }));

  app.get(SHARE_ROUTE, asyncRoute(async (req, res) => {
    const active = await current();
    const config = active.config;
    if (!tokensMatch(req.params.token, config.shareToken)) {
      if (shareIsRevoked(req.params.token, config)) return sendInactive(req, res);
      return deny(req, res);
    }
    const html = render(templates.consent, {
      TITLE: escapeHtml(`One photo will be sent to ${config.ownerName}`),
      OWNER_NAME: escapeHtml(config.ownerName),
      SHARE_TOKEN: config.shareToken,
    });
    res.type('html').send(html);
  }));

  app.use((req, res) => {
    const wantsJson = (req.get('accept') || '').includes('application/json')
      || (req.get('content-type') || '').toLowerCase().includes('application/json');
    if (wantsJson) return res.status(404).json({ error: 'not_found' });
    return res.status(404).type('html').send(templates.notFound);
  });

  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err && (err.type === 'entity.too.large' || err.status === 413)) {
      return res.status(413).json({ error: 'too_large' });
    }
    if (err instanceof SyntaxError && err.status === 400 && Object.prototype.hasOwnProperty.call(err, 'body')) {
      return res.status(400).json({ error: 'bad_json' });
    }
    console.error(err && err.message ? err.message : 'request failed');
    return res.status(500).json({ error: 'server_error' });
  });

  return app;
}

function printLinks(app, port) {
  const config = app.locals.config;
  const local = `http://localhost:${port}`;
  const lines = [
    '',
    'Consent Photo Share is running.',
    `Owner name: ${config.ownerName}`,
    '',
    'Friend link (send this to a friend):',
    `${local}/s/${config.shareToken}`,
    '',
    'Gallery link (keep this private — it shows every photo):',
    `${local}/g/${config.galleryToken}`,
    '',
    'The camera starts only after a friend taps Allow.',
    'A photo is stored only after they tap Send.',
    app.locals.storeKind === 'supabase'
      ? 'Photos and the friend link are stored in Supabase.'
      : 'Photos and the friend link are stored on local disk.',
    'These links are secrets. Do not paste this log in public.',
    '',
  ];
  console.log(lines.join('\n'));
  try {
    const file = path.join(app.locals.dataDir, 'links.txt');
    fs.writeFileSync(file, lines.join('\n'), { mode: 0o600 });
    tryChmod(file, 0o600);
  } catch {
    console.error('Could not write data/links.txt');
  }
}

async function startServer(options = {}) {
  const env = options.env || process.env;
  const port = Number(options.port || env.PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be a number from 1 to 65535.');
  }
  const app = createApp({ ...options, env });
  await app.locals.ready;
  const host = options.host || '0.0.0.0';
  const server = app.listen(port, host, () => {
    printLinks(app, port);
  });
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') console.error(`Port ${port} is already in use. Set PORT to another number.`);
    else console.error(err.message);
    process.exit(1);
  });
  return server;
}

if (require.main === module) {
  startServer().catch((err) => {
    console.error(err.message || 'The app could not start.');
    process.exit(1);
  });
}

module.exports = { createApp, startServer, cleanOwnerName };
