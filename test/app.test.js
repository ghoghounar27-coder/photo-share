'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createApp, cleanOwnerName } = require('../server');

const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function jpegDataUrl(marker) {
  const buf = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from([marker])]);
  return { buf, url: `data:image/jpeg;base64,${buf.toString('base64')}` };
}

async function withServer(options, fn) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'consent-photo-'));
  const app = createApp({ dataDir, env: {}, ...options });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    await fn({ base, config: app.locals.config, dataDir, port });
  } finally {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

async function postJson(url, body, headers = {}) {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body ?? {}),
  });
}

test('owner name is plain text and cannot hide the consent sentence', () => {
  assert.equal(cleanOwnerName('  Ayesha   Khan \n'), 'Ayesha Khan');
  assert.equal(cleanOwnerName('   '), 'the owner');
  assert.equal(cleanOwnerName('Ali\u202E\u200B Khan'), 'Ali Khan');
  assert.equal(cleanOwnerName('<b>Hi</b>'), 'bHi/b');
  assert.equal(cleanOwnerName('a'.repeat(80)).length, 60);
});

test('DATA_DIR selects the folder that stores photos and links', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'consent-photo-'));
  try {
    const app = createApp({ env: { DATA_DIR: dataDir } });
    assert.equal(app.locals.dataDir, path.resolve(dataDir));
    assert.equal(fs.existsSync(path.join(dataDir, 'config.json')), true);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('weak gallery tokens are refused', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'consent-photo-'));
  try {
    assert.throws(() => createApp({ dataDir, env: {}, galleryToken: 'secret' }), /GALLERY_TOKEN/);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('home page cannot start a camera and does not reveal links', async () => {
  await withServer({ ownerName: 'Samina' }, async ({ base, config }) => {
    const res = await fetch(`${base}/`);
    const html = await res.text();
    assert.equal(res.status, 200);
    assert.match(html, /This page cannot start the camera/);
    assert.equal(html.includes('getUserMedia'), false);
    assert.equal(html.includes(config.galleryToken), false);
    assert.equal(html.includes(config.shareToken), false);
    assert.equal(res.headers.get('set-cookie'), null);
  });
});

test('short and guessable paths are not the gallery', async () => {
  await withServer({}, async ({ base, config }) => {
    for (const route of ['/gallery', '/photos', '/admin', '/camera', '/g/', '/s/', '/server.js', '/data/config.json', '/views/consent.html']) {
      const res = await fetch(base + route);
      const body = await res.text();
      assert.equal(res.status, 404, route);
      assert.equal(body.includes(config.galleryToken), false, route);
    }
    const health = await fetch(`${base}/health`);
    const healthBody = await health.json();
    assert.equal(healthBody.ok, true);
    assert.equal(healthBody.store, 'local');
    const robots = await fetch(`${base}/robots.txt`);
    assert.match(await robots.text(), /Disallow: \//);
  });
});

test('friend page shows the consent sentence before any camera hook', async () => {
  await withServer({ ownerName: 'Samina' }, async ({ base, config }) => {
    const res = await fetch(`${base}/s/${config.shareToken}`);
    const html = await res.text();
    assert.equal(res.status, 200);
    assert.match(html, /If you allow the camera, one photo of you will be taken and sent to <bdi class="name">Samina<\/bdi>\./);
    assert.match(html, /Allow turns the camera on\. It does not send a photo by itself\./);
    assert.match(html, /Agar aap camera ki ijazat dete hain/);
    assert.match(html, /<button id="allow"[^>]*>[\s\S]*?Allow and send my photo[\s\S]*?<\/button>/);
    assert.match(html, /<button id="decline"[^>]*>[\s\S]*?No thanks[\s\S]*?<\/button>/);
    assert.match(html, /JavaScript is off, so this page cannot use the camera/);
    assert.match(html, new RegExp(`data-upload-path="/s/${config.shareToken}/photo"`));
    assert.equal(html.includes('getUserMedia'), false);
    assert.equal(html.includes(config.galleryToken), false);
    assert.equal(html.includes('/g/'), false);
    assert.match(html, /<video id="preview" class="preview"[^>]*playsinline/);
    assert.doesNotMatch(html, /<video[^>]*autoplay/i);
    assert.doesNotMatch(html, /capture=/i);
    assert.doesNotMatch(html, /<input/i);

    const consent = html.match(/<section id="stage-consent"[^>]*>[\s\S]*?<\/section>/)[0];
    assert.equal(consent.includes('hidden'), false);
    assert.match(consent, /No thanks/);
    assert.doesNotMatch(consent, /Send this photo/);
    const preview = html.match(/<section id="stage-preview"[^>]*>/)[0];
    assert.match(preview, /hidden/);
    const review = html.match(/<section id="stage-review"[\s\S]*?<\/section>/)[0];
    assert.match(review, /hidden/);
    assert.match(review, /Send this photo/);
    assert.match(review, /Don't send/);
    assert.match(review, /It is not sent until you tap Send this photo\./);

    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.match(res.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
    assert.match(res.headers.get('permissions-policy'), /camera=\(self\)/);
    assert.match(res.headers.get('permissions-policy'), /microphone=\(\)/);
    assert.equal(res.headers.get('set-cookie'), null);

    const wrong = await fetch(`${base}/g/${config.shareToken}`);
    assert.equal(wrong.status, 404);
    assert.match(await wrong.text(), /This link is not valid/);
  });
});

test('camera and upload exist only inside the click handlers', () => {
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'consent.js'), 'utf8');
  const galleryJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'gallery.js'), 'utf8');
  const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

  const openStart = js.indexOf('// BEGIN openStream');
  const openEnd = js.indexOf('// END openStream');
  assert.ok(openStart >= 0 && openEnd > openStart);
  assert.match(js.slice(openStart, openEnd), /getUserMedia\(/);
  assert.equal(js.slice(0, openStart).includes('getUserMedia('), false);
  assert.equal(js.slice(openEnd).includes('getUserMedia('), false);
  assert.equal((js.match(/getUserMedia\s*\(/g) || []).length, 1);

  const sendStart = js.indexOf('// BEGIN onSend');
  const sendEnd = js.indexOf('// END onSend');
  assert.match(js.slice(sendStart, sendEnd), /fetch\(/);
  assert.equal((js.match(/fetch\s*\(/g) || []).length, 1);

  const top = js.split('\n').filter((line) => /^  \S/.test(line)).join('\n');
  assert.match(top, /addEventListener\('click', onAllow\)/);
  assert.match(top, /addEventListener\('click', onSend\)/);
  assert.match(top, /show\('consent'\)/);
  assert.equal(top.includes("show('preview')"), false);
  assert.equal(top.includes("show('done')"), false);
  assert.equal(top.includes('await openStream'), false);
  assert.doesNotMatch(top, /openStream\(\);/);
  assert.equal(top.includes('getUserMedia'), false);
  assert.equal(top.includes('fetch('), false);
  assert.match(js, /audio:\s*false/);
  assert.equal(js.includes('audio: true'), false);
  assert.doesNotMatch(js, /setInterval|serviceWorker|XMLHttpRequest|capture=/);

  assert.equal(galleryJs.includes('getUserMedia'), false);
  assert.equal(serverSrc.includes('http.request'), false);
  assert.equal(serverSrc.includes('https.request'), false);
  assert.equal(serverSrc.includes('fetch('), false);
});

test('gallery is private and shows the friend link', async () => {
  await withServer({ ownerName: 'Samina' }, async ({ base, config, dataDir }) => {
    const res = await fetch(`${base}/g/${config.galleryToken}`);
    const html = await res.text();
    assert.equal(res.status, 200);
    assert.match(html, /Keep this page private/);
    assert.match(html, /Copy link/);
    assert.match(html, /Generate new link/);
    assert.match(html, /Photos people sent you/);
    assert.match(html, new RegExp(`/s/${config.shareToken}`));
    assert.match(html, /sent to <bdi class="name" id="name-preview">Samina<\/bdi>/);
    assert.equal(html.includes('getUserMedia'), false);
    const mode = fs.statSync(path.join(dataDir, 'config.json')).mode & 0o777;
    assert.equal(mode, 0o600);

    const missing = await fetch(`${base}/g/${crypto.randomBytes(32).toString('hex')}`);
    assert.equal(missing.status, 404);
  });
});

test('a photo is stored only through the friend link and then listed newest first', async () => {
  await withServer({ ownerName: 'Samina' }, async ({ base, config }) => {
    const first = jpegDataUrl(0x11);
    const second = jpegDataUrl(0x22);
    const badUrl = await postJson(`${base}/s/${config.shareToken}/photo`, { image: 'http://127.0.0.1/secret.jpg' });
    assert.equal(badUrl.status, 400);
    const mismatch = await postJson(`${base}/s/${config.shareToken}/photo`, {
      image: `data:image/jpeg;base64,${PNG_B64}`,
    });
    assert.equal(mismatch.status, 400);
    const notJson = await fetch(`${base}/s/${config.shareToken}/photo`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: 'image',
    });
    assert.equal(notJson.status, 415);

    const evil = await postJson(`${base}/s/${config.shareToken}/photo`, { image: first.url }, {
      Origin: 'https://evil.example',
    });
    assert.equal(evil.status, 403);

    const usingGalleryToken = await postJson(`${base}/s/${config.galleryToken}/photo`, { image: first.url });
    assert.equal(usingGalleryToken.status, 404);

    const createdA = await postJson(`${base}/s/${config.shareToken}/photo`, { image: first.url }, { Origin: base });
    assert.equal(createdA.status, 201);
    const photoA = await createdA.json();
    const createdB = await postJson(`${base}/s/${config.shareToken}/photo`, { image: second.url });
    assert.equal(createdB.status, 201);
    const photoB = await createdB.json();

    const listRes = await fetch(`${base}/g/${config.galleryToken}/photos`);
    const list = await listRes.json();
    assert.deepEqual(list.photos.map((photo) => photo.id), [photoB.id, photoA.id]);
    assert.ok(list.photos[0].createdAt);

    const media = await fetch(`${base}/g/${config.galleryToken}/media/${photoB.id}`);
    assert.equal(media.status, 200);
    assert.equal(media.headers.get('content-type'), 'image/jpeg');
    const bytes = Buffer.from(await media.arrayBuffer());
    assert.deepEqual(bytes, second.buf);

    const hidden = await fetch(`${base}/g/${config.shareToken}/media/${photoB.id}`);
    assert.equal(hidden.status, 404);

    const page = await (await fetch(`${base}/g/${config.galleryToken}`)).text();
    assert.match(page, new RegExp(`/g/${config.galleryToken}/media/${photoB.id}`));

    const removed = await fetch(`${base}/g/${config.galleryToken}/media/${photoA.id}`, { method: 'DELETE' });
    assert.equal(removed.status, 204);
    const after = await (await fetch(`${base}/g/${config.galleryToken}/photos`)).json();
    assert.deepEqual(after.photos.map((photo) => photo.id), [photoB.id]);
    assert.equal((await fetch(`${base}/g/${config.galleryToken}/media/${photoA.id}`)).status, 404);
  });
});

test('a png upload is served only on the gallery token', async () => {
  await withServer({}, async ({ base, config }) => {
    const created = await postJson(`${base}/s/${config.shareToken}/photo`, {
      image: `data:image/png;base64,${PNG_B64}`,
    });
    assert.equal(created.status, 201);
    const { id } = await created.json();
    const media = await fetch(`${base}/g/${config.galleryToken}/media/${id}`);
    assert.equal(media.headers.get('content-type'), 'image/png');
    assert.equal(Buffer.from(await media.arrayBuffer()).toString('base64'), PNG_B64);
  });
});

test('the gallery stops accepting photos when it is full', async () => {
  await withServer({ maxPhotos: 1 }, async ({ base, config, dataDir }) => {
    const image = jpegDataUrl(0x33);
    assert.equal((await postJson(`${base}/s/${config.shareToken}/photo`, { image: image.url })).status, 201);
    const full = await postJson(`${base}/s/${config.shareToken}/photo`, { image: image.url });
    assert.equal(full.status, 409);
    const files = fs.readdirSync(path.join(dataDir, 'uploads'));
    assert.equal(files.length, 1);
  });
});

test('renaming the owner updates the consent sentence and strips markup', async () => {
  await withServer({ ownerName: 'Samina' }, async ({ base, config }) => {
    const renamed = await postJson(`${base}/g/${config.galleryToken}/owner-name`, {
      ownerName: '<script>alert(1)</script>',
    });
    assert.equal(renamed.status, 200);
    const body = await renamed.json();
    assert.equal(body.ownerName.includes('<'), false);
    assert.equal(body.ownerName.includes('>'), false);
    const html = await (await fetch(`${base}/s/${config.shareToken}`)).text();
    assert.equal(html.includes('<script>'), false);
    assert.match(html, /sent to <bdi class="name">scriptalert\(1\)\/script<\/bdi>\./);
    assert.match(html, /<title>One photo will be sent to scriptalert\(1\)\/script<\/title>/);

    const stranger = await postJson(`${base}/g/${config.shareToken}/owner-name`, { ownerName: 'Other' });
    assert.equal(stranger.status, 404);
  });
});

test('a pinned server name and friend token cannot be changed from the gallery', async () => {
  const shareToken = crypto.randomBytes(32).toString('hex');
  await withServer({
    env: { OWNER_NAME: 'Pinned', SHARE_TOKEN: shareToken },
  }, async ({ base, config }) => {
    assert.equal(config.shareToken, shareToken);
    assert.equal(config.namePinned, true);
    const rename = await postJson(`${base}/g/${config.galleryToken}/owner-name`, { ownerName: 'Other' });
    assert.equal(rename.status, 409);
    const rotate = await postJson(`${base}/g/${config.galleryToken}/rotate-share`, {});
    assert.equal(rotate.status, 409);
    const html = await (await fetch(`${base}/s/${shareToken}`)).text();
    assert.match(html, /sent to <bdi class="name">Pinned<\/bdi>\./);
  });
});

test('rotating the friend link turns the old link off and keeps photos', async () => {
  await withServer({ ownerName: 'Samina' }, async ({ base, config, dataDir }) => {
    const image = jpegDataUrl(0x44);
    const created = await postJson(`${base}/s/${config.shareToken}/photo`, { image: image.url });
    assert.equal(created.status, 201);
    const oldToken = config.shareToken;
    const rotated = await postJson(`${base}/g/${config.galleryToken}/rotate-share`, {});
    assert.equal(rotated.status, 200);
    const data = await rotated.json();
    assert.match(data.shareUrl, /^http:\/\/127\.0\.0\.1:\d+\/s\/[a-f0-9]{64}$/);
    const newToken = data.shareUrl.split('/s/')[1];
    assert.notEqual(newToken, oldToken);

    const oldPage = await fetch(`${base}/s/${oldToken}`);
    assert.equal(oldPage.status, 410);
    const oldHtml = await oldPage.text();
    assert.match(oldHtml, /This link is no longer active/);
    assert.match(oldHtml, /cannot use the camera/);
    assert.equal(oldHtml.includes('getUserMedia'), false);
    assert.equal(oldHtml.includes('Allow and send my photo'), false);
    assert.equal(oldHtml.includes('<video'), false);
    const oldUpload = await postJson(`${base}/s/${oldToken}/photo`, { image: image.url });
    assert.equal(oldUpload.status, 410);
    const fresh = await (await fetch(`${base}/s/${newToken}`)).text();
    assert.match(fresh, /sent to <bdi class="name">Samina<\/bdi>\./);
    assert.match(fresh, /Allow and send my photo/);
    const list = await (await fetch(`${base}/g/${config.galleryToken}/photos`)).json();
    assert.equal(list.photos.length, 1);

    const page = await (await fetch(`${base}/g/${config.galleryToken}`)).text();
    assert.match(page, new RegExp(`/s/${newToken}`));
    assert.match(page, /Generate new link/);
    assert.match(page, /Copy link/);
    assert.equal(page.includes(oldToken), false);

    const disk = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'));
    assert.equal(disk.shareToken, newToken);
    assert.ok(disk.revokedShareTokens.includes(oldToken));
    const restarted = createApp({ dataDir, env: {} });
    assert.equal(restarted.locals.config.shareToken, newToken);
    assert.ok(restarted.locals.config.revokedShareTokens.includes(oldToken));
  });
});

test('Supabase is used only when both URL and service role key are set', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'consent-photo-'));
  try {
    assert.throws(
      () => createApp({ dataDir, env: { SUPABASE_URL: 'https://abc.supabase.co' } }),
      /SUPABASE_SERVICE_ROLE_KEY/
    );
    assert.throws(
      () => createApp({ dataDir, env: { SUPABASE_SERVICE_ROLE_KEY: 'secret' } }),
      /SUPABASE_URL/
    );
    assert.throws(
      () => createApp({
        dataDir,
        env: { SUPABASE_URL: 'http://abc.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'secret' },
      }),
      /https/
    );
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Supabase keeps photos and the friend link across a restart', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'consent-photo-'));
  const galleryToken = crypto.randomBytes(32).toString('hex');
  const serviceKey = 'service-role-test-key';
  const state = { settings: null, photos: [], objects: new Map(), bucket: null, sawKey: false };

  function jsonResponse(status, body) {
    const text = body == null ? '' : JSON.stringify(body);
    return {
      ok: status >= 200 && status < 300,
      status,
      async text() { return text; },
      async json() { return text ? JSON.parse(text) : null; },
      async arrayBuffer() { return Buffer.from(text); },
    };
  }

  async function mockFetch(url, opts = {}) {
    const parsed = new URL(url);
    const method = opts.method || 'GET';
    if (opts.headers && opts.headers.Authorization === `Bearer ${serviceKey}`) state.sawKey = true;
    if (parsed.pathname === '/storage/v1/bucket' && method === 'POST') {
      state.bucket = JSON.parse(opts.body);
      return jsonResponse(200, { name: state.bucket.name });
    }
    if (parsed.pathname === '/rest/v1/app_settings' && method === 'GET') {
      return jsonResponse(200, state.settings ? [state.settings] : []);
    }
    if (parsed.pathname === '/rest/v1/app_settings' && method === 'POST') {
      state.settings = JSON.parse(opts.body);
      return jsonResponse(201, []);
    }
    if (parsed.pathname === '/rest/v1/app_settings' && method === 'PATCH') {
      state.settings = { ...state.settings, ...JSON.parse(opts.body) };
      return jsonResponse(204, null);
    }
    if (parsed.pathname === '/rest/v1/photos' && method === 'GET') {
      return jsonResponse(200, state.photos);
    }
    if (parsed.pathname === '/rest/v1/photos' && method === 'POST') {
      state.photos.push(JSON.parse(opts.body));
      return jsonResponse(201, []);
    }
    if (parsed.pathname === '/rest/v1/photos' && method === 'DELETE') {
      const id = parsed.searchParams.get('id').replace(/^eq\./, '');
      state.photos = state.photos.filter((photo) => photo.id !== id);
      return jsonResponse(204, null);
    }
    if (parsed.pathname.startsWith('/storage/v1/object/consent-photos/')) {
      const key = decodeURIComponent(parsed.pathname.split('/').pop());
      if (method === 'POST') {
        state.objects.set(key, Buffer.from(opts.body));
        return jsonResponse(200, { Key: key });
      }
      if (method === 'GET') {
        const bytes = state.objects.get(key);
        if (!bytes) return jsonResponse(404, { error: 'missing' });
        return {
          ok: true,
          status: 200,
          async text() { return ''; },
          async arrayBuffer() { return bytes; },
        };
      }
      if (method === 'DELETE') {
        state.objects.delete(key);
        return jsonResponse(200, {});
      }
    }
    return jsonResponse(500, { message: `unexpected ${method} ${parsed.pathname}` });
  }

  const env = {
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: serviceKey,
    GALLERY_TOKEN: galleryToken,
  };
  const app = createApp({ dataDir, env, fetchImpl: mockFetch });
  await app.locals.ready;
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal(app.locals.storeKind, 'supabase');
    assert.equal(state.bucket.public, false);
    assert.equal(state.bucket.name, 'consent-photos');
    assert.equal(state.sawKey, true);
    assert.equal(app.locals.config.galleryToken, galleryToken);
    const firstShare = app.locals.config.shareToken;
    const image = jpegDataUrl(0x55);
    const created = await postJson(`${base}/s/${firstShare}/photo`, { image: image.url });
    assert.equal(created.status, 201);
    const { id } = await created.json();
    const media = await fetch(`${base}/g/${galleryToken}/media/${id}`);
    assert.equal(media.status, 200);
    assert.deepEqual(Buffer.from(await media.arrayBuffer()), image.buf);
    const gallery = await (await fetch(`${base}/g/${galleryToken}`)).text();
    assert.equal(gallery.includes(serviceKey), false);
    assert.match(gallery, /Generate new link/);
    const rotated = await postJson(`${base}/g/${galleryToken}/rotate-share`, {});
    assert.equal(rotated.status, 200);
    const nextUrl = (await rotated.json()).shareUrl;
    const nextShare = nextUrl.split('/s/')[1];
    const oldPage = await fetch(`${base}/s/${firstShare}`);
    assert.equal(oldPage.status, 410);
    const oldHtml = await oldPage.text();
    assert.match(oldHtml, /This link is no longer active/);
    assert.equal(oldHtml.includes('getUserMedia'), false);
    const fresh = await (await fetch(`${base}/s/${nextShare}`)).text();
    assert.match(fresh, /If you allow the camera, one photo of you will be taken and sent to/);
    assert.match(fresh, /Allow and send my photo/);

    const restarted = createApp({ dataDir, env, fetchImpl: mockFetch });
    await restarted.locals.ready;
    assert.equal(restarted.locals.config.shareToken, nextShare);
    assert.equal(restarted.locals.config.galleryToken, galleryToken);
    assert.ok(restarted.locals.config.revokedShareTokens.includes(firstShare));
    assert.equal(state.photos.length, 1);
    const removed = await fetch(`${base}/g/${galleryToken}/media/${id}`, { method: 'DELETE' });
    assert.equal(removed.status, 204);
    assert.equal(state.photos.length, 0);
    assert.equal(state.objects.size, 0);
  } finally {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
