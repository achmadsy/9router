/**
 * Antigravity live quota cache — in-memory, refreshed on demand.
 * Used by auth.js pre-filter to skip accounts with exhausted model quota.
 * Also triggered by 409/429 error handler to sync exact resetAt from upstream.
 */

import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { getAntigravityUsage } from "open-sse/services/usage/google.js";
import { upsertSelfAwareCooldown, clearSelfAwareCooldown } from "./selfAwareCooldown.js";
import * as log from "../utils/logger.js";

// In-memory cache: connectionId → { [modelId]: { remainingPercentage, resetAt } }
const quotaCache = new Map();
// Track last refresh per connection to avoid hammering
const lastRefreshAt = new Map();
// In-flight refresh promises — dedup concurrent 409/429 bursts
const inflightRefresh = new Map();

const MIN_REFRESH_INTERVAL_MS = 30_000; // 30s between refreshes per connection

// Strike-based circuit breaker (#3681): Google's quota API can report remaining
// quota while generation endpoints keep returning 429 (sprint/weekly dual-pool
// mismatch). After STRIKE_THRESHOLD 429s within the window for the same
// connection+model, treat the optimistic quota reading as untrusted and
// cache-block that pair instead of retry-storming upstream.
const STRIKE_WINDOW_MS = 60_000; // strikes older than this reset the count
const STRIKE_THRESHOLD = 3;
const STRIKE_BLOCK_MS = 15 * 60_000;
const strikeCounts = new Map(); // "connectionId|model" → { count, windowStart (anchored at first strike) }
const strikeBlocks = new Map(); // "connectionId|model" → blockedUntil ms

export function getAntigravityModelFamily(model) {
  if (!model || typeof model !== "string") return null;
  const clean = (model.includes("/") ? model.slice(model.indexOf("/") + 1) : model).toLowerCase();
  if (clean.startsWith("claude-") || clean.startsWith("gpt-") || clean === "claude") return "claude_gpt";
  if ((clean.startsWith("gemini-") && clean.includes("argon")) || clean === "gemini_argon") return "gemini_argon";
  if ((clean.startsWith("gemini-") && !clean.includes("image")) || clean === "gemini") return "gemini";
  return null;
}

/** Resolve direct, tier-alias, and shared family quota buckets for one model. */
export function getAntigravityModelQuota(quotas, model) {
  if (!quotas || typeof quotas !== "object" || !model) return null;
  const cleanModel = String(model).split("/").at(-1).replace(/\([^()]+\)\s*$/, "").trim();
  const family = getAntigravityModelFamily(cleanModel);
  const candidates = [];
  if (quotas[cleanModel]) candidates.push(quotas[cleanModel]);
  // Base id → tier bucket keys, first present wins (Claude 5.5 base now maps to medium).
  const aliases = {
    "gemini-4-carbon": ["gemini-4-carbon-high"],
    "gemini-4-argon": ["gemini-4-argon-high"],
    "gemini-4-neon": ["gemini-4-neon-high"],
    "gemini-4-hydrogen": ["gemini-4-hydrogen-high"],
    "claude-sonnet-5-5": ["claude-sonnet-5-5-medium", "claude-sonnet-5-5-high"],
    "claude-opus-5-5": ["claude-opus-5-5-medium", "claude-opus-5-5-high"],
    "gemini-3.8-flash": ["gemini-3.8-flash-medium"],
    "gemini-3.7-flash": ["gemini-3.7-flash-medium"],
    "gemini-3.6-flash": ["gemini-3.6-flash-medium"],
  };
  const aliasKey = aliases[cleanModel]?.find((key) => quotas[key]);
  if (aliasKey) candidates.push(quotas[aliasKey]);
  if (family === "claude_gpt") candidates.push(quotas.claude_gpt_session, quotas.claude_gpt_weekly);
  else if (family === "gemini_argon") {
    candidates.push(quotas.gemini_argon_session, quotas.gemini_argon_weekly);
    // Ultra plans share the main pool when no dedicated Argon buckets exist.
    if (!quotas.gemini_argon_session && !quotas.gemini_argon_weekly) {
      candidates.push(quotas.gemini_session, quotas.gemini_weekly);
    }
  } else if (family === "gemini") candidates.push(quotas.gemini_session, quotas.gemini_weekly);

  const valid = candidates.filter((q) => q && typeof q.remainingPercentage === "number");
  if (!valid.length) return null;
  const exhausted = valid
    .filter((q) => q.remainingPercentage <= 0 && (!q.resetAt || new Date(q.resetAt).getTime() > Date.now()))
    .sort((a, b) => new Date(b.resetAt || 0).getTime() - new Date(a.resetAt || 0).getTime());
  return exhausted[0] || valid.sort((a, b) => a.remainingPercentage - b.remainingPercentage)[0];
}

/**
 * Re-apply active strike blocks onto a fresh quotas snapshot so the auth
 * pre-filter (which reads this cache) keeps skipping the blocked pair across
 * requests until the block expires — same channel as the exhausted-0% path.
 */
function applyActiveStrikeBlocks(connectionId, quotas) {
  const now = Date.now();
  for (const [key, until] of strikeBlocks) {
    if (!key.startsWith(`${connectionId}|`)) continue;
    if (until <= now) {
      strikeBlocks.delete(key);
      continue;
    }
    quotas[key.slice(connectionId.length + 1)] = {
      remainingPercentage: 0,
      resetAt: new Date(until).toISOString(),
    };
  }
  return quotas;
}

/**
 * Clear strike state for a connection|model after a successful request, so
 * "consecutive" strikes means consecutive. Only removes a synthesized cache
 * entry (resetAt == our block deadline); a real upstream 0% reading stays.
 */
export function clearAntigravityStrikes(connectionId, model) {
  const key = `${connectionId}|${model}`;
  strikeCounts.delete(key);
  const until = strikeBlocks.get(key);
  if (until === undefined) return;
  strikeBlocks.delete(key);
  const cached = quotaCache.get(connectionId);
  const iso = new Date(until).toISOString();
  if (cached?.[model]?.resetAt === iso) {
    delete cached[model];
  }
  const family = getAntigravityModelFamily(model);
  const sessionKey = family ? `${family}_session` : null;
  if (sessionKey && cached?.[sessionKey]?.resetAt === iso) {
    delete cached[sessionKey];
  }
  if (cached) quotaCache.set(connectionId, cached);
  // Self-Aware: clear mirrored sidecar (RAM + SQLite together)
  clearSelfAwareCooldown({ provider: "antigravity", model, scopeType: "account", scopeId: connectionId })
    .catch(() => {});
}

/**
 * Self-Aware: list active Antigravity cooldowns from RAM cache.
 */
export function listActiveAntigravityCooldowns() {
  const now = Date.now();
  const out = [];
  for (const [connectionId, quotas] of quotaCache) {
    if (!quotas) continue;
    for (const [model, q] of Object.entries(quotas)) {
      const resetMs = q?.resetAt ? new Date(q.resetAt).getTime() : 0;
      if (!resetMs || resetMs <= now) continue;
      out.push({ connectionId, model, expiresAtMs: resetMs });
    }
  }
  return out;
}

/**
 * Self-Aware: clear one Antigravity cooldown (RAM + mirror).
 */
export function clearAntigravityCooldown(connectionId, model) {
  const key = `${connectionId}|${model}`;
  strikeCounts.delete(key);
  strikeBlocks.delete(key);
  const cached = quotaCache.get(connectionId);
  if (cached?.[model]) {
    delete cached[model];
    quotaCache.set(connectionId, cached);
  }
  clearSelfAwareCooldown({ provider: "antigravity", model, scopeType: "account", scopeId: connectionId })
    .catch(() => {});
}

/**
 * Self-Aware: clear all Antigravity cooldowns (RAM + mirror).
 */
export function clearAllAntigravityCooldowns() {
  strikeCounts.clear();
  strikeBlocks.clear();
  quotaCache.clear();
  // Sidecar rows expire naturally; board Reset All can also clear them.
}

/**
 * Get the quota cache (read-only reference for auth.js pre-filter).
 */
export function getAntigravityQuotaCache() {
  return quotaCache;
}

/**
 * Refresh quota for a single antigravity connection from upstream API.
 * Updates in-memory cache only. Cache expiry is the upstream model resetAt.
 * @returns {object|null} quotas map or null on failure
 */
export async function refreshAntigravityQuota(connectionId, accessToken, providerSpecificData) {
  const now = Date.now();
  // Coalesce concurrent refreshes before applying the interval gate.
  const inflight = inflightRefresh.get(connectionId);
  if (inflight) return inflight;

  const lastRefresh = lastRefreshAt.get(connectionId) || 0;
  if (now - lastRefresh < MIN_REFRESH_INTERVAL_MS) {
    log.debug("AG_QUOTA", `${connectionId.slice(0, 8)} | skip refresh (${Math.round((now - lastRefresh) / 1000)}s ago)`);
    return quotaCache.get(connectionId) || null;
  }

  // Record every attempt so failed quota calls cannot amplify an upstream 429 burst.
  lastRefreshAt.set(connectionId, now);
  const promise = _doRefresh(connectionId, accessToken, providerSpecificData, now);
  inflightRefresh.set(connectionId, promise);
  try {
    return await promise;
  } finally {
    inflightRefresh.delete(connectionId);
  }
}

async function _doRefresh(connectionId, accessToken, providerSpecificData, now) {
  try {
    const proxyCfg = await resolveConnectionProxyConfig(providerSpecificData || {});
    const proxyOptions = {
      connectionProxyEnabled: proxyCfg.connectionProxyEnabled === true,
      connectionProxyUrl: proxyCfg.connectionProxyUrl || "",
      connectionNoProxy: proxyCfg.connectionNoProxy || "",
      vercelRelayUrl: proxyCfg.vercelRelayUrl || "",
      strictProxy: proxyCfg.strictProxy === true,
    };

    const usage = await getAntigravityUsage(accessToken, providerSpecificData, proxyOptions);
    // 401/403 usage responses can contain an empty quotas object plus message.
    // Preserve known cache instead of replacing it with an upstream error response.
    if (!usage?.quotas || usage.message) return null;

    // Update in-memory cache. Caller logs CACHE_BLOCK only if requested model is exhausted.
    // Strike blocks are re-asserted after every refresh so an optimistic
    // upstream reading cannot resurrect a pair we just circuit-broke.
    quotaCache.set(connectionId, applyActiveStrikeBlocks(connectionId, usage.quotas));

    return usage.quotas;
  } catch (e) {
    log.warn("AG_QUOTA", `${connectionId.slice(0, 8)} | refresh failed: ${e.message}`);
    return null;
  }
}

/**
 * Handle Antigravity 409/429 — refresh RAM cache and return model resetAt when exhausted.
 * Called from chat handler error path.
 * @returns {number|null} resetAt timestamp ms (for resetsAtMs passthrough) or null
 */
export async function handleAntigravityQuotaError(connectionId, status, model, accessToken, providerSpecificData) {
  log.info("AG_QUOTA", `${connectionId.slice(0, 8)} | ${status} on ${model} — refreshing quota`);

  // Throttle applies to error paths too: one quota request per account/30s.
  // The first 409/429 populates cache; concurrent or repeated errors reuse it.
  const quotas = await refreshAntigravityQuota(connectionId, accessToken, providerSpecificData);
  const quota = getAntigravityModelQuota(quotas, model);

  // Strike breaker: count every 429 whose quota reading is either optimistic
  // (remaining > 0) or unavailable (quota API 403/error). 3 within the window
  // => the pair is unhealthy regardless of what the API claims; block 15m.
  // 409 counts too by design: Antigravity signals pool exhaustion with 409 as
  // well (see #3561 — "skip exhausted account/model quota before upstream
  // retry" was motivated by 409/429 pairs), and poisoning by transient 409s
  // requires 3 of them inside 60 seconds on the same pair.
  if (!quota || quota.remainingPercentage > 0) {
    const key = `${connectionId}|${model}`;
    const now = Date.now();
    const strike = strikeCounts.get(key);
    // Fixed window anchored at the FIRST qualifying strike: three 429s must
    // all land within 60s of that first one, not within 60s of each other.
    const windowStart = strike && now - strike.windowStart <= STRIKE_WINDOW_MS ? strike.windowStart : now;
    const count = strike && windowStart === strike.windowStart ? strike.count + 1 : 1;
    strikeCounts.set(key, { count, windowStart });
    if (count >= STRIKE_THRESHOLD) {
      strikeCounts.delete(key);
      const blockedUntil = now + STRIKE_BLOCK_MS;
      const reading = quota ? `${Math.round(quota.remainingPercentage)}%` : "unknown";
      log.warn("AG_QUOTA", `${connectionId.slice(0, 8)} | STRIKE_${status} ${model} — ${count}x 429 (quota ${reading}); CACHE_BLOCK 15m`);
      // Synthesize a 0% entry in the shared cache so the auth pre-filter skips
      // this pair on subsequent requests too, not just the current retry loop
      // (the chat handler does not persist modelLock_* for this path).
      const cached = quotaCache.get(connectionId) || {};
      cached[model] = { remainingPercentage: 0, resetAt: new Date(blockedUntil).toISOString() };
      quotaCache.set(connectionId, cached);
      strikeBlocks.set(key, blockedUntil);
      // Self-Aware: mirror RAM strike block into SQLite sidecar (no modelLock_*)
      upsertSelfAwareCooldown({
        provider: "antigravity",
        model,
        scopeType: "account",
        scopeId: connectionId,
        expiresAtMs: blockedUntil,
        source: "antigravity-strike",
        reason: `Antigravity ${count}x ${status} strike block`,
        status: status ?? null,
      }).catch(() => {});
      return blockedUntil;
    }
    return null;
  }

  // Healthy-but-exhausted reading: clear strikes and use the exact resetAt.
  strikeCounts.delete(`${connectionId}|${model}`);
  if (!quota.resetAt) return null;

  const resetMs = new Date(quota.resetAt).getTime();
  if (resetMs <= Date.now()) return null;

  // Materialize family-summary exhaustion under requested model for cache readers
  // and observability tools that enumerate model entries.
  const cached = quotaCache.get(connectionId) || {};
  cached[model] = { ...quota, remainingPercentage: 0 };
  quotaCache.set(connectionId, cached);

  log.warn("AG_QUOTA", `${connectionId.slice(0, 8)} | UPSTREAM_${status} ${model} — quota exhausted; CACHE_BLOCK until ${quota.resetAt}`);
  // Self-Aware: mirror quota-exhausted block into SQLite sidecar
  upsertSelfAwareCooldown({
    provider: "antigravity",
    model,
    scopeType: "account",
    scopeId: connectionId,
    expiresAtMs: resetMs,
    source: "antigravity-quota",
    reason: `Antigravity quota exhausted (${status})`,
    status: status ?? null,
  }).catch(() => {});
  return resetMs;
}
