// Cloudflare Pages Function delegating /api/* to the shared SweepDeck Worker handler.
import { handleWorkerRequest } from '../../worker/index.mjs';

export function onRequest(context) {
  return handleWorkerRequest(context.request, context.env);
}
