// Thin Cloudflare Workers entry point delegating /api/* to the shared src/api.mjs router
// and serving PWA static assets + /autofill.js from env.ASSETS.
import { createApiHandler, jsonResponse } from '../src/api.mjs';
import { createD1Store } from './d1-store.mjs';

export async function handleWorkerRequest(request, env) {
  const path = new URL(request.url).pathname;

  if (!path.startsWith('/api/')) {
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return jsonResponse({ error: 'Not found' }, 404);
  }

  const handler = createApiHandler({
    store: env.__store || createD1Store(env.DB),
    apiToken: String(env.SWEEPDECK_API_TOKEN || '').trim(),
    ingestToken: String(env.SWEEPDECK_INGEST_TOKEN || '').trim(),
    requireAuth: true,
    piiMode: 'on-device',
    extId: String(env.SWEEPDECK_EXT_ID || '').trim(),
    localProfile: false,
  });
  return handler(request);
}

export default {
  fetch: handleWorkerRequest,
};
