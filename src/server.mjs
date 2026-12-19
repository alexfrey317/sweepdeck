// Thin Node HTTP server wrapping the shared Web-Standard API router (src/api.mjs)
// plus local PWA static file serving and canonical /autofill.js delivery.
import { createServer } from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApiHandler, jsonResponse } from './api.mjs';
import { openDb } from './db.mjs';
import { runSync } from './sources.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const PUBLIC_DIR = join(ROOT, 'public');
const AUTOFILL_PATH = join(ROOT, 'extension', 'autofill.js');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function parseAllowedHosts() {
  return new Set(
    String(process.env.SWEEPDECK_ALLOWED_HOSTS || '')
      .split(',')
      .map(h => h.trim().toLowerCase())
      .filter(Boolean),
  );
}

function isAllowedHost(req, allowedHosts) {
  const host = String(req.headers.host || '').toLowerCase();
  if (/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)) return true;
  const hostOnly = host.replace(/:\d+$/, '');
  return allowedHosts.has(host) || allowedHosts.has(hostOnly);
}

function readRawBody(req, maxBytes = 600_000) {
  return new Promise((resolveBody, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', chunk => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error('Body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolveBody(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function writeWebResponse(res, webRes) {
  const headers = {};
  webRes.headers.forEach((v, k) => { headers[k] = v; });
  res.writeHead(webRes.status, headers);
  const buf = Buffer.from(await webRes.arrayBuffer());
  res.end(buf);
}

function isRegularFile(path) {
  try { return statSync(path).isFile(); }
  catch { return false; }
}

export function createAppServer({
  dbPath = join(ROOT, 'data', 'sweepdeck.sqlite'),
  syncRunner = runSync,
  apiToken = process.env.SWEEPDECK_API_TOKEN || '',
  ingestToken = process.env.SWEEPDECK_INGEST_TOKEN || '',
} = {}) {
  const store = openDb(dbPath);
  let syncState = { running: false, startedAt: null, finishedAt: null, lastReport: null, error: null };

  function startSync(groups) {
    if (syncState.running) return false;
    syncState = { running: true, startedAt: Date.now(), finishedAt: null, lastReport: null, error: null };
    syncRunner(store, { groups })
      .then(report => {
        syncState = { running: false, startedAt: syncState.startedAt, finishedAt: Date.now(), lastReport: report, error: null };
      })
      .catch(err => {
        syncState = { running: false, startedAt: syncState.startedAt, finishedAt: Date.now(), lastReport: null, error: err.message };
      });
    return true;
  }

  const syncController = { start: startSync, getState: () => syncState };

  const server = createServer(async (req, res) => {
    const allowedHosts = parseAllowedHosts();
    if (!isAllowedHost(req, allowedHosts)) {
      return writeWebResponse(res, jsonResponse({ error: 'Forbidden host' }, 403));
    }

    const hostHeader = req.headers.host || '127.0.0.1';
    const fullUrl = new URL(req.url || '/', `http://${hostHeader}`);
    const path = fullUrl.pathname;

    if (path.startsWith('/api/')) {
      try {
        const hasBody = !['GET', 'HEAD', 'OPTIONS'].includes(req.method || 'GET');
        const body = hasBody ? await readRawBody(req) : undefined;
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
          if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(', ') : v);
        }
        const webReq = new Request(fullUrl.toString(), { method: req.method, headers, body });
        const handleApi = createApiHandler({
          store,
          apiToken,
          ingestToken,
          requireAuth: false,
          piiMode: 'local',
          extId: process.env.SWEEPDECK_EXT_ID || '',
          allowedHosts,
          localProfile: true,
          syncController,
        });
        return writeWebResponse(res, await handleApi(webReq));
      } catch (err) {
        const status = /Body too large/.test(err.message) ? 400 : 500;
        return writeWebResponse(res, jsonResponse({ error: err.message }, status));
      }
    }

    // Serve canonical autofill engine directly for iOS WKWebView and diagnostics.
    if (path === '/autofill.js' && req.method === 'GET' && isRegularFile(AUTOFILL_PATH)) {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' });
      res.end(readFileSync(AUTOFILL_PATH));
      return;
    }

    // Static PWA assets with strict directory boundary and regular-file check.
    if (req.method === 'GET') {
      const rel = path === '/' ? 'index.html' : path.replace(/^\/+/, '');
      const filePath = resolve(PUBLIC_DIR, rel);
      if (!filePath.startsWith(PUBLIC_DIR + sep) || !isRegularFile(filePath)) {
        return writeWebResponse(res, jsonResponse({ error: 'Not found' }, 404));
      }
      res.writeHead(200, { 'content-type': MIME[extname(filePath)] || 'application/octet-stream' });
      res.end(readFileSync(filePath));
      return;
    }

    return writeWebResponse(res, jsonResponse({ error: 'Not found' }, 404));
  });

  return { server, store, startSync };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const host = process.env.HOST || '127.0.0.1';
  const port = Number(process.env.PORT || 3195);
  const { server, startSync } = createAppServer();
  server.listen(port, host, () => {
    console.log(`SweepDeck running at http://${host}:${port}`);
    // Pull existing local detector databases immediately on startup (zero network calls).
    startSync(['local']);
  });
}
