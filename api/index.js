import { get, list, put } from '@vercel/blob';
import crypto from 'node:crypto';

const ID_RE = /^[\w-]{8}$/;
const FILE_RE = /^[ab][0-3]\.jpg$/;
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const NANOID_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';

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
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function textResponse(status, message = '') {
  return new Response(message, {
    status,
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
}

async function getSessionMeta(id) {
  const blob = await get(`${id}/meta.json`, { access: 'private' });
  if (!blob?.stream) return null;
  return JSON.parse(await new Response(blob.stream).text());
}

async function getSessionFiles(id) {
  const { blobs } = await list({ prefix: `${id}/` });
  return blobs
    .map((blob) => blob.pathname.slice(`${id}/`.length))
    .filter((file) => FILE_RE.test(file))
    .sort();
}

export default async function handler(request) {
    const url = new URL(request.url);
    const route = url.searchParams.get('path') || url.pathname.replace(/^\/api(?=\/|$)/, '');
    const pathname = `/${route.replace(/^\/+/, '')}`;
    const method = request.method.toUpperCase();

    try {
      if (method === 'POST' && pathname === '/session') {
        let id;
        for (let attempt = 0; attempt < 5; attempt++) {
          const candidate = generateId();
          const existing = await get(`${candidate}/meta.json`, { access: 'private' });
          if (existing === null) {
            id = candidate;
            await put(`${id}/meta.json`, JSON.stringify({
              names: {},
              createdAt: Date.now(),
            }), {
              access: 'private',
              contentType: 'application/json',
              allowOverwrite: false,
            });
            break;
          }
        }
        return id ? jsonResponse(201, { id }) : textResponse(500, 'Failed to allocate session');
      }

      const nameMatch = /^\/session\/([^/]+)\/([^/]+)\/name$/.exec(pathname);
      if (method === 'PUT' && nameMatch) {
        const [, id, side] = nameMatch;
        if (!ID_RE.test(id) || (side !== 'a' && side !== 'b')) {
          return textResponse(400, 'Invalid session or side');
        }
        const meta = await getSessionMeta(id);
        if (!meta) return textResponse(404, 'Session not found');

        let parsed;
        try {
          parsed = await request.json();
        } catch {
          return textResponse(400, 'Invalid JSON');
        }
        const rawName = typeof parsed?.name === 'string' ? parsed.name.trim().slice(0, 24) : '';
        meta.names = meta.names || {};
        meta.names[side] = rawName;
        await put(`${id}/meta.json`, JSON.stringify(meta), {
          access: 'private',
          contentType: 'application/json',
          allowOverwrite: true,
        });
        return jsonResponse(200, { names: meta.names });
      }

      const putMatch = /^\/session\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(pathname);
      if (method === 'PUT' && pathname.startsWith('/session/')) {
        if (!putMatch) return textResponse(400, 'Invalid session, side, or pose');
        const [, id, side, pose] = putMatch;
        if (!ID_RE.test(id) || (side !== 'a' && side !== 'b') || !/^[0-3]$/.test(pose)) {
          return textResponse(400, 'Invalid session, side, or pose');
        }
        if (!(await getSessionMeta(id))) return textResponse(404, 'Session not found');

        const files = await getSessionFiles(id);
        const sideComplete = [0, 1, 2, 3].every((index) => files.includes(`${side}${index}.jpg`));
        const isExplicitPersonBRedo = side === 'b' && url.searchParams.get('redo') === '1';
        if (sideComplete && !isExplicitPersonBRedo) return textResponse(409, `Side ${side} already complete`);

        const contentType = (request.headers.get('content-type') || '').toLowerCase();
        if (contentType && !contentType.startsWith('image/jpeg')) {
          return textResponse(415, 'Expected image/jpeg');
        }

        const body = await request.arrayBuffer();
        if (body.byteLength > MAX_BODY_BYTES) return textResponse(413, 'Payload too large');
        if (body.byteLength === 0) return textResponse(400, 'Empty body');

        await put(`${id}/${side}${pose}.jpg`, body, {
          access: 'private',
          contentType: 'image/jpeg',
          allowOverwrite: true,
          cacheControlMaxAge: 60,
        });
        return new Response(null, { status: 204 });
      }

      const getSessionMatch = /^\/session\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && getSessionMatch) {
        const [, id] = getSessionMatch;
        if (!ID_RE.test(id)) return textResponse(400, 'Invalid session ID');
        const meta = await getSessionMeta(id);
        if (!meta) return textResponse(404, 'Session not found');
        return jsonResponse(200, {
          files: await getSessionFiles(id),
          names: meta.names || {},
        });
      }

      const photoMatch = /^\/photos\/([^/]+)\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && pathname.startsWith('/photos/')) {
        if (!photoMatch) return textResponse(400, 'Invalid photo path');
        const [, id, file] = photoMatch;
        if (!ID_RE.test(id) || !FILE_RE.test(file)) return textResponse(400, 'Invalid photo path');

        const blob = await get(`${id}/${file}`, { access: 'private', useCache: false });
        if (blob?.statusCode !== 200 || !blob.stream) return textResponse(404, 'Not found');
        return new Response(blob.stream, {
          status: 200,
          headers: {
            'Content-Type': 'image/jpeg',
            'Cache-Control': 'no-cache',
          },
        });
      }

      return textResponse(404, 'Not found');
    } catch (error) {
      console.error('Vercel API error:', error);
      return textResponse(500, 'Internal server error');
    }
}
