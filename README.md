# Send a photo

A small web app for collecting a photo that a friend **chooses** to send. The friend sees a plain consent screen before the camera turns on. The photo is uploaded only after they tap **Send this photo**.

The page is in English and Urdu. Urdu is shown in Nastaliq (when the phone has a Nastaliq font) and in Roman Urdu, so the consent sentence is readable either way.

## Consent comes first

These steps are the product. They are there so a friend knows what will happen. Do not remove them to make the link quieter or faster.

- The friend page says, in large text: **If you allow the camera, one photo of you will be taken and sent to [your name].**
- The camera is requested only after the friend taps **Allow and send my photo**. The page does not open the camera by itself.
- That button only starts a live preview. The friend takes the photo, looks at it, and it is uploaded only when they tap **Send this photo**.
- **No thanks**, **Stop — don't send**, and **Don't send** upload nothing.
- There is no background capture, no hidden preview, and no auto-submit.
- The friend page does not link to the private gallery.
- The server does not record IP addresses, and it does not download images from other sites.

When you send the link, say that you are asking for one photo and that the page will tell them it is sent to you.

The page stays in the normal browser, on purpose, so the camera prompt is the browser's own prompt.

## Run it

You need Node.js 18 or newer.

```bash
npm install
npm start
```

The terminal prints two links. The same text is saved in `data/links.txt`.

- **Friend link** (`/s/...`): send this one to a friend.
- **Gallery link** (`/g/...`): open this yourself. It lists every photo, newest first, with the time it arrived. Do not send this link to friends.

On the gallery page, type the name friends should see, save it, then copy the friend link. The consent sentence uses that name. The sentence itself stays the same.

`http://localhost:3000` can use the camera on that same computer. A phone opening a plain `http://192.168...` address cannot: mobile browsers only allow the camera on `https`, or on localhost. The consent buttons still appear. If the camera cannot start, the page says that nothing was sent.

## What a friend does

1. Opens the friend link and reads the consent screen. The camera is still off.
2. Taps **Allow and send my photo**, then answers the browser's camera prompt. Or taps **No thanks**, and nothing is taken.
3. Sees themselves in a live preview and taps **Take photo**.
4. Sees the picture and taps **Send this photo**, **Retake**, or **Don't send**.
5. Sees a confirmation. They can close the page. The camera is off.

The picture then shows at the top of the gallery.

## Name and friend link

- **Your name** on the gallery is the name inside the consent sentence.
- **Copy link** copies the current friend link.
- **Generate new link** makes a new friend link and turns the old one off. Tap it once, read the note, then tap it again. Photos already in the gallery stay. The old address shows **This link is no longer active** and does not open the camera or accept a photo.
- The active friend token, and the tokens you have turned off, are saved. Without Supabase they are in `data/config.json`. With Supabase they are in the `app_settings` table. Either way they are still there after a restart.
- A new friend link uses the same consent screen. The friend still has to tap **Allow and send my photo**, take the picture, and tap **Send this photo**.
- If `OWNER_NAME` or `SHARE_TOKEN` is set in the environment, the gallery page will not override it. Leave `SHARE_TOKEN` unset if you want **Generate new link** to work.

## Free hosting (Render + Supabase)

A friend's phone can open the camera only on **https**. [Render](https://render.com)'s free web service gives you that address, but its disk is wiped whenever the service restarts. [Supabase](https://supabase.com)'s free project keeps the photos and the current friend link. Leave the Supabase variables unset on your own computer: `npm start` still stores everything in the `data/` folder.

The startup log contains the gallery link. Do not publish that log. Do not commit the Supabase service role key.

### 1. Create a free Supabase project

1. Open [supabase.com](https://supabase.com) and create a free account.
2. Click **New project**. Pick a name, a database password, and a region close to you. Wait until the project status is healthy. This can take a minute.
3. In the left sidebar open **Project Settings** (the gear), then **API** (or **Data API**).
4. Copy **Project URL**. That value is `SUPABASE_URL`. It looks like `https://abcdefgh.supabase.co`.
5. On the same page, under **Project API keys**, reveal the **service_role** secret. That value is `SUPABASE_SERVICE_ROLE_KEY`.
   Copy the **service_role** key, not the **anon** public key. The service role key can read and write every photo. Put it only in Render's environment settings. Never put it in the app pages, a screenshot, or git.

You do not create the storage bucket by hand. On startup the app creates a **private** bucket named `consent-photos`. Leave that bucket private. A public bucket would let people open photo files without the gallery link.

### 2. Create the tables

In the Supabase dashboard open **SQL Editor**, click **New query**, paste this, and click **Run**. The same SQL is in `supabase/schema.sql`.

```sql
create table if not exists app_settings (
  id integer primary key,
  owner_name text not null,
  gallery_token text not null,
  share_token text not null,
  revoked_share_tokens jsonb not null default '[]'::jsonb,
  constraint app_settings_singleton check (id = 1)
);

create table if not exists photos (
  id text primary key,
  ext text not null check (ext in ('jpg', 'png', 'webp')),
  storage_path text not null,
  created_at timestamptz not null default now(),
  seq bigint not null,
  bytes integer not null check (bytes > 0)
);

alter table app_settings enable row level security;
alter table photos enable row level security;
```

`app_settings` holds your name, the gallery secret, the active friend-link token, and friend tokens you have turned off. `photos` holds the time and storage path of each picture. The image bytes go in the private Storage bucket. Row level security is on and there is no public policy, so the anon key cannot read these tables. The server uses the service role key.

### 3. Make a gallery secret

On your computer, in a terminal:

```bash
openssl rand -hex 32
```

Save that long hex string somewhere private. It is `GALLERY_TOKEN`. The gallery address will be:

```text
https://YOUR-SERVICE.onrender.com/g/THAT_HEX_STRING
```

Do not invent a short password. The app refuses a short token.

### 4. Put the code where Render can see it

Render deploys from GitHub, GitLab, or Bitbucket. It cannot clone `https://origin.cursor.com/git/ghogho-unar/photo-share.git` directly. Create a **private** GitHub repository, then from a clone of this project:

```bash
git remote add github https://github.com/YOUR_NAME/photo-share.git
git push github main
```

### 5. Create the free Render web service

1. Open [dashboard.render.com](https://dashboard.render.com) and sign up.
2. Click **New +** → **Web Service**.
3. Connect the GitHub repo you just pushed. Pick the `main` branch.
4. Use these settings:
   - **Runtime:** Node
   - **Build command:** `npm ci --omit=dev`
   - **Start command:** `node server.js`
   - **Instance type:** Free
   - **Health check path:** `/health`
5. Open **Environment** and add:

| Key | Value |
| --- | --- |
| `SUPABASE_URL` | The Project URL from step 1. |
| `SUPABASE_SERVICE_ROLE_KEY` | The service_role secret from step 1. |
| `SUPABASE_BUCKET` | `consent-photos` |
| `GALLERY_TOKEN` | The hex string from step 3. |
| `PUBLIC_BASE_URL` | `https://YOUR-SERVICE.onrender.com` with no slash at the end. Use the hostname Render shows you. |
| `TRUST_PROXY` | `1` |
| `PORT` | Leave this out. Render sets `PORT` itself. |

Leave `SHARE_TOKEN` empty so **Generate new link** works. The new friend token is saved in Supabase.

6. Click **Deploy**. The first deploy takes a few minutes.
7. When it is live, open `https://YOUR-SERVICE.onrender.com/g/YOUR_GALLERY_TOKEN` on your phone or computer. Set your name, then tap **Copy link**. Send that friend link. It is `https://…`, so the friend's phone can use the camera.

A free Render service sleeps when nobody has opened it for a while. The first visit after that can take about a minute. A free Supabase project can pause after a week with no traffic. The photos and the current friend link are still there when it wakes up. Generating a new friend link still turns the old one off, including after a restart.

### Checklist

- [ ] Supabase project created, SQL query run, service_role key copied (not the anon key).
- [ ] Code pushed to a private GitHub repo.
- [ ] Render free Web Service, build `npm ci --omit=dev`, start `node server.js`, health check `/health`.
- [ ] Env set: `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_BUCKET=consent-photos`, `GALLERY_TOKEN`, `PUBLIC_BASE_URL=https://your-service.onrender.com`, `TRUST_PROXY=1`. `PORT` and `SHARE_TOKEN` left unset.
- [ ] Gallery opens at `https://your-service.onrender.com/g/YOUR_GALLERY_TOKEN`. Friend link copied from that page and tried on a phone.

### Your own computer, Docker, or a VPS

Without the Supabase variables, photos stay in `data/` on that machine.

```bash
npm install
npm start
```

Docker:

```bash
docker compose up --build
```

A VPS with Caddy:

```bash
npm ci --omit=dev
PORT=3000 TRUST_PROXY=1 PUBLIC_BASE_URL=https://photos.example.com node server.js
```

```
photos.example.com {
  reverse_proxy localhost:3000
}
```

`PUBLIC_BASE_URL` is the origin friends use, with no path on the end.

### Environment

| Variable | Purpose |
| --- | --- |
| `PORT` | Defaults to `3000`. Render sets this. Do not set it there. |
| `OWNER_NAME` | Name in the consent sentence. Defaults to `the owner`. When set, the gallery page cannot change it. |
| `GALLERY_TOKEN` | Gallery secret. 32 to 128 hex characters. On Render, set this so you know the gallery link. |
| `SHARE_TOKEN` | Optional fixed friend-link token. Leave unset so **Generate new link** works. |
| `DATA_DIR` | Local folder when Supabase is off. Defaults to `./data`. |
| `TRUST_PROXY` | Set to `1` on Render or behind any https proxy. |
| `PUBLIC_BASE_URL` | `https://` origin copied into the friend link, such as `https://your-service.onrender.com`. |
| `SUPABASE_URL` | Supabase Project URL. Leave unset to use local disk. |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase service_role secret. Required if `SUPABASE_URL` is set. |
| `SUPABASE_BUCKET` | Private Storage bucket. Defaults to `consent-photos`. |

Create a token with `openssl rand -hex 32`. The app will not start with a short token. Setting only one of `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` also stops startup, so a half-configured host does not silently fall back to a disk that Render will wipe.

## Routes

| Method | Path | What it is |
| --- | --- | --- |
| `GET` | `/` | Home. This page cannot start the camera and has no secret links. |
| `GET` | `/health` | Health check. |
| `GET` | `/s/:shareToken` | Friend consent page. |
| `POST` | `/s/:shareToken/photo` | Stores one photo after the friend taps Send. |
| `GET` | `/g/:galleryToken` | Private gallery, newest photo first. |
| `GET` | `/g/:galleryToken/photos` | Photo list as JSON. |
| `GET` | `/g/:galleryToken/media/:id` | One image. The gallery token is required. |
| `DELETE` | `/g/:galleryToken/media/:id` | Removes one photo from the gallery. |
| `POST` | `/g/:galleryToken/owner-name` | Saves the name friends see. |
| `POST` | `/g/:galleryToken/rotate-share` | Generates a new friend link. The previous friend link returns "This link is no longer active". |

`/gallery`, `/photos`, and other short paths are not the gallery. Each token is long and random.

## Where photos are stored

With `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` set:

- Image files are in the private Supabase Storage bucket (`consent-photos` unless you change `SUPABASE_BUCKET`).
- Each photo's id, time, and storage path are in the `photos` table.
- Your name, the gallery secret, the active friend token, and turned-off friend tokens are in `app_settings`.
- The gallery page still loads images only after the gallery token is checked. The bucket is not public.

Without those variables, the same data is on local disk:

- `data/config.json` — your name, the gallery token, the active friend token, and friend tokens you have turned off.
- `data/photos.json` — id and time for each photo.
- `data/uploads/` — the image files. The app tries to keep these readable only by the user running the server.
- `data/links.txt` — the links from the last startup.

Anyone who has the gallery link can see the photos. On Supabase, anyone who has the service role key can too. Keep both private. HTTPS encrypts the photo on the way from the phone to the server.

Each photo can be about 8 MB. The gallery holds 1000 photos. The browser re-encodes the picture the friend saw in the preview, so the file is that preview, not an untouched file from the camera roll. The page does not ask for the microphone.

Lost the gallery link? It is the `GALLERY_TOKEN` you set on Render, or the value in `app_settings` / `data/config.json` / the startup log. Use **Generate new link** on the gallery page to replace a friend link. That does not delete photos.

## Tests

```bash
npm test
```
