'use strict';

/**
 * Supabase storage for photos and the friend-link token.
 * The gallery still serves images itself, after the gallery token is checked.
 * The bucket stays private. The service role key is used only from this server.
 */

const DEFAULT_BUCKET = 'consent-photos';

function resolveBackend(env) {
  const rawUrl = typeof env.SUPABASE_URL === 'string' ? env.SUPABASE_URL.trim() : '';
  const key = typeof env.SUPABASE_SERVICE_ROLE_KEY === 'string' ? env.SUPABASE_SERVICE_ROLE_KEY.trim() : '';
  const rawBucket = typeof env.SUPABASE_BUCKET === 'string' ? env.SUPABASE_BUCKET.trim() : '';
  if (!rawUrl && !key && !rawBucket) return null;
  if (!rawUrl || !key) {
    throw new Error('Set both SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY, or leave both unset to store photos on local disk.');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('SUPABASE_URL must be the https Project URL from Supabase.');
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('SUPABASE_URL must be the https Project URL from Supabase, with no password or query string.');
  }
  const bucket = rawBucket || DEFAULT_BUCKET;
  if (!/^[a-z0-9][a-z0-9-]{1,48}$/.test(bucket)) {
    throw new Error('SUPABASE_BUCKET must be a short lowercase name, such as consent-photos.');
  }
  return { url: parsed.origin, key, bucket };
}

function safeDetail(status, text, key) {
  const cleaned = String(text || '').split(key).join('').slice(0, 240);
  if (/PGRST|schema cache|app_settings|relation|photos/i.test(cleaned)) {
    return `Supabase is missing the app_settings or photos table (${status}). Run the SQL in the README.`;
  }
  return `Supabase request failed (${status}).`;
}

function normalizeTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toISOString();
}

function mapPhoto(row) {
  if (!row || typeof row.id !== 'string' || !/^[a-f0-9]{32}$/.test(row.id)) return null;
  if (!['jpg', 'png', 'webp'].includes(row.ext)) return null;
  if (typeof row.storage_path !== 'string' || !/^[a-f0-9]{32}\.(jpg|png|webp)$/.test(row.storage_path)) return null;
  return {
    id: row.id,
    ext: row.ext,
    storagePath: row.storage_path,
    createdAt: normalizeTime(row.created_at),
    seq: Number(row.seq) || 0,
    bytes: Number(row.bytes) || 0,
  };
}

function withLock() {
  let tail = Promise.resolve();
  return (fn) => {
    const run = tail.then(fn, fn);
    tail = run.then(() => {}, () => {});
    return run;
  };
}

async function openSupabaseStore({ backend, env, fetchImpl, helpers, ownerName, galleryToken, shareToken }) {
  const fetchFn = fetchImpl || fetch;
  const { normalizeToken, cleanOwnerName, cleanRevokedTokens, fail } = helpers;
  const lock = withLock();

  async function call(method, requestPath, body, { prefer, contentType, binary } = {}) {
    let res;
    try {
      res = await fetchFn(`${backend.url}${requestPath}`, {
        method,
        headers: {
          apikey: backend.key,
          Authorization: `Bearer ${backend.key}`,
          ...(contentType ? { 'Content-Type': contentType } : {}),
          ...(prefer ? { Prefer: prefer } : {}),
        },
        body,
        signal: AbortSignal.timeout(20000),
      });
    } catch (err) {
      const timedOut = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
      throw new Error(timedOut ? 'Supabase request timed out.' : 'Supabase could not be reached.');
    }
    if (binary) {
      if (res.status === 404) return null;
      if (!res.ok) {
        const text = typeof res.text === 'function' ? await res.text() : '';
        throw new Error(safeDetail(res.status, text, backend.key));
      }
      return Buffer.from(await res.arrayBuffer());
    }
    const text = typeof res.text === 'function' ? await res.text() : '';
    if (!res.ok) {
      const err = new Error(safeDetail(res.status, text, backend.key));
      err.status = res.status;
      throw err;
    }
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  async function ensureBucket() {
    let res;
    try {
      res = await fetchFn(`${backend.url}/storage/v1/bucket`, {
        method: 'POST',
        headers: {
          apikey: backend.key,
          Authorization: `Bearer ${backend.key}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          id: backend.bucket,
          name: backend.bucket,
          public: false,
        }),
        signal: AbortSignal.timeout(20000),
      });
    } catch {
      throw new Error('Supabase could not be reached.');
    }
    if (res.ok || res.status === 409) return;
    const text = typeof res.text === 'function' ? await res.text() : '';
    if (/exist/i.test(text)) return;
    throw new Error(safeDetail(res.status, text, backend.key));
  }

  await ensureBucket();
  const existingRows = await call('GET', '/rest/v1/app_settings?id=eq.1&select=*', null, {
    prefer: 'return=representation',
  });
  const saved = Array.isArray(existingRows) && existingRows[0] ? existingRows[0] : null;
  const savedRevoked = saved && Array.isArray(saved.revoked_share_tokens) ? saved.revoked_share_tokens : [];

  function pickToken(label, values) {
    for (const value of values) {
      if (typeof value === 'string' && value.trim()) return normalizeToken(label, value);
    }
    return normalizeToken(label, helpers.randomToken());
  }

  const config = {
    ownerName: cleanOwnerName(ownerName || env.OWNER_NAME || (saved && saved.owner_name) || 'the owner'),
    galleryToken: pickToken('GALLERY_TOKEN', [galleryToken, env.GALLERY_TOKEN, saved && saved.gallery_token]),
    shareToken: pickToken('SHARE_TOKEN', [shareToken, env.SHARE_TOKEN, saved && saved.share_token]),
    namePinned: Boolean(ownerName || env.OWNER_NAME),
    sharePinned: Boolean(shareToken || env.SHARE_TOKEN),
    revokedShareTokens: cleanRevokedTokens(savedRevoked, ''),
  };
  if (saved && typeof saved.share_token === 'string' && saved.share_token.trim().toLowerCase() !== config.shareToken) {
    config.revokedShareTokens.push(saved.share_token);
  }
  config.revokedShareTokens = cleanRevokedTokens(config.revokedShareTokens, config.shareToken);

  async function writeSettings() {
    const row = {
      owner_name: config.ownerName,
      gallery_token: config.galleryToken,
      share_token: config.shareToken,
      revoked_share_tokens: config.revokedShareTokens,
    };
    if (!saved && !writeSettings.created) {
      try {
        await call('POST', '/rest/v1/app_settings', JSON.stringify({ id: 1, ...row }), {
          contentType: 'application/json',
          prefer: 'return=minimal',
        });
      } catch (err) {
        if (err.status !== 409) throw err;
        await call('PATCH', '/rest/v1/app_settings?id=eq.1', JSON.stringify(row), {
          contentType: 'application/json',
          prefer: 'return=minimal',
        });
      }
      writeSettings.created = true;
      return;
    }
    await call('PATCH', '/rest/v1/app_settings?id=eq.1', JSON.stringify(row), {
      contentType: 'application/json',
      prefer: 'return=minimal',
    });
  }
  writeSettings.created = Boolean(saved);
  await writeSettings();

  async function listPhotos() {
    const rows = await call(
      'GET',
      '/rest/v1/photos?select=id,ext,storage_path,created_at,seq,bytes&order=seq.desc',
      null
    );
    if (!Array.isArray(rows)) throw fail(500, 'photos_unreadable');
    return rows.map(mapPhoto).filter(Boolean);
  }

  return {
    kind: 'supabase',
    config,
    async saveConfig() {
      return lock(async () => {
        config.revokedShareTokens = cleanRevokedTokens(config.revokedShareTokens, config.shareToken);
        await writeSettings();
      });
    },
    listPhotos,
    async addPhoto(entry, buffer, maxPhotos) {
      return lock(async () => {
        const photos = await listPhotos();
        if (photos.length >= maxPhotos) throw fail(409, 'full');
        entry.seq = photos.reduce((max, photo) => Math.max(max, Number(photo.seq) || 0), 0) + 1;
        const storagePath = `${entry.id}.${entry.ext}`;
        const mime = entry.ext === 'png' ? 'image/png' : entry.ext === 'webp' ? 'image/webp' : 'image/jpeg';
        await call(
          'POST',
          `/storage/v1/object/${backend.bucket}/${storagePath}`,
          buffer,
          { contentType: mime }
        );
        try {
          await call('POST', '/rest/v1/photos', JSON.stringify({
            id: entry.id,
            ext: entry.ext,
            storage_path: storagePath,
            created_at: entry.createdAt,
            seq: entry.seq,
            bytes: entry.bytes,
          }), {
            contentType: 'application/json',
            prefer: 'return=minimal',
          });
        } catch (err) {
          await call('DELETE', `/storage/v1/object/${backend.bucket}/${storagePath}`, null).catch(() => {});
          throw err;
        }
      });
    },
    async readPhoto(id) {
      const photos = await listPhotos();
      const photo = photos.find((item) => item.id === id);
      if (!photo) return null;
      const bytes = await call('GET', `/storage/v1/object/${backend.bucket}/${photo.storagePath}`, null, { binary: true });
      if (!bytes) return null;
      return { photo, bytes };
    },
    async deletePhoto(id) {
      return lock(async () => {
        const photos = await listPhotos();
        const photo = photos.find((item) => item.id === id);
        if (!photo) return false;
        await call('DELETE', `/storage/v1/object/${backend.bucket}/${photo.storagePath}`, null).catch(() => {});
        await call('DELETE', `/rest/v1/photos?id=eq.${id}`, null, { prefer: 'return=minimal' });
        return true;
      });
    },
  };
}

module.exports = { resolveBackend, openSupabaseStore, DEFAULT_BUCKET };
