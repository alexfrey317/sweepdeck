// SQLite store for SweepDeck: sweepstakes queue, daily re-queuing, atomic undo,
// entrant profile, deterministic autofill recipes, and persistent per-host/source state.
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_PROFILE,
  PROMOTE_RECURRING_SQL,
  UPSERT_REMOTE_SOURCE_SQL,
  UPSERT_SWEEP_SQL,
  buildQueueQuery,
  buildStatsQuery,
  cleanRecipeHost,
  computeActionTransition,
  hydrateSweep,
  nextDailyBoundaryUtc,
  sweepUpsertParams,
} from './schema.mjs';

export { nextDailyBoundaryUtc };

export function openDb(dbPath) {
  if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS sweeps (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      url TEXT NOT NULL UNIQUE,
      rules_url TEXT,
      source TEXT NOT NULL,
      title TEXT NOT NULL,
      sponsor TEXT DEFAULT '',
      prize_summary TEXT DEFAULT '',
      arv_usd INTEGER,
      categories TEXT NOT NULL DEFAULT '[]',
      difficulty TEXT NOT NULL DEFAULT 'easy',
      platform TEXT NOT NULL DEFAULT 'generic',
      frequency TEXT NOT NULL DEFAULT 'once',
      ends_at INTEGER,
      status TEXT NOT NULL DEFAULT 'queued',
      skip_reason TEXT,
      entered_count INTEGER NOT NULL DEFAULT 0,
      last_action_at INTEGER,
      next_entry_at INTEGER,
      prev_state TEXT,
      instructions TEXT DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_sweeps_queue ON sweeps(status, difficulty, ends_at);
    CREATE INDEX IF NOT EXISTS idx_sweeps_next ON sweeps(status, next_entry_at);

    CREATE TABLE IF NOT EXISTS seen_listings (
      listing_url TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      seen_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS source_state (
      source TEXT PRIMARY KEY,
      etag TEXT,
      last_modified TEXT,
      last_run_at INTEGER DEFAULT 0,
      last_ok_at INTEGER DEFAULT 0,
      backoff_until INTEGER DEFAULT 0,
      consecutive_errors INTEGER DEFAULT 0,
      last_error TEXT DEFAULT '',
      items_added INTEGER DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS host_state (
      host TEXT PRIMARY KEY,
      last_hit_at INTEGER DEFAULT 0,
      backoff_until INTEGER DEFAULT 0,
      consecutive_errors INTEGER DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS recipes (
      host TEXT PRIMARY KEY,
      recipe_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS kv (
      k TEXT PRIMARY KEY,
      v TEXT NOT NULL
    );
  `);

  const cols = db.prepare('PRAGMA table_info(sweeps)').all().map(c => c.name);
  if (!cols.includes('prev_state')) db.exec('ALTER TABLE sweeps ADD COLUMN prev_state TEXT');
  if (!cols.includes('skip_reason')) db.exec('ALTER TABLE sweeps ADD COLUMN skip_reason TEXT');

  const q = {
    upsertSweep: db.prepare(UPSERT_SWEEP_SQL),
    promoteRecurring: db.prepare(PROMOTE_RECURRING_SQL),
    getSweep: db.prepare('SELECT * FROM sweeps WHERE id = ?'),
    getByUrl: db.prepare('SELECT * FROM sweeps WHERE url = ?'),
    seenListing: db.prepare('SELECT 1 FROM seen_listings WHERE listing_url = ?'),
    markSeen: db.prepare('INSERT OR IGNORE INTO seen_listings (listing_url, source, seen_at) VALUES (?, ?, ?)'),
    getSource: db.prepare('SELECT * FROM source_state WHERE source = ?'),
    allSources: db.prepare('SELECT * FROM source_state ORDER BY source'),
    upsertSource: db.prepare(`
      INSERT INTO source_state (source, etag, last_modified, last_run_at, last_ok_at, backoff_until, consecutive_errors, last_error, items_added)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source) DO UPDATE SET
        etag = excluded.etag,
        last_modified = excluded.last_modified,
        last_run_at = excluded.last_run_at,
        last_ok_at = excluded.last_ok_at,
        backoff_until = excluded.backoff_until,
        consecutive_errors = excluded.consecutive_errors,
        last_error = excluded.last_error,
        items_added = excluded.items_added
    `),
    getHost: db.prepare('SELECT * FROM host_state WHERE host = ?'),
    upsertHost: db.prepare(`
      INSERT INTO host_state (host, last_hit_at, backoff_until, consecutive_errors)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(host) DO UPDATE SET
        last_hit_at = excluded.last_hit_at,
        backoff_until = excluded.backoff_until,
        consecutive_errors = excluded.consecutive_errors
    `),
    getKv: db.prepare('SELECT v FROM kv WHERE k = ?'),
    setKv: db.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v'),
    allRecipes: db.prepare('SELECT host, recipe_json, updated_at FROM recipes ORDER BY host'),
    upsertRecipe: db.prepare('INSERT INTO recipes (host, recipe_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(host) DO UPDATE SET recipe_json = excluded.recipe_json, updated_at = excluded.updated_at'),
    deleteRecipe: db.prepare('DELETE FROM recipes WHERE host = ?'),
  };

  function promoteRecurring(nowMs = Date.now()) {
    q.promoteRecurring.run(nowMs, nowMs, nowMs);
  }

  return {
    db,
    close: () => db.close(),

    upsertSweep(item, nowMs = Date.now()) {
      const row = q.upsertSweep.get(...sweepUpsertParams(item, nowMs));
      return { inserted: Boolean(row.was_inserted), sweep: hydrateSweep(row) };
    },

    ingestBatch(items, sourcesMeta = null, nowMs = Date.now()) {
      let inserted = 0;
      let updated = 0;
      const upsertRemoteSrc = db.prepare(UPSERT_REMOTE_SOURCE_SQL);
      db.exec('BEGIN');
      try {
        for (const item of items) {
          const row = q.upsertSweep.get(...sweepUpsertParams(item, nowMs));
          if (row.was_inserted) inserted++;
          else updated++;
        }
        if (Array.isArray(sourcesMeta)) {
          for (const s of sourcesMeta) {
            if (!s?.source) continue;
            upsertRemoteSrc.run(
              String(s.source).slice(0, 80),
              Number(s.last_run_at) || nowMs,
              Number(s.last_ok_at) || 0,
              Number(s.backoff_until) || 0,
              String(s.last_error || '').slice(0, 200),
              Number(s.items_added) || 0,
            );
          }
        }
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      return { inserted, updated, total: inserted + updated };
    },

    getSweep: id => hydrateSweep(q.getSweep.get(Number(id))),

    listQueue({ mode = 'easy', category = '', limit = 50, nowMs = Date.now() } = {}) {
      promoteRecurring(nowMs);
      const { sql, params } = buildQueueQuery({ mode, category, limit, nowMs });
      return db.prepare(sql).all(...params).map(hydrateSweep);
    },

    listUpdatedPage({ sinceMs = 0, afterUpdatedAt = -1, afterId = 0, limit = 100 } = {}) {
      const cap = Math.min(Math.max(Number(limit) || 100, 1), 500);
      if (afterUpdatedAt >= 0) {
        return db.prepare(`
          SELECT * FROM sweeps
          WHERE updated_at >= ? AND (updated_at > ? OR (updated_at = ? AND id > ?))
          ORDER BY updated_at ASC, id ASC
          LIMIT ?
        `).all(Number(sinceMs) || 0, afterUpdatedAt, afterUpdatedAt, afterId, cap).map(hydrateSweep);
      }
      return db.prepare(`
        SELECT * FROM sweeps
        WHERE updated_at >= ?
        ORDER BY updated_at ASC, id ASC
        LIMIT ?
      `).all(Number(sinceMs) || 0, cap).map(hydrateSweep);
    },

    getKv: key => q.getKv.get(key)?.v ?? null,
    setKv: (key, val) => q.setKv.run(key, String(val)),

    applyAction(id, action, nowMs = Date.now(), opts = {}) {
      const row = q.getSweep.get(Number(id));
      if (!row) return null;
      const transition = computeActionTransition(row, action, nowMs, opts);
      db.prepare(transition.sql).run(...transition.params);
      return hydrateSweep(q.getSweep.get(row.id));
    },

    stats(nowMs = Date.now()) {
      promoteRecurring(nowMs);
      const { sql, params } = buildStatsQuery(nowMs);
      const counts = db.prepare(sql).get(...params);

      return {
        easy: counts.easy || 0,
        hard: counts.hard || 0,
        difficult: counts.difficult || 0,
        daily: counts.daily || 0,
        instagram: counts.instagram || 0,
        saved: counts.saved || 0,
        enteredToday: counts.enteredToday || 0,
        totalEntries: counts.totalEntries || 0,
        sources: q.allSources.all(),
      };
    },

    hasSeenListing: url => !!q.seenListing.get(url),
    markSeenListing: (url, source, nowMs = Date.now()) => q.markSeen.run(url, source, nowMs),

    getSourceState: source => q.getSource.get(source) || {
      source, etag: null, last_modified: null, last_run_at: 0, last_ok_at: 0,
      backoff_until: 0, consecutive_errors: 0, last_error: '', items_added: 0,
    },

    saveSourceState(state) {
      q.upsertSource.run(
        state.source, state.etag ?? null, state.last_modified ?? null,
        state.last_run_at ?? 0, state.last_ok_at ?? 0, state.backoff_until ?? 0,
        state.consecutive_errors ?? 0, state.last_error ?? '', state.items_added ?? 0,
      );
    },

    getHostState: host => q.getHost.get(host) || { host, last_hit_at: 0, backoff_until: 0, consecutive_errors: 0 },
    saveHostState: state => q.upsertHost.run(state.host, state.last_hit_at ?? 0, state.backoff_until ?? 0, state.consecutive_errors ?? 0),

    getProfile() {
      const raw = q.getKv.get('profile')?.v;
      return raw ? { ...DEFAULT_PROFILE, ...JSON.parse(raw) } : { ...DEFAULT_PROFILE };
    },

    saveProfile(patch) {
      const next = { ...this.getProfile() };
      for (const k of Object.keys(DEFAULT_PROFILE)) {
        if (k in patch) next[k] = String(patch[k] ?? '').trim();
      }
      q.setKv.run('profile', JSON.stringify(next));
      return next;
    },

    listRecipes() {
      const out = {};
      for (const r of q.allRecipes.all()) out[r.host] = JSON.parse(r.recipe_json);
      return out;
    },

    saveRecipe(host, recipe, nowMs = Date.now()) {
      const cleanHost = cleanRecipeHost(host);
      q.upsertRecipe.run(cleanHost, JSON.stringify(recipe), nowMs);
      return { host: cleanHost, recipe };
    },

    deleteRecipe(host) {
      q.deleteRecipe.run(cleanRecipeHost(host));
    },
  };
}
