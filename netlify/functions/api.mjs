import crypto from 'node:crypto';
import { getStore } from '@netlify/blobs';

const ID_RE = /^[\w-]{8}$/;
const FILE_RE = /^[ab][0-3]\.jpg$/;
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const NANOID_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';

const BASE_HEADERS = { 'Cache-Control': 'no-store' };

function generateId(len = 8) {
  const bytes = crypto.randomBytes(len);
  let id = '';
  for (let i = 0; i < len; i++) {
    id += NANOID_ALPHABET[bytes[i] & 63];
  }
  return id;
}

function jsonResponse(status, data) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...BASE_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function textResponse(status, message = '') {
  return new Response(message, {
    status,
    headers: { ...BASE_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' },
  });
}

// Netlify Blobs defaults to EVENTUAL consistency: list() and re-reads of updated
// keys can be stale for up to ~60s. This app writes then immediately reads/lists
// (create session -> upload poses -> verify), so it needs read-after-write.
function openStore() {
  return getStore({ name: 'other-half', consistency: 'strong' });
}

async function readNames(store, id) {
  const [a, b] = await Promise.all([
    store.get(`${id}/name-a`, { type: 'text' }),
    store.get(`${id}/name-b`, { type: 'text' }),
  ]);
  const names = {};
  if (a) names.a = a;
  if (b) names.b = b;
  return names;
}

export default async (req) => {
  const url = new URL(req.url);
  const pathname = decodeURIComponent(url.pathname);
  const method = req.method.toUpperCase();

  try {
    const store = openStore();

    // GET /api/health  -> quick check that Blobs write+read works in production
    if (method === 'GET' && pathname === '/api/health') {
      const key = `_health/${Date.now()}`;
      await store.set(key, 'ok');
      const readBack = await store.get(key, { type: 'text' });
      await store.delete(key);
      return jsonResponse(readBack === 'ok' ? 200 : 500, { blobs: readBack === 'ok' ? 'ok' : 'read-back failed' });
    }

    // POST /api/session
    if (method === 'POST' && pathname === '/api/session') {
      let id;
      for (let i = 0; i < 5; i++) {
        const candidate = generateId(8);
        const existing = await store.get(`${candidate}/meta.json`);
        if (existing === null) {
          id = candidate;
          await store.setJSON(`${id}/meta.json`, { createdAt: Date.now() });
          break;
        }
      }
      if (!id) {
        return textResponse(500, 'Failed to allocate session');
      }
      return jsonResponse(201, { id });
    }

    // PUT /api/session/:id/:side/name
    const nameMatch = /^\/api\/session\/([^/]+)\/([^/]+)\/name$/.exec(pathname);
    if (method === 'PUT' && nameMatch) {
      const [, id, side] = nameMatch;
      if (!ID_RE.test(id) || (side !== 'a' && side !== 'b')) {
        return textResponse(400, 'Invalid session or side');
      }
      const meta = await store.get(`${id}/meta.json`);
      if (meta === null) {
        return textResponse(404, 'Session not found');
      }
      let parsed;
      try {
        parsed = await req.json();
      } catch {
        return textResponse(400, 'Invalid JSON');
      }
      const rawName = typeof parsed?.name === 'string' ? parsed.name.trim().slice(0, 24) : '';
      // Each side's name is its own key, so A and B can never overwrite each other.
      await store.set(`${id}/name-${side}`, rawName);
      return jsonResponse(200, { names: await readNames(store, id) });
    }

    // PUT /api/session/:id/:side/:pose
    const putMatch = /^\/api\/session\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(pathname);
    if (method === 'PUT' && pathname.startsWith('/api/session/')) {
      if (!putMatch) {
        return textResponse(400, 'Invalid session, side, or pose');
      }
      const [, id, side, pose] = putMatch;
      if (!ID_RE.test(id) || (side !== 'a' && side !== 'b') || !/^[0-3]$/.test(pose)) {
        return textResponse(400, 'Invalid session, side, or pose');
      }

      const meta = await store.get(`${id}/meta.json`);
      if (meta === null) {
        return textResponse(404, 'Session not found');
      }

      const contentType = (req.headers.get('content-type') || '').toLowerCase();
      if (contentType && !contentType.startsWith('image/jpeg')) {
        return textResponse(415, 'Expected image/jpeg');
      }

      const buf = await req.arrayBuffer();
      if (buf.byteLength > MAX_BODY_BYTES) {
        return textResponse(413, 'Payload too large');
      }
      if (buf.byteLength === 0) {
        return textResponse(400, 'Empty body');
      }

      // Reject overwrites of a finished side, but only AFTER validating the body so
      // a retry of an already-saved pose is harmless.
      const { blobs } = await store.list({ prefix: `${id}/` });
      const existingNames = new Set(blobs.map((b) => b.key.slice(`${id}/`.length)));
      const sideComplete = [0, 1, 2, 3].every((p) => existingNames.has(`${side}${p}.jpg`));
      const isExplicitPersonBRedo = side === 'b' && url.searchParams.get('redo') === '1';
      if (sideComplete && !isExplicitPersonBRedo) {
        return textResponse(409, `Side ${side} already complete`);
      }

      await store.set(`${id}/${side}${pose}.jpg`, buf, {
        metadata: { contentType: 'image/jpeg' },
      });
      return new Response(null, { status: 204, headers: BASE_HEADERS });
    }

    // GET /api/session/:id
    const getSessionMatch = /^\/api\/session\/([^/]+)$/.exec(pathname);
    if (method === 'GET' && pathname.startsWith('/api/session/')) {
      if (!getSessionMatch) {
        return textResponse(400, 'Invalid session ID');
      }
      const [, id] = getSessionMatch;
      if (!ID_RE.test(id)) {
        return textResponse(400, 'Invalid session ID');
      }
      const meta = await store.get(`${id}/meta.json`);
      if (meta === null) {
        return textResponse(404, 'Session not found');
      }
      const [{ blobs }, names] = await Promise.all([
        store.list({ prefix: `${id}/` }),
        readNames(store, id),
      ]);
      const files = blobs
        .map((b) => b.key.slice(`${id}/`.length))
        .filter((f) => FILE_RE.test(f))
        .sort();
      return jsonResponse(200, { files, names });
    }

    // GET /photos/:id/:file
    const photoMatch = /^\/photos\/([^/]+)\/([^/]+)$/.exec(pathname);
    if (method === 'GET' && pathname.startsWith('/photos/')) {
      if (!photoMatch) {
        return textResponse(400, 'Invalid photo path');
      }
      const [, id, file] = photoMatch;
      if (!ID_RE.test(id) || !FILE_RE.test(file)) {
        return textResponse(400, 'Invalid photo path');
      }
      const data = await store.get(`${id}/${file}`, { type: 'arrayBuffer' });
      if (!data) {
        return textResponse(404, 'Not found');
      }
      return new Response(data, {
        status: 200,
        headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-cache' },
      });
    }

    return textResponse(404, 'Not found');
  } catch (err) {
    console.error('Netlify API error:', method, pathname, err);
    // Surface the reason so the client (and you) can see what actually failed.
    return textResponse(500, `Internal server error: ${err?.name || 'Error'}: ${err?.message || err}`);
  }
};

export const config = {
  path: ['/api/*', '/photos/*'],
};
