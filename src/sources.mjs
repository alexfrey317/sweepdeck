// Rate-limit-safe delta ingestion from pre-checked robots.txt allowlist:
// 1. Local read-only bridge to ~/deck/sweepstakes-detector SQLite DBs (zero network cost)
// 2. Tier 1 RSS feeds (FreebieShark, SweetiesSweeps, SweepstakesBible, SweepstakesLovers, ContestBee, TheFreebieGuy)
// 3. Tier 1 Sitemap diffs (SweepsToday, WowSweepstakes, SweepsAdvantage, SweepstakesRadar)
// 4. Tier 2 Passive CT logs (Merkle/ePrize, DJA)

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync } from 'node:zlib';
import { classifySweep, normalizeUrl, shouldSkipSlug } from './classify.mjs';

const USER_AGENT = 'Mozilla/5.0 (compatible; SweepDeck/0.1; +local-personal-aggregator)';
const DEFAULT_DELAY_MS = 2000;
const HOST_DELAY_MS = {
  'www.freebieshark.com': 30_000,
  'freebieshark.com': 30_000,
  'thefreebieguy.com': 10_000,
  'www.thefreebieguy.com': 10_000,
  'crt.sh': 5000,
};

const SKIP_LINK_RE = /(?:facebook\.com\/sharer|twitter\.com\/intent|pinterest\.com\/pin|reddit\.com\/submit|mailto:|javascript:|wordpress\.org|gravatar\.com|feedburner\.com|googletagmanager|doubleclick|amazon\.com\/dp|amzn\.to|apps?\.apple\.com|itunes\.apple\.com|play\.google\.com|wp-content\/uploads|fonts\.googleapis|\.(?:jpe?g|png|gif|webp|svg)(?:\?|$))/i;

const sleep = ms => new Promise(r => setTimeout(r, ms));

export class RateLimitedError extends Error {
  constructor(host, status, retryUntil) {
    super(`HTTP ${status} from ${host}`);
    this.host = host;
    this.status = status;
    this.retryUntil = retryUntil;
  }
}

export function decodeEntities(s) {
  return String(s || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#039;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ');
}

export function stripHtml(html) {
  return decodeEntities(
    String(html || '')
      .replace(/<(script|style|noscript|nav|header|footer|aside)\b[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<br\s*\/?>|<\/(p|div|li|h\d|tr)>/gi, '\n')
      .replace(/<[^>]+>/g, ' '),
  ).replace(/[ \t]+/g, ' ').replace(/\n{2,}/g, '\n').trim();
}

export function parseRssItems(xml) {
  const items = [];
  for (const chunk of String(xml || '').split(/<item\b[^>]*>/i).slice(1)) {
    const body = chunk.split(/<\/item>/i)[0] || '';
    const tag = name => body.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)<\\/${name}>`, 'i'))?.[1] || '';
    const link = decodeEntities(tag('link')).trim();
    const title = stripHtml(tag('title'));
    const description = tag('description');
    const encoded = tag('content:encoded');
    const categories = [...body.matchAll(/<category[^>]*>([\s\S]*?)<\/category>/gi)].map(m => stripHtml(m[1]));
    const pubDate = decodeEntities(tag('pubDate')).trim();
    if (link || title) items.push({ link, title, html: `${encoded}\n${description}`, categories, pubDate });
  }
  return items;
}

export function parseWpJsonItems(json) {
  let rows;
  try { rows = JSON.parse(String(json || '[]')); } catch { return []; }
  if (!Array.isArray(rows)) return [];
  return rows.map(p => ({
    link: String(p?.link || '').trim(),
    title: stripHtml(p?.title?.rendered || ''),
    html: String(p?.content?.rendered || ''),
    categories: [],
    pubDate: String(p?.date || ''),
  })).filter(it => it.link || it.title);
}

export function parseSitemapLocs(xml) {
  const locs = [];
  for (const m of String(xml || '').matchAll(/<url>([\s\S]*?)<\/url>/gi)) {
    const loc = decodeEntities(m[1].match(/<loc>\s*([^<\s]+)\s*<\/loc>/i)?.[1] || '');
    const lastmod = m[1].match(/<lastmod>\s*([^<\s]+)\s*<\/lastmod>/i)?.[1] || '';
    if (loc) locs.push({ loc, lastmod });
  }
  if (!locs.length) {
    for (const m of String(xml || '').matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)) {
      locs.push({ loc: decodeEntities(m[1]), lastmod: '' });
    }
  }
  return locs;
}

export function extractExternalLinks(html, ownHost) {
  const baseHost = ownHost.replace(/^www\./i, '').toLowerCase();
  const buttonCandidates = [];
  const entryCandidates = [];
  const rulesCandidates = [];

  for (const m of String(html || '').matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const attrs = m[1];
    const label = stripHtml(m[2]).toLowerCase();
    const hrefRaw = attrs.match(/\bhref\s*=\s*["']([^"']+)["']/i)?.[1];
    if (!hrefRaw) continue;
    const href = normalizeUrl(decodeEntities(hrefRaw));
    if (!href || SKIP_LINK_RE.test(href)) continue;
    let host;
    try { host = new URL(href).hostname.toLowerCase(); } catch { continue; }
    if (host === baseHost || host.endsWith(`.${baseHost}`)) continue;

    const isRules = /\brules\b|official rules|\.pdf$/i.test(label) || /rules/i.test(new URL(href).pathname);
    const isEntryBtn = /sweep_entry_btn|enter\s*(here|now|sweepstakes|giveaway)?|click\s*here\s*to\s*enter|go\s*to\s*sweepstakes/i.test(`${attrs} ${label}`);
    if (isRules) {
      rulesCandidates.push(href);
    } else if (isEntryBtn) {
      buttonCandidates.push(href);
    } else {
      entryCandidates.push(href);
    }
  }
  return {
    entryUrl: buttonCandidates[0] || entryCandidates[0] || null,
    rulesUrl: rulesCandidates[0] || null,
  };
}

function parseRetryAfter(header, nowMs) {
  if (!header) return 0;
  const secs = Number(header);
  if (Number.isFinite(secs) && secs > 0) return nowMs + secs * 1000;
  const ts = Date.parse(header);
  return Number.isFinite(ts) && ts > nowMs ? ts : 0;
}

// Persistent per-host rate limiter: enforces Crawl-delay across sync runs, shares 429/403
// backoff across sources targeting the same host (e.g. crt.sh), and honors Retry-After.
export function createPoliteFetcher({ store = null, fetchImpl = fetch, delayScale = 1, clock = () => Date.now() } = {}) {
  const mem = new Map();
  const getHost = host => (store ? store.getHostState(host) : (mem.get(host) || { host, last_hit_at: 0, backoff_until: 0, consecutive_errors: 0 }));
  const setHost = st => (store ? store.saveHostState(st) : mem.set(st.host, st));

  return async function politeGet(url, { etag = null, lastModified = null, timeoutMs = 20_000 } = {}) {
    const host = new URL(url).hostname.toLowerCase();
    const state = getHost(host);
    const now = clock();
    if (state.backoff_until > now) throw new RateLimitedError(host, 429, state.backoff_until);

    const minDelay = Math.round((HOST_DELAY_MS[host] ?? DEFAULT_DELAY_MS) * delayScale);
    const wait = (state.last_hit_at || 0) + minDelay - now;
    if (wait > 0) await sleep(wait);

    const headers = { 'user-agent': USER_AGENT, accept: 'text/html,application/xml,application/rss+xml,application/json;q=0.9,*/*;q=0.8' };
    if (etag) headers['if-none-match'] = etag;
    if (lastModified) headers['if-modified-since'] = lastModified;

    const hitAt = clock();
    const res = await fetchImpl(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
    const doneAt = clock();

    if (res.status === 429 || res.status === 403) {
      const streak = (state.consecutive_errors || 0) + 1;
      const expUntil = doneAt + Math.min(24, 2 ** (streak - 1)) * 3600e3;
      const retryUntil = Math.max(expUntil, parseRetryAfter(res.headers?.get?.('retry-after'), doneAt));
      setHost({ host, last_hit_at: hitAt, backoff_until: retryUntil, consecutive_errors: streak });
      throw new RateLimitedError(host, res.status, retryUntil);
    }

    setHost({ host, last_hit_at: hitAt, backoff_until: 0, consecutive_errors: 0 });
    if (res.status === 304) return { status: 304, notModified: true, body: '', etag, lastModified };
    const raw = Buffer.from(await res.arrayBuffer());
    const body = raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b
      ? gunzipSync(raw).toString('utf8')
      : raw.toString('utf8');
    return {
      status: res.status,
      notModified: false,
      body,
      etag: res.headers?.get?.('etag') || etag,
      lastModified: res.headers?.get?.('last-modified') || lastModified,
    };
  };
}

const WP_FIELDS = 'per_page=100&_fields=link,title,content,date';

export const RSS_SOURCES = [
  { id: 'freebieshark', format: 'wp-json', feedUrl: `https://www.freebieshark.com/wp-json/wp/v2/posts?${WP_FIELDS}`, host: 'www.freebieshark.com', maxDetailFetches: 2, cooldownMs: 30 * 60e3 },
  { id: 'sweetiessweeps', format: 'wp-json', feedUrl: `https://sweetiessweeps.com/wp-json/wp/v2/posts?${WP_FIELDS}`, host: 'sweetiessweeps.com', maxDetailFetches: 6, cooldownMs: 30 * 60e3 },
  { id: 'thefreebieguy', format: 'wp-json', feedUrl: `https://thefreebieguy.com/wp-json/wp/v2/posts?${WP_FIELDS}`, host: 'thefreebieguy.com', maxDetailFetches: 2, cooldownMs: 30 * 60e3 },
  { id: 'contestbee', format: 'wp-json', feedUrl: `https://www.contestbee.com/wp-json/wp/v2/posts?${WP_FIELDS}`, host: 'www.contestbee.com', maxDetailFetches: 4, cooldownMs: 30 * 60e3 },
  { id: 'online_sweepstakes', format: 'wp-json', feedUrl: `https://www.online-sweepstakes.com/wp-json/wp/v2/posts?${WP_FIELDS}`, host: 'www.online-sweepstakes.com', maxDetailFetches: 4, cooldownMs: 30 * 60e3 },
  { id: 'sweepstakesbible', feedUrl: 'https://www.sweepstakesbible.com/feed', host: 'www.sweepstakesbible.com', maxDetailFetches: 12, cooldownMs: 30 * 60e3 },
  { id: 'sweepstakeslovers', feedUrl: 'https://www.sweepstakeslovers.com/feed/', host: 'www.sweepstakeslovers.com', maxDetailFetches: 8, cooldownMs: 30 * 60e3 },
  { id: 'hip2save', feedUrl: 'https://hip2save.com/category/sweepstakes/feed/', host: 'hip2save.com', maxDetailFetches: 10, cooldownMs: 60 * 60e3 },
  { id: 'sweeps4bloggers', feedUrl: 'https://www.sweeps4bloggers.com/feed/', host: 'www.sweeps4bloggers.com', maxDetailFetches: 8, cooldownMs: 60 * 60e3 },
  { id: 'infinitesweeps', feedUrl: 'https://www.infinitesweeps.com/rss/', host: 'www.infinitesweeps.com', maxDetailFetches: 10, cooldownMs: 60 * 60e3 },
  { id: 'giveawaybase', feedUrl: 'https://www.giveawaybase.com/feed/', host: 'www.giveawaybase.com', maxDetailFetches: 8, cooldownMs: 60 * 60e3 },
];

export const SITEMAP_SOURCES = [
  { id: 'sweepstoday', sitemapUrl: 'https://sweepstoday.com/sitemap.xml', host: 'sweepstoday.com', pathRe: /^\/sweepstakes\/[a-z0-9-]+$/i, maxDetailFetches: 15, cooldownMs: 4 * 3600e3 },
  { id: 'sweepsadvantage', sitemapUrl: 'https://www.sweepsadvantage.com/sitemap-new.php', host: 'www.sweepsadvantage.com', pathRe: /^\/[a-z0-9-]+sweepstakes$/i, maxDetailFetches: 15, cooldownMs: 4 * 3600e3 },
  { id: 'wowsweepstakes', sitemapUrl: 'https://www.wowsweepstakes.com/sitemaps/sitemap-index.xml', host: 'www.wowsweepstakes.com', pathRe: /^\/directory\/\d+-/i, maxDetailFetches: 15, cooldownMs: 4 * 3600e3 },
  { id: 'sweepstakesradar', sitemapUrl: 'https://www.sweepstakesradar.com/sitemap.xml', host: 'www.sweepstakesradar.com', pathRe: /^\/listing\/[a-z0-9-]+/i, maxDetailFetches: 15, cooldownMs: 4 * 3600e3 },
];

function ingestCandidate(store, candidate, nowMs) {
  const url = normalizeUrl(candidate.url);
  if (!url) return false;
  const verdict = classifySweep({
    url, title: candidate.title, text: candidate.text,
    endsAt: candidate.endsAt ?? null, arvUsd: candidate.arvUsd ?? null, nowMs,
  });
  if (!verdict.keep) return false;
  return store.upsertSweep({
    url,
    rulesUrl: candidate.rulesUrl ? normalizeUrl(candidate.rulesUrl) : null,
    source: candidate.source,
    title: (candidate.title || url).slice(0, 180),
    sponsor: candidate.sponsor || '',
    prizeSummary: (candidate.prizeSummary || candidate.title || '').slice(0, 320),
    arvUsd: verdict.arvUsd,
    categories: verdict.categories,
    difficulty: verdict.difficulty,
    platform: verdict.platform,
    frequency: verdict.frequency,
    endsAt: verdict.endsAt,
    instructions: candidate.instructions || '',
  }, nowMs).inserted;
}

// Unified source runner: owns cooldown gating, backoff persistence, and error handling.
async function runSource(store, id, nowMs, { cooldownMs = 0 } = {}, fn) {
  const prev = store.getSourceState(id);
  if (prev.backoff_until > nowMs) return { skipped: 'backoff', backoffUntil: prev.backoff_until };
  if (cooldownMs > 0 && prev.last_ok_at && nowMs - prev.last_ok_at < cooldownMs) return { skipped: 'cooldown' };

  try {
    const out = await fn(prev);
    store.saveSourceState({
      source: id,
      etag: out.commitValidators === false ? prev.etag : (out.etag ?? prev.etag),
      last_modified: out.commitValidators === false ? prev.last_modified : (out.lastModified ?? prev.last_modified),
      last_run_at: nowMs,
      last_ok_at: nowMs,
      backoff_until: 0,
      consecutive_errors: 0,
      last_error: '',
      items_added: out.added || 0,
    });
    return { ok: true, added: out.added || 0, ...(out.notModified ? { notModified: true } : {}) };
  } catch (err) {
    const streak = prev.consecutive_errors + 1;
    const until = err instanceof RateLimitedError
      ? err.retryUntil
      : nowMs + Math.round(Math.min(24, 0.25 * (2 ** (streak - 1))) * 3600e3);
    store.saveSourceState({
      ...prev, last_run_at: nowMs, backoff_until: until,
      consecutive_errors: streak, last_error: err.message,
    });
    return { ok: false, error: err.message };
  }
}

export function syncLocalDetectors(store, {
  detectorDir = process.env.SWEEPSTAKES_DETECTOR_DIR || join(homedir(), 'deck', 'sweepstakes-detector'),
  rulesDbPath,
  igDbPath,
  nowMs = Date.now(),
} = {}) {
  const rPath = rulesDbPath || join(detectorDir, 'rules', 'rules.sqlite');
  const iPath = igDbPath || join(detectorDir, 'instagram', 'ig-detector.sqlite');
  const results = {};

  const loadDb = (id, path, query, mapRow) => {
    if (!existsSync(path)) return;
    let added = 0;
    const rdb = new DatabaseSync(path, { readOnly: true });
    try {
      for (const row of rdb.prepare(query).all()) {
        const candidate = mapRow(row);
        if (candidate && ingestCandidate(store, candidate, nowMs)) added += 1;
      }
      store.saveSourceState({ source: id, last_run_at: nowMs, last_ok_at: nowMs, backoff_until: 0, consecutive_errors: 0, last_error: '', items_added: added });
      results[id] = { ok: true, added };
    } finally {
      rdb.close();
    }
  };

  loadDb(
    'local_rules',
    rPath,
    "SELECT rules_url, entry_url, name, fields FROM sweeps WHERE decision IN ('alert','send','review') AND archived IS NULL",
    row => {
      let f = {};
      try { f = JSON.parse(row.fields || '{}'); } catch {}
      const url = row.entry_url || row.rules_url;
      return url ? {
        url, rulesUrl: row.rules_url, source: 'local_rules',
        title: row.name || f.title || url, sponsor: f.sponsor || '',
        prizeSummary: f.prizeText || row.name || '', text: `${f.prizeText || ''} ${f.limit || ''}`,
        endsAt: f.end?.ms ?? null, arvUsd: f.topValue ?? null,
      } : null;
    },
  );

  loadDb(
    'local_instagram',
    iPath,
    "SELECT p.code, p.og FROM posts p JOIN deliveries d ON p.code = d.code WHERE d.archived IS NULL AND p.decision IN ('send','review') ORDER BY p.first_seen DESC LIMIT 250",
    row => {
      const og = String(row.og || '');
      const start = og.indexOf(': "');
      const caption = (start >= 0 ? og.slice(start + 3).replace(/"\.?\s*$/, '') : og).normalize('NFKC');
      const author = og.match(/(?:comments? - |^)([\w.]+) on [A-Z][a-z]+ \d/)?.[1] || 'instagram';
      const firstLine = caption.split('\n').find(l => l.trim().length > 6)?.trim() || `@${author} Giveaway`;
      return {
        url: `https://www.instagram.com/p/${row.code}/`, source: 'local_instagram',
        title: `@${author}: ${firstLine.slice(0, 120)}`, sponsor: `@${author}`,
        prizeSummary: caption.slice(0, 320), text: caption, instructions: caption.slice(0, 600),
      };
    },
  );

  return results;
}

export function syncRssSource(store, src, fetcher, nowMs = Date.now()) {
  return runSource(store, src.id, nowMs, { cooldownMs: src.cooldownMs || 0 }, async prev => {
    const res = await fetcher(src.feedUrl, { etag: prev.etag, lastModified: prev.last_modified });
    if (res.notModified) return { added: 0, notModified: true };
    if (res.status >= 400) throw new Error(`HTTP ${res.status}`);

    let added = 0;
    let detailFetches = 0;
    let hitBudget = false;

    const parsedItems = src.format === 'wp-json' ? parseWpJsonItems(res.body) : parseRssItems(res.body);
    for (const item of parsedItems) {
      const listingKey = normalizeUrl(item.link) || `${src.id}:${item.title}`;
      if (store.hasSeenListing(listingKey)) continue;
      if (item.link && shouldSkipSlug(item.link)) {
        store.markSeenListing(listingKey, src.id, nowMs);
        continue;
      }

      let { entryUrl, rulesUrl } = extractExternalLinks(item.html, src.host);
      let fullText = `${item.categories.join(' ')}\n${stripHtml(item.html)}`;

      if (!entryUrl && item.link) {
        if (detailFetches >= src.maxDetailFetches) {
          // Leave remaining items unseen and defer ETag commit so the next run picks them up.
          hitBudget = true;
          continue;
        }
        detailFetches += 1;
        const page = await fetcher(item.link);
        if (page.status >= 500) { hitBudget = true; continue; }
        if (page.status >= 200 && page.status < 300) {
          const ext = extractExternalLinks(page.body, src.host);
          entryUrl = ext.entryUrl || entryUrl;
          rulesUrl = ext.rulesUrl || rulesUrl;
          fullText += `\n${stripHtml(page.body).slice(0, 4000)}`;
        }
      }

      store.markSeenListing(listingKey, src.id, nowMs);
      if (!entryUrl) continue;

      if (ingestCandidate(store, {
        url: entryUrl, rulesUrl, source: src.id, title: item.title,
        prizeSummary: stripHtml(item.html).slice(0, 280), text: fullText,
      }, nowMs)) added += 1;
    }

    return { added, etag: res.etag, lastModified: res.lastModified, commitValidators: !hitBudget };
  });
}

export function syncSitemapSource(store, src, fetcher, nowMs = Date.now()) {
  return runSource(store, src.id, nowMs, { cooldownMs: src.cooldownMs || 0 }, async prev => {
    const res = await fetcher(src.sitemapUrl, { etag: prev.etag, lastModified: prev.last_modified });
    if (res.notModified) return { added: 0, notModified: true };
    if (res.status >= 400) throw new Error(`HTTP ${res.status}`);

    let entries = parseSitemapLocs(res.body);
    const childXml = entries.find(e => /\.xml(?:\.gz)?(\?|$)/i.test(e.loc) && /sweep|directory|listing|post|sitemap/i.test(e.loc))
      || entries.find(e => /\.xml(?:\.gz)?(\?|$)/i.test(e.loc));
    if (childXml) {
      const sub = await fetcher(childXml.loc);
      if (sub.status >= 400) throw new Error(`Child sitemap HTTP ${sub.status}`);
      entries = parseSitemapLocs(sub.body);
    }

    const fresh = entries
      .filter(e => { try { return src.pathRe.test(new URL(e.loc).pathname); } catch { return false; } })
      .sort((a, b) => String(b.lastmod).localeCompare(String(a.lastmod)));

    let added = 0;
    let fetches = 0;
    let hitBudget = false;

    for (const entry of fresh) {
      const listingKey = normalizeUrl(entry.loc);
      if (!listingKey || store.hasSeenListing(listingKey)) continue;
      if (shouldSkipSlug(listingKey)) {
        store.markSeenListing(listingKey, src.id, nowMs);
        continue;
      }
      if (fetches >= src.maxDetailFetches) {
        hitBudget = true;
        break;
      }
      fetches += 1;

      const page = await fetcher(listingKey);
      if (page.status >= 500) { hitBudget = true; continue; }
      store.markSeenListing(listingKey, src.id, nowMs);
      if (page.status < 200 || page.status >= 300) continue;

      const title = stripHtml(page.body.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1] || page.body.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '');
      const { entryUrl, rulesUrl } = extractExternalLinks(page.body, src.host);
      const bodyText = stripHtml(page.body).slice(0, 5000);
      if (!entryUrl) continue;

      if (ingestCandidate(store, {
        url: entryUrl, rulesUrl, source: src.id, title,
        prizeSummary: bodyText.slice(0, 280), text: bodyText,
      }, nowMs)) added += 1;
    }

    return { added, etag: res.etag, lastModified: res.lastModified, commitValidators: !hitBudget };
  });
}

export function syncCrtAgency(store, { id, query, suffix, maxFetch = 4 }, fetcher, nowMs = Date.now()) {
  return runSource(store, id, nowMs, { cooldownMs: 12 * 3600e3 }, async () => {
    const res = await fetcher(`https://crt.sh/?q=${encodeURIComponent(query)}&output=json&exclude=expired`, { timeoutMs: 25_000 });
    if (res.status >= 400) throw new Error(`HTTP ${res.status}`);

    const hosts = new Set();
    for (const r of JSON.parse(res.body || '[]')) {
      for (let h of String(r.name_value || '').split('\n')) {
        h = h.toLowerCase().replace(/^\*\.|^www\./, '').trim();
        if (h.endsWith(suffix) && !/^(www|cdn|api|staging|dev|test|qa|rules|panel)\./.test(h)) hosts.add(h);
      }
    }

    let added = 0;
    let fetches = 0;
    for (const host of hosts) {
      const url = `https://${host}/`;
      if (store.hasSeenListing(url)) continue;
      if (fetches >= maxFetch) break;
      fetches += 1;

      let page;
      try { page = await fetcher(url); } catch (err) {
        if (err instanceof RateLimitedError) throw err;
        continue;
      }
      if (page.status >= 500) continue;
      store.markSeenListing(url, id, nowMs);
      if (page.status < 200 || page.status >= 300) continue;

      const title = stripHtml(page.body.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || host);
      const bodyText = stripHtml(page.body).slice(0, 4000);
      if (ingestCandidate(store, { url, source: id, title, prizeSummary: bodyText.slice(0, 260), text: bodyText }, nowMs)) added += 1;
    }

    return { added };
  });
}

export async function runSync(store, {
  groups = ['local', 'rss', 'sitemaps', 'agencies'],
  fetcher = createPoliteFetcher({ store }),
  nowMs = Date.now(),
} = {}) {
  const report = {};
  if (groups.includes('local')) Object.assign(report, syncLocalDetectors(store, { nowMs }));
  if (groups.includes('rss')) {
    for (const src of RSS_SOURCES) report[src.id] = await syncRssSource(store, src, fetcher, nowMs);
  }
  if (groups.includes('sitemaps')) {
    for (const src of SITEMAP_SOURCES) report[src.id] = await syncSitemapSource(store, src, fetcher, nowMs);
  }
  if (groups.includes('agencies')) {
    report.crt_merkle = await syncCrtAgency(store, { id: 'crt_merkle', query: '%.promo.eprize.com', suffix: '.promo.eprize.com', maxFetch: 4 }, fetcher, nowMs);
    report.crt_dja = await syncCrtAgency(store, { id: 'crt_dja', query: '%.dja.com', suffix: '.dja.com', maxFetch: 4 }, fetcher, nowMs);
  }
  return report;
}
