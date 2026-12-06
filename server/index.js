import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db } from './db.js';
import { seedDatabase } from './seed.js';
import { handleApiRequest } from './api.js';
import { parseCookies } from './http.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const PORT = Number(process.env.PORT || 3000);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
};

function resolveStaticFile(pathname) {
  let cleanPath = decodeURIComponent(pathname);
  if (cleanPath === '/') cleanPath = '/index.html';

  const relPath = cleanPath.replace(/^\/+/, '');
  if (!relPath || relPath.includes('..')) return null;

  const candidates = [
    path.join(ROOT_DIR, relPath),
    path.join(PUBLIC_DIR, relPath),
  ];

  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    if (!resolved.startsWith(ROOT_DIR)) continue;
    if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
      return resolved;
    }
  }

  // Case-insensitive HTML lookup (e.g. /Login.html -> login.html, /men.html -> Men.html)
  if (relPath.toLowerCase().endsWith('.html') && !relPath.includes('/')) {
    const lowerTarget = relPath.toLowerCase();
    const entries = fs.readdirSync(ROOT_DIR);
    const match = entries.find((name) => name.toLowerCase() === lowerTarget);
    if (match) {
      const resolved = path.join(ROOT_DIR, match);
      if (fs.statSync(resolved).isFile()) return resolved;
    }
  }

  return null;
}

function hasValidSession(req) {
  const { dressx_session: token } = parseCookies(req);
  if (!token) return false;
  const row = db
    .prepare('SELECT expires_at FROM sessions WHERE token = ?')
    .get(token);
  return Boolean(row && row.expires_at > Date.now());
}

seedDatabase();

export const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

  if (url.pathname.startsWith('/api/')) {
    await handleApiRequest(req, res, url);
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed');
    return;
  }

  if (url.pathname === '/' && !hasValidSession(req)) {
    res.writeHead(302, { Location: '/login.html' });
    res.end();
    return;
  }

  const filePath = resolveStaticFile(url.pathname);
  if (!filePath) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  res.writeHead(200, { 'Content-Type': contentType });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(filePath).pipe(res);
});

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`Port ${PORT} is already in use. Stop the existing server or set a different PORT.`);
      process.exit(1);
    }
    throw err;
  });
  server.listen(PORT, () => {
    console.log(`DressX server running at http://localhost:${PORT}`);
  });
}
