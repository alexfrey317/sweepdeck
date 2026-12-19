// Manual & GitHub Actions CLI for polite delta sync.
// Persists a last_push_ok_at watermark in kv so failed cloud pushes retry automatically
// on the next run without stranding sweeps, and paginates by (updated_at, id).
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.mjs';
import { runSync } from './sources.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const WATERMARK_KEY = 'last_push_ok_at';

function toIngestRow(s) {
  return {
    url: s.url,
    rulesUrl: s.rules_url,
    source: s.source,
    title: s.title,
    sponsor: s.sponsor,
    prizeSummary: s.prize_summary,
    arvUsd: s.arv_usd,
    categories: s.categories,
    difficulty: s.difficulty,
    platform: s.platform,
    frequency: s.frequency,
    endsAt: s.ends_at,
    instructions: s.instructions,
  };
}

export async function pushToRemote(store, {
  remoteUrl,
  token,
  sinceMs = null,
  chunkSize = 100,
  fetchImpl = fetch,
} = {}) {
  const base = String(remoteUrl || '').replace(/\/+$/, '');
  if (!base) throw new Error('SWEEPDECK_REMOTE_URL is required for --push');
  if (!token) throw new Error('SWEEPDECK_INGEST_TOKEN (or SWEEPDECK_API_TOKEN) is required for --push');

  const effectiveSince = sinceMs !== null ? Number(sinceMs) : Number(store.getKv(WATERMARK_KEY) || 0);
  const sources = store.stats().sources;

  let pushed = 0;
  let inserted = 0;
  let updated = 0;
  let afterUpdatedAt = -1;
  let afterId = 0;
  let highestUpdatedAt = effectiveSince;
  let sentFirst = false;

  while (true) {
    const page = store.listUpdatedPage({ sinceMs: effectiveSince, afterUpdatedAt, afterId, limit: chunkSize });
    if (!page.length && sentFirst) break;

    const res = await fetchImpl(`${base}/api/ingest`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        sweeps: page.map(toIngestRow),
        sources: !sentFirst ? sources : undefined,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Remote ingest failed (${res.status}): ${data.error || 'unknown error'}`);

    sentFirst = true;
    pushed += page.length;
    inserted += data.inserted || 0;
    updated += data.updated || 0;

    if (!page.length) break;
    const last = page[page.length - 1];
    afterUpdatedAt = last.updated_at;
    afterId = last.id;
    if (last.updated_at > highestUpdatedAt) highestUpdatedAt = last.updated_at;
    if (page.length < chunkSize) break;
  }

  // Advance watermark only after every page succeeded.
  store.setKv(WATERMARK_KEY, highestUpdatedAt > 0 ? highestUpdatedAt + 1 : Date.now());
  return { pushed, inserted, updated };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const doPush = args.includes('--push');
  const pushAll = args.includes('--push-all');
  const groups = args.filter(a => !a.startsWith('--'));
  const store = openDb(join(ROOT, 'data', 'sweepdeck.sqlite'));

  try {
    const report = await runSync(store, { groups: groups.length ? groups : ['local', 'rss', 'sitemaps'] });
    const output = { sync: report };
    if (doPush || pushAll) {
      output.push = await pushToRemote(store, {
        remoteUrl: process.env.SWEEPDECK_REMOTE_URL,
        token: process.env.SWEEPDECK_INGEST_TOKEN || process.env.SWEEPDECK_API_TOKEN,
        sinceMs: pushAll ? 0 : null,
      });
    }
    console.log(JSON.stringify(output, null, 2));
  } finally {
    store.close();
  }
}
