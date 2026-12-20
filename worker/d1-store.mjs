// Async Cloudflare D1 adapter reusing shared SQL builders from src/schema.mjs.
// Uses single-statement RETURNING upserts and db.batch() so ingest stays well within
// D1 Free plan's 50-queries-per-invocation limit. Profile PII is never stored in D1.
import {
  PROMOTE_RECURRING_SQL,
  UPSERT_REMOTE_SOURCE_SQL,
  UPSERT_SWEEP_BATCH_SQL,
  UPSERT_SWEEP_SQL,
  buildQueueQuery,
  buildStatsQuery,
  cleanRecipeHost,
  computeActionTransition,
  hydrateSweep,
  sweepUpsertParams,
} from '../src/schema.mjs';

export function createD1Store(db) {
  async function promoteRecurring(nowMs = Date.now()) {
    await db.prepare(PROMOTE_RECURRING_SQL).bind(nowMs, nowMs, nowMs).run();
  }

  return {
    async upsertSweep(item, nowMs = Date.now()) {
      const row = await db.prepare(UPSERT_SWEEP_SQL).bind(...sweepUpsertParams(item, nowMs)).first();
      return { inserted: Boolean(row?.was_inserted), sweep: hydrateSweep(row) };
    },

    async ingestBatch(items, sourcesMeta = null, nowMs = Date.now()) {
      const stmts = [];
      const sweepStmt = db.prepare(UPSERT_SWEEP_BATCH_SQL);
      for (const item of items) {
        stmts.push(sweepStmt.bind(...sweepUpsertParams(item, nowMs)));
      }
      const sweepCount = stmts.length;
      if (Array.isArray(sourcesMeta) && sourcesMeta.length) {
        const srcStmt = db.prepare(UPSERT_REMOTE_SOURCE_SQL);
        for (const s of sourcesMeta) {
          if (!s?.source) continue;
          stmts.push(srcStmt.bind(
            String(s.source).slice(0, 80),
            Number(s.last_run_at) || nowMs,
            Number(s.last_ok_at) || 0,
            Number(s.backoff_until) || 0,
            String(s.last_error || '').slice(0, 200),
            Number(s.items_added) || 0,
          ));
        }
      }
      if (!stmts.length) return { inserted: 0, updated: 0, total: 0 };

      // Single db.batch() counts as 1 D1 query regardless of statement count.
      const batchResults = await db.batch(stmts);
      let inserted = 0;
      let updated = 0;
      for (let i = 0; i < sweepCount; i++) {
        const wasInserted = Boolean(batchResults[i]?.results?.[0]?.was_inserted);
        if (wasInserted) inserted++;
        else updated++;
      }
      return { inserted, updated, total: inserted + updated };
    },

    async listQueue({ mode = 'easy', category = '', limit = 50, nowMs = Date.now() } = {}) {
      await promoteRecurring(nowMs);
      const { sql, params } = buildQueueQuery({ mode, category, limit, nowMs });
      const { results } = await db.prepare(sql).bind(...params).all();
      return (results || []).map(hydrateSweep);
    },

    async applyAction(id, action, nowMs = Date.now(), opts = {}) {
      const row = await db.prepare('SELECT * FROM sweeps WHERE id = ?').bind(Number(id)).first();
      if (!row) return null;
      const transition = computeActionTransition(row, action, nowMs, opts);
      await db.prepare(transition.sql).bind(...transition.params).run();
      const fresh = await db.prepare('SELECT * FROM sweeps WHERE id = ?').bind(row.id).first();
      return hydrateSweep(fresh);
    },

    async stats(nowMs = Date.now()) {
      await promoteRecurring(nowMs);
      const { sql, params } = buildStatsQuery(nowMs);
      const counts = (await db.prepare(sql).bind(...params).first()) || {};
      const { results: sources } = await db.prepare('SELECT * FROM source_state ORDER BY source').all();
      return {
        easy: counts.easy || 0,
        hard: counts.hard || 0,
        difficult: counts.difficult || 0,
        daily: counts.daily || 0,
        instagram: counts.instagram || 0,
        saved: counts.saved || 0,
        enteredToday: counts.enteredToday || 0,
        totalEntries: counts.totalEntries || 0,
        sources: sources || [],
      };
    },

    async listRecipes() {
      const { results } = await db.prepare('SELECT host, recipe_json FROM recipes ORDER BY host').all();
      const out = {};
      for (const r of results || []) out[r.host] = JSON.parse(r.recipe_json);
      return out;
    },

    async saveRecipe(host, recipe, nowMs = Date.now()) {
      const cleanHost = cleanRecipeHost(host);
      await db.prepare(`
        INSERT INTO recipes (host, recipe_json, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(host) DO UPDATE SET recipe_json = excluded.recipe_json, updated_at = excluded.updated_at
      `).bind(cleanHost, JSON.stringify(recipe), nowMs).run();
      return { host: cleanHost, recipe };
    },

    async deleteRecipe(host) {
      await db.prepare('DELETE FROM recipes WHERE host = ?').bind(cleanRecipeHost(host)).run();
    },
  };
}
