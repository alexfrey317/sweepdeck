// Runtime-agnostic Web-Standard API router shared by local Node (src/server.mjs)
// and Cloudflare Workers (worker/index.mjs). Zero Node-specific imports.
import { classifySweep, normalizeUrl } from './classify.mjs';
import {
  HttpError,
  constantTimeEqual,
  extractBearerToken,
  prepareSweepPayload,
} from './schema.mjs';

export function buildCorsHeaders(request, { extId = '', allowedHosts = new Set() } = {}) {
  const origin = request.headers.get('origin') || '';
  const pinnedExt = extId ? `chrome-extension://${extId}` : null;
  const okExt = pinnedExt ? origin === pinnedExt : /^chrome-extension:\/\/[a-p]{32}$/i.test(origin);
  const reqOrigin = new URL(request.url).origin;
  let okCustomOrigin = false;
  if (origin) {
    try {
      const u = new URL(origin);
      okCustomOrigin = allowedHosts.has(u.host.toLowerCase()) || allowedHosts.has(u.hostname.toLowerCase());
    } catch {}
  }
  const okLocal = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);
  if (!origin || origin === reqOrigin || okLocal || okExt || okCustomOrigin) {
    return {
      'access-control-allow-origin': origin || reqOrigin,
      'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'access-control-allow-headers': 'content-type, authorization',
    };
  }
  return {};
}

export function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...extraHeaders },
  });
}

async function readJson(request, maxBytes = 64_000) {
  const ct = (request.headers.get('content-type') || '').toLowerCase();
  if (!ct.includes('application/json')) throw new HttpError(400, 'Content-Type must be application/json');
  const raw = await request.text();
  if (raw.length > maxBytes) throw new HttpError(400, 'Body too large');
  if (!raw) return {};
  try { return JSON.parse(raw); }
  catch { throw new HttpError(400, 'Invalid JSON'); }
}

export function createApiHandler({
  store,
  apiToken = '',
  ingestToken = '',
  requireAuth = false,
  piiMode = 'on-device',
  extId = '',
  allowedHosts = new Set(),
  localProfile = false,
  syncController = null,
}) {
  function checkAuth(request, path) {
    if (requireAuth && !apiToken) return { ok: false, status: 503, error: 'Server missing SWEEPDECK_API_TOKEN secret' };
    const required = path === '/api/ingest' ? (ingestToken || apiToken) : apiToken;
    if (!required) return { ok: true };
    const provided = extractBearerToken(request.headers.get('authorization'));
    if (constantTimeEqual(provided, required)) return { ok: true };
    if (path === '/api/ingest' && apiToken && constantTimeEqual(provided, apiToken)) return { ok: true };
    return { ok: false, status: 401, error: 'Unauthorized' };
  }

  return async function handleApiRequest(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    const cors = buildCorsHeaders(request, { extId, allowedHosts });

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    if (path === '/api/health' && request.method === 'GET') {
      return jsonResponse({ ok: true, now: Date.now(), authRequired: requireAuth || Boolean(apiToken), piiMode }, 200, cors);
    }

    const auth = checkAuth(request, path);
    if (!auth.ok) return jsonResponse({ error: auth.error }, auth.status, cors);

    try {
      if (path === '/api/stats' && request.method === 'GET') {
        const stats = await store.stats();
        const sync = syncController ? syncController.getState() : { running: false, managedBy: 'github-actions' };
        return jsonResponse({ ...stats, sync }, 200, cors);
      }

      if (path === '/api/queue' && request.method === 'GET') {
        const items = await store.listQueue({
          mode: url.searchParams.get('mode') || 'easy',
          category: url.searchParams.get('category') || 'all',
          limit: url.searchParams.get('limit') || 50,
        });
        return jsonResponse({ items }, 200, cors);
      }

      if (path === '/api/sweeps' && request.method === 'POST') {
        const body = await readJson(request);
        const payload = prepareSweepPayload(body, { normalizeUrl, classifySweep, defaultSource: 'manual' });
        if (!payload) throw new HttpError(400, 'Valid http(s) url is required');
        return jsonResponse(await store.upsertSweep(payload), 201, cors);
      }

      if (path === '/api/ingest' && request.method === 'POST') {
        const body = await readJson(request, 512_000);
        const rawList = Array.isArray(body.sweeps) ? body.sweeps : [];
        const prepared = [];
        for (const item of rawList.slice(0, 500)) {
          const payload = prepareSweepPayload(item, { normalizeUrl, classifySweep, defaultSource: 'ingest' });
          if (payload) prepared.push(payload);
        }
        const res = await store.ingestBatch(prepared, body.sources);
        return jsonResponse({ ok: true, ...res }, 200, cors);
      }

      const actionMatch = path.match(/^\/api\/sweeps\/(\d+)\/action$/);
      if (actionMatch && request.method === 'POST') {
        const body = await readJson(request);
        const updated = await store.applyAction(actionMatch[1], body.action, Date.now(), {
          reason: body.reason,
          target: body.target,
        });
        if (!updated) return jsonResponse({ error: 'Sweep not found' }, 404, cors);
        return jsonResponse({ sweep: updated }, 200, cors);
      }

      if (path === '/api/profile') {
        if (!localProfile) {
          return jsonResponse({ onDeviceOnly: true, message: 'Profile PII is stored strictly on-device.' }, 200, cors);
        }
        if (request.method === 'GET') return jsonResponse(await store.getProfile(), 200, cors);
        if (request.method === 'PUT') return jsonResponse(await store.saveProfile(await readJson(request)), 200, cors);
      }

      if (path === '/api/recipes' && request.method === 'GET') {
        return jsonResponse({ recipes: await store.listRecipes() }, 200, cors);
      }

      const recipeMatch = path.match(/^\/api\/recipes\/([^/]+)$/);
      if (recipeMatch && request.method === 'PUT') {
        const body = await readJson(request);
        return jsonResponse(await store.saveRecipe(decodeURIComponent(recipeMatch[1]), body), 200, cors);
      }
      if (recipeMatch && request.method === 'DELETE') {
        await store.deleteRecipe(decodeURIComponent(recipeMatch[1]));
        return jsonResponse({ ok: true }, 200, cors);
      }

      if (path === '/api/sync' && request.method === 'POST') {
        if (!syncController) return jsonResponse({ running: false, managedBy: 'github-actions' }, 200, cors);
        const body = await readJson(request);
        const groups = Array.isArray(body.groups) && body.groups.length ? body.groups : ['local', 'rss', 'sitemaps'];
        const started = syncController.start(groups);
        return jsonResponse({ started, sync: syncController.getState() }, started ? 202 : 200, cors);
      }
      if (path === '/api/sync/status' && request.method === 'GET') {
        const st = syncController ? syncController.getState() : { running: false, managedBy: 'github-actions' };
        return jsonResponse(st, 200, cors);
      }

      return jsonResponse({ error: 'Not found' }, 404, cors);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      return jsonResponse({ error: err.message }, status, cors);
    }
  };
}
