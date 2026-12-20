// Pure schema constants and SQL query builders shared by local SQLite (src/db.mjs)
// and Cloudflare D1 (worker/d1-store.mjs). Zero Node-specific imports.

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const DEFAULT_PROFILE = {
  firstName: '',
  lastName: '',
  email: '',
  phone: '',
  address1: '',
  address2: '',
  city: '',
  state: 'WI',
  zip: '',
  dobMonth: '',
  dobDay: '',
  dobYear: '',
  igHandle: '',
  igFriends: '',
  commentTemplate: 'Would love to win this! Entering for a chance!',
};

// Single source of truth for mode filters shared by listQueue() and stats().
// Recurring sweeps (daily/weekly) live exclusively in Daily; Instagram lives in Instagram.
export const MODE_PREDICATES = {
  easy: "status = 'queued' AND platform != 'instagram' AND difficulty = 'easy' AND frequency NOT IN ('daily', 'weekly')",
  hard: "status = 'queued' AND platform != 'instagram' AND difficulty = 'hard' AND frequency NOT IN ('daily', 'weekly')",
  difficult: "status = 'queued' AND platform != 'instagram' AND difficulty = 'difficult' AND frequency NOT IN ('daily', 'weekly')",
  daily: "status = 'queued' AND platform != 'instagram' AND frequency IN ('daily', 'weekly')",
  instagram: "status = 'queued' AND platform = 'instagram'",
  saved: "status = 'saved'",
  entered: "status = 'entered'",
};

export const MODE_KEYS = ['easy', 'hard', 'difficult', 'daily', 'instagram', 'saved'];

// Single-statement upsert returning the row plus an exact insert/update flag.
// Strictly advances updated_at on conflict so (created_at = updated_at) is 1 iff inserted.
export const UPSERT_SWEEP_SQL = `
  INSERT INTO sweeps (url, rules_url, source, title, sponsor, prize_summary, arv_usd, categories, difficulty, platform, frequency, ends_at, instructions, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(url) DO UPDATE SET
    rules_url = COALESCE(excluded.rules_url, sweeps.rules_url),
    arv_usd = COALESCE(excluded.arv_usd, sweeps.arv_usd),
    ends_at = COALESCE(excluded.ends_at, sweeps.ends_at),
    prize_summary = CASE WHEN length(excluded.prize_summary) > length(sweeps.prize_summary) THEN excluded.prize_summary ELSE sweeps.prize_summary END,
    updated_at = CASE WHEN excluded.updated_at <= sweeps.updated_at THEN sweeps.updated_at + 1 ELSE excluded.updated_at END
  RETURNING *, (created_at = updated_at) AS was_inserted
`;

export const UPSERT_SWEEP_BATCH_SQL = `
  INSERT INTO sweeps (url, rules_url, source, title, sponsor, prize_summary, arv_usd, categories, difficulty, platform, frequency, ends_at, instructions, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(url) DO UPDATE SET
    rules_url = COALESCE(excluded.rules_url, sweeps.rules_url),
    arv_usd = COALESCE(excluded.arv_usd, sweeps.arv_usd),
    ends_at = COALESCE(excluded.ends_at, sweeps.ends_at),
    prize_summary = CASE WHEN length(excluded.prize_summary) > length(sweeps.prize_summary) THEN excluded.prize_summary ELSE sweeps.prize_summary END,
    updated_at = CASE WHEN excluded.updated_at <= sweeps.updated_at THEN sweeps.updated_at + 1 ELSE excluded.updated_at END
  RETURNING (created_at = updated_at) AS was_inserted
`;

export const UPSERT_REMOTE_SOURCE_SQL = `
  INSERT INTO source_state (source, last_run_at, last_ok_at, backoff_until, last_error, items_added)
  VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT(source) DO UPDATE SET
    last_run_at = excluded.last_run_at,
    last_ok_at = excluded.last_ok_at,
    backoff_until = excluded.backoff_until,
    last_error = excluded.last_error,
    items_added = excluded.items_added
`;

export const PROMOTE_RECURRING_SQL = `
  UPDATE sweeps
  SET status = 'queued', next_entry_at = NULL, updated_at = ?
  WHERE status = 'entered'
    AND next_entry_at IS NOT NULL
    AND next_entry_at <= ?
    AND (ends_at IS NULL OR ends_at > ?)
`;

export function nextDailyBoundaryUtc(nowMs) {
  // Next 06:00 UTC (~midnight Central): today's boundary if still ahead, else tomorrow's.
  const d = new Date(nowMs);
  const boundary = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 6, 0, 0, 0);
  return nowMs < boundary ? boundary : boundary + 864e5;
}

export function hydrateSweep(row) {
  if (!row) return null;
  let categories = [];
  try { categories = JSON.parse(row.categories || '[]'); } catch {}
  const { was_inserted: _ignored, ...rest } = row;
  return { ...rest, categories };
}

export function sweepUpsertParams(item, nowMs = Date.now()) {
  return [
    item.url,
    item.rulesUrl || null,
    item.source,
    item.title,
    item.sponsor || '',
    item.prizeSummary || '',
    item.arvUsd ?? null,
    JSON.stringify(item.categories || []),
    item.difficulty || 'easy',
    item.platform || 'generic',
    item.frequency || 'once',
    item.endsAt ?? null,
    item.instructions || '',
    nowMs,
    nowMs,
  ];
}

export function buildQueueQuery({ mode = 'easy', category = '', limit = 50, nowMs = Date.now() } = {}) {
  const clauses = ['(ends_at IS NULL OR ends_at > ?)', MODE_PREDICATES[mode] || "status = 'queued'"];
  const params = [nowMs - 6 * 3600e3];

  if (category && category !== 'all') {
    clauses.push('categories LIKE ?');
    params.push(`%"${category}"%`);
  }

  const order = mode === 'entered'
    ? 'last_action_at DESC'
    : 'CASE WHEN ends_at IS NULL THEN 1 ELSE 0 END, ends_at ASC, COALESCE(arv_usd, 0) DESC, created_at DESC';
  params.push(Math.min(Math.max(Number(limit) || 50, 1), 200));

  return {
    sql: `SELECT * FROM sweeps WHERE ${clauses.join(' AND ')} ORDER BY ${order} LIMIT ?`,
    params,
  };
}

export function buildStatsQuery(nowMs = Date.now()) {
  const cutoff = nowMs - 6 * 3600e3;
  const startOfDay = new Date(nowMs);
  startOfDay.setUTCHours(6, 0, 0, 0);
  if (nowMs < startOfDay.getTime()) startOfDay.setTime(startOfDay.getTime() - 864e5);

  const modeSql = MODE_KEYS
    .map(k => `SUM(CASE WHEN (${MODE_PREDICATES[k]}) AND (ends_at IS NULL OR ends_at > ?) THEN 1 ELSE 0 END) AS ${k}`)
    .join(', ');

  return {
    sql: `
      SELECT ${modeSql},
        SUM(CASE WHEN status = 'entered' AND last_action_at >= ? THEN 1 ELSE 0 END) AS enteredToday,
        SUM(entered_count) AS totalEntries
      FROM sweeps
    `,
    params: [...MODE_KEYS.map(() => cutoff), startOfDay.getTime()],
  };
}

export const SKIP_REASONS = new Set(['not_interested', 'wrong_group', 'broken']);
export const RECLASSIFY_TARGETS = new Set(['easy', 'hard', 'difficult', 'daily']);

export function computeActionTransition(row, action, nowMs = Date.now(), opts = {}) {
  if (action === 'undo') {
    const prev = row.prev_state ? JSON.parse(row.prev_state) : null;
    return {
      sql: `
        UPDATE sweeps
        SET status = ?, entered_count = ?, last_action_at = ?, next_entry_at = ?,
            skip_reason = ?, difficulty = ?, frequency = ?, prev_state = NULL, updated_at = ?
        WHERE id = ?
      `,
      params: [
        prev?.status ?? 'queued',
        prev?.entered_count ?? row.entered_count,
        prev?.last_action_at ?? null,
        prev?.next_entry_at ?? null,
        prev?.skip_reason ?? null,
        prev?.difficulty ?? row.difficulty,
        prev?.frequency ?? row.frequency,
        nowMs,
        row.id,
      ],
    };
  }

  const snapshot = JSON.stringify({
    status: row.status,
    entered_count: row.entered_count,
    last_action_at: row.last_action_at,
    next_entry_at: row.next_entry_at,
    skip_reason: row.skip_reason ?? null,
    difficulty: row.difficulty,
    frequency: row.frequency,
  });

  if (action === 'enter') {
    const dailyNext = nextDailyBoundaryUtc(nowMs);
    const weeklyNext = nowMs + 7 * 864e5;
    // Atomic 15s idempotency guard enforced in SQL so concurrent requests cannot double-count.
    return {
      sql: `
        UPDATE sweeps
        SET status = 'entered',
            entered_count = entered_count + 1,
            last_action_at = ?,
            next_entry_at = CASE
              WHEN frequency = 'daily' THEN ?
              WHEN frequency = 'weekly' THEN ?
              ELSE NULL
            END,
            skip_reason = NULL,
            prev_state = ?,
            updated_at = ?
        WHERE id = ?
          AND NOT (status = 'entered' AND last_action_at IS NOT NULL AND (? - last_action_at) < 15000)
      `,
      params: [nowMs, dailyNext, weeklyNext, snapshot, nowMs, row.id, nowMs],
    };
  }

  if (action === 'skip') {
    const reason = opts.reason == null ? 'not_interested' : String(opts.reason);
    if (!SKIP_REASONS.has(reason)) throw new HttpError(400, `Unsupported skip reason: ${reason}`);
    return {
      sql: "UPDATE sweeps SET status = 'skipped', skip_reason = ?, last_action_at = ?, prev_state = ?, updated_at = ? WHERE id = ?",
      params: [reason, nowMs, snapshot, nowMs, row.id],
    };
  }

  if (action === 'reclassify') {
    const target = String(opts.target || '');
    if (!RECLASSIFY_TARGETS.has(target)) throw new HttpError(400, `Unsupported target group: ${target}`);
    const nextDifficulty = target === 'daily' ? row.difficulty : target;
    const nextFrequency = target === 'daily'
      ? 'daily'
      : (row.frequency === 'daily' || row.frequency === 'weekly' ? 'once' : row.frequency);
    return {
      sql: `
        UPDATE sweeps
        SET status = 'queued', difficulty = ?, frequency = ?, skip_reason = 'wrong_group',
            last_action_at = ?, prev_state = ?, updated_at = ?
        WHERE id = ?
      `,
      params: [nextDifficulty, nextFrequency, nowMs, snapshot, nowMs, row.id],
    };
  }

  if (action === 'save') {
    return {
      sql: "UPDATE sweeps SET status = 'saved', skip_reason = NULL, last_action_at = ?, prev_state = ?, updated_at = ? WHERE id = ?",
      params: [nowMs, snapshot, nowMs, row.id],
    };
  }

  if (action === 'requeue') {
    return {
      sql: "UPDATE sweeps SET status = 'queued', next_entry_at = NULL, skip_reason = NULL, prev_state = ?, updated_at = ? WHERE id = ?",
      params: [snapshot, nowMs, row.id],
    };
  }

  throw new HttpError(400, `Unsupported action: ${action}`);
}

export function cleanRecipeHost(host) {
  const cleanHost = String(host || '').toLowerCase().replace(/^www\./, '').trim();
  if (!cleanHost) throw new HttpError(400, 'Host is required');
  return cleanHost;
}

export function constantTimeEqual(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (!sa || sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  return diff === 0;
}

export function extractBearerToken(authHeader) {
  const raw = String(authHeader || '').trim();
  const m = raw.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : '';
}

function toFiniteNumber(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

export function prepareSweepPayload(body, { normalizeUrl, classifySweep, defaultSource = 'manual' }) {
  const cleanUrl = normalizeUrl(body.url || '');
  if (!cleanUrl) return null;
  const title = String(body.title || cleanUrl).trim().slice(0, 180);
  const text = String(body.text || body.prizeSummary || body.prize_summary || '').trim();
  const parsedArv = toFiniteNumber(body.arvUsd ?? body.arv_usd);
  const parsedEnds = toFiniteNumber(body.endsAt ?? body.ends_at);
  const verdict = classifySweep({ url: cleanUrl, title, text, arvUsd: parsedArv });
  return {
    url: cleanUrl,
    rulesUrl: (body.rulesUrl || body.rules_url) ? normalizeUrl(body.rulesUrl || body.rules_url) : null,
    source: String(body.source || defaultSource).trim().slice(0, 80) || defaultSource,
    title,
    sponsor: String(body.sponsor || '').trim().slice(0, 120),
    prizeSummary: String(body.prizeSummary || body.prize_summary || title).trim().slice(0, 320),
    arvUsd: verdict.arvUsd,
    categories: Array.isArray(body.categories) && body.categories.length ? body.categories : verdict.categories,
    difficulty: ['easy', 'hard', 'difficult'].includes(body.difficulty) ? body.difficulty : verdict.difficulty,
    platform: body.platform && body.platform !== 'generic' ? String(body.platform) : verdict.platform,
    frequency: ['once', 'daily', 'weekly'].includes(body.frequency) ? body.frequency : verdict.frequency,
    endsAt: parsedEnds ?? verdict.endsAt,
    instructions: String(body.instructions || '').trim().slice(0, 500),
  };
}
