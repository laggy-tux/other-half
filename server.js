import http from 'node:http';
import fs from 'node:fs/promises';
import { createReadStream, existsSync } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = path.join(__dirname, 'data');
const PUBLIC_DIR = path.join(__dirname, 'public');
const FONTS_DIR = path.join(__dirname, 'node_modules', '@fontsource-variable', 'archivo');

const ID_RE = /^[\w-]{8}$/;
const FILE_RE = /^[ab][0-3]\.jpg$/;
const MAX_BODY_BYTES = 5 * 1024 * 1024; // 5 MB
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours
const NANOID_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
};

function generateId(len = 8) {
  const bytes = crypto.randomBytes(len);
  let id = '';
  for (let i = 0; i < len; i++) {
    id += NANOID_ALPHABET[bytes[i] & 63];
  }
  return id;
}

async function ensureDataDir() {
  await fs.mkdir(DATA_DIR, { recursive: true });
}

async function cleanupOldSessions() {
  try {
    await ensureDataDir();
    const entries = await fs.readdir(DATA_DIR, { withFileTypes: true });
    const now = Date.now();
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (!ID_RE.test(entry.name)) continue;
      const dirPath = path.join(DATA_DIR, entry.name);
      try {
        const stat = await fs.stat(dirPath);
        if (now - stat.mtimeMs > MAX_AGE_MS) {
          await fs.rm(dirPath, { recursive: true, force: true });
        }
      } catch {
        // Ignore individual stat/rm errors
      }
    }
  } catch (err) {
    console.error('Cleanup error:', err.message);
  }
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendStatus(res, status, message = '') {
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(message),
  });
  res.end(message);
}

async function serveFile(req, res, filePath) {
  let stat;
  try {
    stat = await fs.stat(filePath);
    if (!stat.isFile()) {
      sendStatus(res, 404, 'Not found');
      return 404;
    }
  } catch {
    sendStatus(res, 404, 'Not found');
    return 404;
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const total = stat.size;
  const range = req.headers.range;

  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!match) {
      res.writeHead(416, { 'Content-Range': `bytes */${total}` });
      res.end();
      return 416;
    }
    const start = match[1] ? parseInt(match[1], 10) : 0;
    const end = match[2] ? Math.min(parseInt(match[2], 10), total - 1) : total - 1;
    if (start > end || start >= total) {
      res.writeHead(416, { 'Content-Range': `bytes */${total}` });
      res.end();
      return 416;
    }
    res.writeHead(206, {
      'Content-Type': contentType,
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': end - start + 1,
    });
    createReadStream(filePath, { start, end }).pipe(res);
    return 206;
  }

  const headers = {
    'Content-Type': contentType,
    'Content-Length': total,
    'Accept-Ranges': 'bytes',
  };
  if (ext === '.jpg' && filePath.startsWith(DATA_DIR)) {
    headers['Cache-Control'] = 'no-cache';
  }
  res.writeHead(200, headers);
  createReadStream(filePath).pipe(res);
  return 200;
}

function readRawBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let aborted = false;

    req.on('data', (chunk) => {
      if (aborted) return;
      size += chunk.length;
      if (size > maxBytes) {
        aborted = true;
        reject(Object.assign(new Error('Payload too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (!aborted) resolve(Buffer.concat(chunks));
    });

    req.on('error', (err) => {
      if (!aborted) reject(err);
    });
  });
}

async function handleRequest(req, res) {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = decodeURIComponent(url.pathname);
  const method = req.method || 'GET';

  let status = 500;
  try {
    // POST /api/session
    if (method === 'POST' && pathname === '/api/session') {
      await ensureDataDir();
      let id;
      for (let i = 0; i < 5; i++) {
        const candidate = generateId(8);
        const dirPath = path.join(DATA_DIR, candidate);
        if (!existsSync(dirPath)) {
          id = candidate;
          await fs.mkdir(dirPath, { recursive: true });
          break;
        }
      }
      if (!id) {
        sendStatus(res, 500, 'Failed to allocate session');
        status = 500;
        return;
      }
      sendJson(res, 201, { id });
      status = 201;
      return;
    }

    // PUT /api/session/:id/:side/name
    const nameMatch = /^\/api\/session\/([^/]+)\/([^/]+)\/name$/.exec(pathname);
    if (method === 'PUT' && nameMatch) {
      const [, id, side] = nameMatch;
      if (!ID_RE.test(id) || (side !== 'a' && side !== 'b')) {
        sendStatus(res, 400, 'Invalid session or side');
        status = 400;
        return;
      }
      const sessionDir = path.join(DATA_DIR, id);
      if (!existsSync(sessionDir)) {
        sendStatus(res, 404, 'Session not found');
        status = 404;
        return;
      }
      let body;
      try {
        body = await readRawBody(req, 1024);
      } catch (err) {
        status = err.status || 400;
        sendStatus(res, status, err.message);
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(body.toString('utf8'));
      } catch {
        sendStatus(res, 400, 'Invalid JSON');
        status = 400;
        return;
      }
      const rawName = typeof parsed.name === 'string' ? parsed.name.trim().slice(0, 24) : '';
      const metaPath = path.join(sessionDir, 'meta.json');
      let meta = {};
      try {
        meta = JSON.parse(await fs.readFile(metaPath, 'utf8'));
      } catch {
        // no existing meta
      }
      meta[side] = rawName;
      await fs.writeFile(metaPath, JSON.stringify(meta));
      sendJson(res, 200, { names: meta });
      status = 200;
      return;
    }

    // PUT /api/session/:id/:side/:pose
    const putMatch = /^\/api\/session\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(pathname);
    if (method === 'PUT' && pathname.startsWith('/api/session/')) {
      if (!putMatch) {
        sendStatus(res, 400, 'Invalid session, side, or pose');
        status = 400;
        return;
      }
      const [, id, side, pose] = putMatch;
      if (!ID_RE.test(id) || (side !== 'a' && side !== 'b') || !/^[0-3]$/.test(pose)) {
        sendStatus(res, 400, 'Invalid session, side, or pose');
        status = 400;
        return;
      }

      const sessionDir = path.join(DATA_DIR, id);
      if (!existsSync(sessionDir)) {
        sendStatus(res, 404, 'Session not found');
        status = 404;
        return;
      }

      const existing = await fs.readdir(sessionDir);
      const sideComplete = [0, 1, 2, 3].every((p) => existing.includes(`${side}${p}.jpg`));
      const isExplicitPersonBRedo = side === 'b' && url.searchParams.get('redo') === '1';
      if (sideComplete && !isExplicitPersonBRedo) {
        sendStatus(res, 409, `Side ${side} already complete`);
        status = 409;
        return;
      }

      const contentType = (req.headers['content-type'] || '').toLowerCase();
      if (contentType && !contentType.startsWith('image/jpeg')) {
        sendStatus(res, 415, 'Expected image/jpeg');
        status = 415;
        return;
      }

      let body;
      try {
        body = await readRawBody(req, MAX_BODY_BYTES);
      } catch (err) {
        status = err.status || 400;
        sendStatus(res, status, err.message);
        return;
      }

      if (!body || body.length === 0) {
        sendStatus(res, 400, 'Empty body');
        status = 400;
        return;
      }

      const destPath = path.join(sessionDir, `${side}${pose}.jpg`);
      await fs.writeFile(destPath, body);
      res.writeHead(204);
      res.end();
      status = 204;
      return;
    }

    // GET /api/session/:id
    const getSessionMatch = /^\/api\/session\/([^/]+)$/.exec(pathname);
    if (method === 'GET' && getSessionMatch) {
      const [, id] = getSessionMatch;
      if (!ID_RE.test(id)) {
        sendStatus(res, 400, 'Invalid session ID');
        status = 400;
        return;
      }
      const sessionDir = path.join(DATA_DIR, id);
      try {
        const stat = await fs.stat(sessionDir);
        if (!stat.isDirectory()) {
          sendStatus(res, 404, 'Session not found');
          status = 404;
          return;
        }
      } catch {
        sendStatus(res, 404, 'Session not found');
        status = 404;
        return;
      }

      const entries = await fs.readdir(sessionDir);
      const files = entries.filter((f) => FILE_RE.test(f)).sort();
      let names = {};
      try {
        names = JSON.parse(await fs.readFile(path.join(sessionDir, 'meta.json'), 'utf8'));
      } catch {
        // no meta.json yet
      }
      sendJson(res, 200, { files, names });
      status = 200;
      return;
    }

    // GET /photos/:id/:file
    const photoMatch = /^\/photos\/([^/]+)\/([^/]+)$/.exec(pathname);
    if (method === 'GET' && pathname.startsWith('/photos/')) {
      if (!photoMatch) {
        sendStatus(res, 400, 'Invalid photo path');
        status = 400;
        return;
      }
      const [, id, file] = photoMatch;
      if (!ID_RE.test(id) || !FILE_RE.test(file)) {
        sendStatus(res, 400, 'Invalid photo path');
        status = 400;
        return;
      }
      const filePath = path.join(DATA_DIR, id, file);
      status = await serveFile(req, res, filePath);
      return;
    }

    // GET /s/:id -> serve public/index.html
    const spaMatch = /^\/s\/([^/]+)\/?$/.exec(pathname);
    if (method === 'GET' && spaMatch) {
      const [, id] = spaMatch;
      if (!ID_RE.test(id)) {
        sendStatus(res, 400, 'Invalid session ID');
        status = 400;
        return;
      }
      status = await serveFile(req, res, path.join(PUBLIC_DIR, 'index.html'));
      return;
    }

    // GET /fonts/* -> serve from node_modules/@fontsource-variable/archivo if installed
    if (method === 'GET' && pathname.startsWith('/fonts/')) {
      const rel = pathname.slice('/fonts/'.length);
      const resolved = path.resolve(FONTS_DIR, rel);
      if (!resolved.startsWith(FONTS_DIR + path.sep)) {
        sendStatus(res, 400, 'Invalid path');
        status = 400;
        return;
      }
      status = await serveFile(req, res, resolved);
      return;
    }

    // Static files from public/
    if (method === 'GET' || method === 'HEAD') {
      const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const resolved = path.resolve(PUBLIC_DIR, relPath);
      if (!resolved.startsWith(PUBLIC_DIR + path.sep) && resolved !== PUBLIC_DIR) {
        sendStatus(res, 400, 'Invalid path');
        status = 400;
        return;
      }
      status = await serveFile(req, res, resolved);
      return;
    }

    sendStatus(res, 404, 'Not found');
    status = 404;
  } catch (err) {
    console.error('Server error:', err);
    if (!res.headersSent) {
      sendStatus(res, 500, 'Internal server error');
    }
    status = 500;
  } finally {
    console.log(`${method} ${pathname} ${status}`);
  }
}

await cleanupOldSessions();
setInterval(cleanupOldSessions, CLEANUP_INTERVAL_MS).unref();

const server = http.createServer(handleRequest);
server.listen(PORT, HOST, () => {
  console.log(`other-half listening on http://${HOST}:${PORT}`);
});
