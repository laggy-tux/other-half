# Other Half

Two-person photo strip booth. Person A records 4 square poses, sends the `/s/<id>` link to Person B, and Person B records their half on the same beats from anywhere. Self-hosted photos are stored on local disk in `./data/<id>/`; hosted deployments use persistent object storage.

<img width="1822" height="967" alt="image" src="https://github.com/user-attachments/assets/0ceed1f6-fc37-4f9a-9064-874b9fecb48c" />


## Quick start (local)

Requirements: **Node.js 20+**

```bash
npm install   # optional: installs @fontsource-variable/archivo for self-hosted condensed Archivo font
npm start     # or: node server.js
```

Open [http://localhost:3000](http://localhost:3000).

> **Note on dependencies:** `server.js` is implemented with Node's built-in `node:http` and `node:crypto` modules so it runs out-of-the-box with `node server.js` even without `node_modules`. Installing `@fontsource-variable/archivo` via `npm install` enables the self-hosted condensed Archivo variable font at `/fonts/...` (with a system sans-serif fallback when absent).

## Deploying to Netlify

The repo is ready for Netlify out-of-the-box:

- [`netlify.toml`](netlify.toml) publishes `public/`, bundles `netlify/functions/api.mjs`, and rewrites `/s/*` to `/index.html`.
- [`netlify/functions/api.mjs`](netlify/functions/api.mjs) serves `/api/*` and `/photos/*` using **Netlify Blobs** (`@netlify/blobs`) for persistent photo and name storage with no external database needed.

Deploy via Git (connect the repo in Netlify — no build command needed, `npm install` runs automatically for `@netlify/blobs`) or the Netlify CLI:

```bash
npm install
npx netlify deploy --prod
```

## Deploying to Vercel

The repo is ready for Vercel:

- [`vercel.json`](vercel.json) serves `public/`, rewrites `/s/<id>` to the app, and routes `/photos/*` through the API.
- [`api/index.js`](api/index.js) handles sessions and photos using a private Vercel Blob store.

Import the repo into Vercel and create/connect a **private Blob store** in the project's Storage settings. Connect it to Production, Preview, and Development as needed; Vercel supplies the Blob credentials to the function. No build command is required. Deploy after connecting storage.

## Hosting & HTTPS (self-hosted alternative)

Browsers require **HTTPS** (or `localhost`) for `getUserMedia` camera access. Friends outside your local network need an HTTPS URL:

### 1. Cloudflare Quick Tunnel (primary, no account needed)

```bash
npm run tunnel
```

This runs `cloudflared tunnel --url http://localhost:3000` and prints a public `https://*.trycloudflare.com` URL. The URL changes on each run.

### 2. Stable alternatives

- **Tailscale Funnel**: `tailscale funnel 3000` gives a persistent `https://<machine>.<tailnet>.ts.net` URL.
- **Named Cloudflare Tunnel**: create a tunnel in Cloudflare Zero Trust pointing to `http://localhost:3000` on your own domain.

## Running 24/7 (Raspberry Pi / Linux)

Save a systemd unit at `/etc/systemd/system/other-half.service`:

```ini
[Unit]
Description=Other Half Photo Booth
After=network.target

[Service]
Type=simple
User=pi
WorkingDirectory=/home/pi/other-half
ExecStart=/usr/bin/node /home/pi/other-half/server.js
Restart=on-failure
Environment=PORT=3000

[Install]
WantedBy=multi-user.target
```

Enable and start it:

```bash
sudo systemctl enable --now other-half
```

## Swapping the song & beat timestamps

1. Replace `public/audio/song.mp3` with your own MP3 track.
2. Edit `BEATS` in `public/config.js` to match the 4 capture timestamps (in seconds):

```js
export const SONG = '/audio/song.mp3';
export const BEATS = [4.0, 8.0, 12.0, 16.0];
```

You can also toggle `GRAYSCALE` (`true` / `false`) in `public/config.js`.

## Testing on a real phone

1. Start the server (`node server.js` or `npm start`).
2. Start the tunnel (`npm run tunnel`) and copy the `https://*.trycloudflare.com` URL.
3. Open the URL in **Safari (iOS)** or **Chrome (Android)** (avoid in-app browsers like Instagram/WhatsApp, which often block `getUserMedia`).
4. Test Person A's front-camera capture, tap the native share sheet to send the `/s/<id>` link, complete Person B's capture on a second device, and save the finished PNG.

## Design & implementation notes

- **Dark-only monochrome theme**: warm charcoal paper (`#1c1a18`), near-black frames (`#0a0908`), and warm off-white ink (`#ece9e3`).
- **Storage & cleanup**: sessions live in `./data/<id>/` (`a0.jpg`–`a3.jpg`, `b0.jpg`–`b3.jpg`). Session folders older than 7 days are automatically deleted on startup and every 6 hours.
- **Path safety**: session IDs are validated against `^[\w-]{8}$` and photo filenames against `^[ab][0-3]\.jpg$`; invalid paths return `400`. Completed sides reject overwrites with `409`, except Person B's photos during an explicit redo.

## Troubleshooting Netlify uploads

- Open `https://<your-site>.netlify.app/api/health`. `{"blobs":"ok"}` means Netlify Blobs write + read works in production. Anything else means the function can't reach Blobs (check Netlify -> Logs -> Functions -> `api`).
- The capture screen now shows the real HTTP status and server message when an upload fails (for example `500 Internal server error: ...`), and the same detail is logged in the browser console.
- The function opens its store with `consistency: 'strong'`. Netlify Blobs defaults to eventual consistency, where `list()` and updated keys can lag, which breaks the "upload then verify" flow.
