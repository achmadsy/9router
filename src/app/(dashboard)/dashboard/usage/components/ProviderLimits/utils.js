import { getModelsByProviderId } from "open-sse/config/providerModels.js";
import { resolveRuntimeProviderId } from "open-sse/providers/clones.js";
import { groupQuotaConnections } from "@/shared/utils/quotaProviderGroups.js";

// ─── Constants ───────────────────────────────────────────────────────────────
export const QUOTA_CACHE_KEY = "quotaCacheData";
export const REFRESH_INTERVAL_MS = 60000;
// Claude usage/quota endpoint rate-limits; poll it less often than other providers
export const CLAUDE_REFRESH_INTERVAL_MS = 600000;
export const DEPLETED_QUOTA_THRESHOLD = 5;
export const AUTO_REFRESH_STORAGE_KEY = "quotaAutoRefresh";
export const CONNECTIONS_PAGE_SIZE = 20;
export const ACCOUNT_PAGE_SIZE_OPTIONS = [10, 20, 50, 100];
export const ACCOUNT_PAGE_SIZE_MAX = 500;
export const ACCOUNT_FILTER_OPTIONS = [
  { value: "all", label: "All accounts" },
  { value: "active", label: "Active" },
  { value: "inactive", label: "Turned off" },
];
export const QUOTA_SORT_OPTIONS = [
  { value: "default", label: "Default quota order" },
  { value: "remaining-asc", label: "% quota: low to high" },
  { value: "remaining-desc", label: "% quota: high to low" },
];

// ─── Pure helpers ─────────────────────────────────────────────────────────────
export function getConnectionLabel(connection) {
  return connection.name?.trim()
    || connection.email?.trim()
    || connection.displayName?.trim()
    || null;
}

export function getConnectionQuotaRemaining(connection, quotaData) {
  const quota = quotaData[connection.id]?.quotas?.[0];
  if (!quota) return Number.POSITIVE_INFINITY;
  if (typeof quota.remaining === "number") return quota.remaining;
  return Number.POSITIVE_INFINITY;
}

export { groupQuotaConnections };

function earliestResetAt(current, candidate) {
  const currentTime = current ? new Date(current).getTime() : Number.POSITIVE_INFINITY;
  const candidateTime = candidate ? new Date(candidate).getTime() : Number.POSITIVE_INFINITY;
  if (!Number.isFinite(candidateTime)) return current || null;
  if (!Number.isFinite(currentTime) || candidateTime < currentTime) return candidate;
  return current;
}

/**
 * Sum like-named quota buckets across accounts in one provider group.
 * Missing or failed accounts are reported separately and never treated as zero quota.
 */
export function aggregateProviderQuotas(connections = [], quotaData = {}, errors = {}) {
  const buckets = new Map();
  let successfulAccounts = 0;
  const failedConnections = [];
  const partialConnections = [];

  for (const connection of connections) {
    const quotaEntry = quotaData[connection.id];
    const quotas = Array.isArray(quotaEntry?.quotas) ? quotaEntry.quotas : [];
    const failure = errors[connection.id] || quotaEntry?.message;

    if (quotas.length === 0) {
      failedConnections.push({
        connection,
        message: failure || "Quota unavailable",
      });
      continue;
    }

    successfulAccounts += 1;
    const warnings = quotaEntry?.warnings || quotaEntry?.raw?.warnings || [];
    if (warnings.length) partialConnections.push({ connection, message: warnings.join(" · ") });
    for (const quota of quotas) {
      const key = getQuotaVisibilityKey(quota);
      if (!key) continue;

      const used = Number(quota.used);
      const total = Number(quota.total);
      const safeUsed = Number.isFinite(used) ? used : 0;
      const safeTotal = Number.isFinite(total) ? total : 0;
      const isSyntheticDepleted =
        resolveRuntimeProviderId(connection.provider) === "grok-cli" &&
        quota.name === "On-demand" &&
        safeUsed === 1 &&
        safeTotal === 1 &&
        quota.remainingPercentage === 0;
      const existing = buckets.get(key);

      if (!existing) {
        const initial = {
          ...quota,
          used: safeUsed,
          total: safeTotal,
          resetAt: quota.resetAt || null,
          accountCount: 1,
          _syntheticDepleted: isSyntheticDepleted,
        };
        // Every grouped row derives its percentage from the combined used/total
        // capacity, including buckets present on only one account.
        delete initial.remaining;
        delete initial.remainingPercentage;
        delete initial.percentage;
        delete initial.colorPercentage;
        buckets.set(key, initial);
        continue;
      }

      if (existing._syntheticDepleted && !isSyntheticDepleted) {
        existing.used = safeUsed;
        existing.total = safeTotal;
        existing._syntheticDepleted = false;
      } else if (!existing._syntheticDepleted && isSyntheticDepleted) {
        // Grok represents a zero-cap free/promo account as 1/1 so the single
        // account UI can show depletion. Do not add that synthetic unit to a
        // real paid capacity pool.
      } else {
        existing.used += safeUsed;
        existing.total += safeTotal;
      }
      existing.resetAt = earliestResetAt(existing.resetAt, quota.resetAt);
      existing.accountCount += 1;
      existing.unlimited = existing.unlimited === true || quota.unlimited === true;
      // Recompute from summed capacity instead of averaging percentages. This
      // keeps unequal account limits correctly weighted.
      delete existing.remaining;
      delete existing.remainingPercentage;
      delete existing.percentage;
      delete existing.colorPercentage;
    }
  }

  return {
    quotas: [...buckets.values()].map(({ _syntheticDepleted, ...quota }) => quota),
    successfulAccounts,
    failedConnections,
    partialConnections,
  };
}

// Stable group-by-provider: first-seen provider order, original order within group.
function groupByProviderStable(connections) {
  const seen = new Map();
  for (const conn of connections) {
    const key = conn.provider || "";
    if (!seen.has(key)) seen.set(key, []);
    seen.get(key).push(conn);
  }
  return Array.from(seen.values()).flat();
}

export function sortVisibleConnections(
  connections,
  quotaData,
  expiringFirst,
  providerFilter,
  quotaSortMode,
) {
  if (resolveRuntimeProviderId(providerFilter) === "codex" && quotaSortMode !== "default") {
    return [...connections].sort((a, b) => {
      const remainingA = getConnectionQuotaRemaining(a, quotaData);
      const remainingB = getConnectionQuotaRemaining(b, quotaData);
      const remainingDiff =
        quotaSortMode === "remaining-asc"
          ? remainingA - remainingB
          : remainingB - remainingA;
      if (remainingDiff !== 0) return remainingDiff;
      return (getConnectionLabel(a) || "").localeCompare(
        getConnectionLabel(b) || "",
      );
    });
  }

  if (!expiringFirst) return groupByProviderStable(connections);

  const getEarliestResetTime = (connection) => {
    const resetTimes = (quotaData[connection.id]?.quotas || [])
      .map((quota) =>
        quota.resetAt
          ? new Date(quota.resetAt).getTime()
          : Number.POSITIVE_INFINITY,
      )
      .filter((time) => Number.isFinite(time));
    return resetTimes.length > 0
      ? Math.min(...resetTimes)
      : Number.POSITIVE_INFINITY;
  };

  return [...connections].sort((a, b) => {
    const expiryDiff = getEarliestResetTime(a) - getEarliestResetTime(b);
    if (expiryDiff !== 0) return expiryDiff;
    return (
      (a.provider || "").localeCompare(b.provider || "") ||
      (getConnectionLabel(a) || "").localeCompare(getConnectionLabel(b) || "")
    );
  });
}

export function buildLoadingState(connections) {
  const nextLoadingState = {};
  connections.forEach((connection) => {
    nextLoadingState[connection.id] = true;
  });
  return nextLoadingState;
}

export function filterQuotaStateByConnections(state, connections) {
  const visibleIds = new Set(connections.map((connection) => connection.id));
  return Object.fromEntries(
    Object.entries(state).filter(([id]) => visibleIds.has(id)),
  );
}

export function getConnectionsPageRange(pagination) {
  const totalItems = pagination.totalItems ?? pagination.total;
  if (!totalItems) {
    return { start: 0, end: 0 };
  }
  const start = (pagination.page - 1) * pagination.pageSize + 1;
  const end = Math.min(pagination.page * pagination.pageSize, totalItems);
  return { start, end };
}

export function getConnectionsEmptyMessage(totals, providerFilter, accountFilter) {
  if (!totals.eligibleConnections) {
    return {
      icon: "cloud_off",
      title: "No Providers Connected",
      description:
        "Connect to providers with OAuth to track your API quota limits and usage.",
    };
  }
  if (!totals.providerFilteredConnections) {
    return {
      icon: "filter_alt_off",
      title: "No Accounts Match Current Filters",
      description:
        providerFilter === "all"
          ? "Try changing the account status filter to see more quota trackers."
          : `No ${accountFilter === "inactive" ? "turned off" : accountFilter === "active" ? "active" : "matching"} accounts found for ${providerFilter === "all" ? "any provider" : resolveRuntimeProviderId(providerFilter) !== providerFilter ? `${resolveRuntimeProviderId(providerFilter)} (duplicate)` : providerFilter}.`,
    };
  }
  return {
    icon: "filter_alt_off",
    title: "No Accounts On This Page",
    description:
      "Try moving to another page or refreshing the current filters.",
  };
}

export function sortRequestFromExpiringFirst(expiringFirst) {
  return expiringFirst ? "expiring" : "priority";
}

export function getPageSizeLabel(pageSize, isCustomPageSize) {
  return isCustomPageSize ? `Custom: ${pageSize} / page` : `${pageSize} / page`;
}

export function getConnectionsPaginationSummary(pagination) {
  const { start, end } = getConnectionsPageRange(pagination);
  const totalItems = pagination.totalItems ?? pagination.total;
  const itemLabel = pagination.totalItems === undefined ? "account" : "card";
  return `Showing ${start}-${end} of ${totalItems} ${itemLabel}${totalItems === 1 ? "" : "s"} · ${pagination.total} account${pagination.total === 1 ? "" : "s"}`;
}

export function getSafePagination(pagination, fallbackPageSize) {
  return (
    pagination || {
      page: 1,
      pageSize: fallbackPageSize,
      total: 0,
      totalPages: 1,
    }
  );
}

export function getSafeTotals(totals, fallbackTotal = 0) {
  return (
    totals || {
      eligibleConnections: fallbackTotal,
      providerFilteredConnections: fallbackTotal,
    }
  );
}

export function shouldResetPage(previousValue, nextValue) {
  return previousValue !== nextValue;
}

export function getPaginationPageValue(dataPagination, fallbackPage) {
  return dataPagination?.page || fallbackPage;
}

export function getProviderOptions(dataProviderOptions) {
  return dataProviderOptions || [];
}

export async function reconcileConnectionsPage(fetchConnections, targetPage) {
  return await fetchConnections(targetPage);
}

export function getQuotaCache() {
  if (typeof window === "undefined") return {};
  try {
    const cached = window.localStorage.getItem(QUOTA_CACHE_KEY);
    return cached ? JSON.parse(cached) : {};
  } catch (error) {
    console.error("Error reading quota cache:", error);
    return {};
  }
}

export function setQuotaCache(connectionId, quotaEntry) {
  if (typeof window === "undefined") return;
  try {
    const cache = getQuotaCache();
    cache[connectionId] = {
      ...quotaEntry,
      cachedAt: new Date().toISOString(),
    };
    window.localStorage.setItem(QUOTA_CACHE_KEY, JSON.stringify(cache));
  } catch (error) {
    console.error("Error writing quota cache:", error);
  }
}

/**
 * Format ISO date string to countdown format (inspired by vscode-antigravity-cockpit)
 * @param {string|Date} date - ISO date string or Date object
 * @returns {string} Formatted countdown (e.g., "2d 5h 30m", "4h 40m", "15m") or "-"
 */
export function formatResetTime(date) {
  if (!date) return "-";

  try {
    const resetDate = typeof date === "string" ? new Date(date) : date;
    const now = new Date();
    const diffMs = resetDate - now;

    if (diffMs <= 0) return "-";

    const totalMinutes = Math.ceil(diffMs / (1000 * 60));
    
    // < 60 minutes: show only minutes
    if (totalMinutes < 60) {
      return `${totalMinutes}m`;
    }
    
    const totalHours = Math.floor(totalMinutes / 60);
    const remainingMinutes = totalMinutes % 60;
    
    // < 24 hours: show hours and minutes
    if (totalHours < 24) {
      return `${totalHours}h ${remainingMinutes}m`;
    }
    
    // >= 24 hours: show days, hours, and minutes
    const days = Math.floor(totalHours / 24);
    const remainingHours = totalHours % 24;
    return `${days}d ${remainingHours}h ${remainingMinutes}m`;
  } catch (error) {
    return "-";
  }
}

/**
 * Get Tailwind color class based on percentage
 * @param {number} percentage - Remaining percentage (0-100)
 * @returns {string} Color name: "green" | "yellow" | "red"
 */
export function getStatusColor(percentage) {
  if (percentage > 70) return "green";
  if (percentage >= 30) return "yellow";
  return "red"; // 0-29% including 0% (out of quota) - show red
}

/**
 * Get status emoji based on percentage
 * @param {number} percentage - Remaining percentage (0-100)
 * @returns {string} Emoji: "🟢" | "🟡" | "🔴"
 */
export function getStatusEmoji(percentage) {
  if (percentage > 70) return "🟢";
  if (percentage >= 30) return "🟡";
  return "🔴"; // 0-29% including 0% (out of quota) - show red
}

/**
 * Calculate remaining percentage
 * @param {number} used - Used amount
 * @param {number} total - Total amount
 * @returns {number} Remaining percentage (0-100)
 */
export function calculatePercentage(used, total) {
  if (!total || total === 0) return 0;
  if (!used || used < 0) return 100;
  if (used >= total) return 0;

  return Math.round(((total - used) / total) * 100);
}

/**
 * Get remaining percentage from a normalized quota row
 * @param {Object} quota - Normalized quota object
 * @returns {number} Remaining percentage (0-100)
 */
export function getRemainingPercentage(quota) {
  if (quota?.percentage !== undefined) {
    // Providers may report the used share; the UI renders the remaining one.
    const value = quota.percentageIsUsed === true ? 100 - quota.percentage : quota.percentage;
    return Math.max(0, Math.round(value));
  }

  if (quota?.remaining !== undefined) {
    return Math.max(0, Math.round(quota.remaining));
  }

  if (quota?.remainingPercentage !== undefined) {
    return Math.round(quota.remainingPercentage);
  }

  return calculatePercentage(quota?.used, quota?.total);
}

export function getQuotaVisibilityKey(quota) {
  if (!quota || typeof quota !== "object") return "";
  return String(quota.modelKey || quota.name || "").trim();
}

/**
 * Trim hidden quota keys to only those matching currently valid quotas.
 * Stale or obsolete model keys are dropped.
 */
export function trimHiddenQuotaKeys(hidden = [], quotas = []) {
  if (!Array.isArray(hidden) || hidden.length === 0) return [];
  const validKeys = new Set(quotas.map(getQuotaVisibilityKey).filter(Boolean));
  return [...new Set(hidden.map((k) => String(k).trim()).filter((k) => validKeys.has(k)))];
}

function getProviderHiddenQuotaSet(provider, quotaVisibility, quotas = []) {
  const hidden = quotaVisibility?.[provider]?.hidden;
  if (!Array.isArray(hidden) || hidden.length === 0) return new Set();
  const trimmed = quotas.length > 0 ? trimHiddenQuotaKeys(hidden, quotas) : hidden;
  return new Set(trimmed.map(String));
}

export function filterQuotasByVisibility(provider, quotas = [], quotaVisibility = {}) {
  if (!Array.isArray(quotas) || quotas.length === 0) return [];
  const hidden = getProviderHiddenQuotaSet(provider, quotaVisibility, quotas);
  if (hidden.size === 0) return quotas;
  return quotas.filter((quota) => !hidden.has(getQuotaVisibilityKey(quota)));
}

export function getHiddenQuotaRows(provider, quotas = [], quotaVisibility = {}) {
  if (!Array.isArray(quotas) || quotas.length === 0) return [];
  const hidden = getProviderHiddenQuotaSet(provider, quotaVisibility, quotas);
  if (hidden.size === 0) return [];
  return quotas.filter((quota) => hidden.has(getQuotaVisibilityKey(quota)));
}

/**
 * Parse provider-specific quota structures into normalized array
 * @param {string} provider - Provider name (github, antigravity, codex, kiro, claude)
 * @param {Object} data - Raw quota data from provider
 * @returns {Array<Object>} Normalized quota objects with { name, used, total, resetAt }
 */
export function parseQuotaData(provider, data) {
  if (!data || typeof data !== "object") return [];

  const runtimeProvider = resolveRuntimeProviderId(provider);
  const normalizedQuotas = [];

  try {
    switch (runtimeProvider.toLowerCase()) {
      case "github":
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([name, quota]) => {
            normalizedQuotas.push({
              name,
              used: quota.used || 0,
              total: quota.total || 0,
              resetAt: quota.resetAt || null,
            });
          });
        }
        break;

      case "antigravity":
        if (data.quotas) {
          const fiveHoursMs = 5 * 60 * 60 * 1000;
          const now = Date.now();
          const groups = [
            { modelKey: "gemini-5h", name: "Gemini (5h)", models: [] },
            { modelKey: "gemini-weekly", name: "Gemini (Weekly)", models: [] },
            { modelKey: "gemini-argon-5h", name: "Gemini 4 Argon (5h)", models: [] },
            { modelKey: "gemini-argon-weekly", name: "Gemini 4 Argon (Weekly)", models: [] },
            { modelKey: "others-5h", name: "Others (5h)", models: [] },
            { modelKey: "others-weekly", name: "Others (Weekly)", models: [] },
            { modelKey: "gemini-unknown", name: "Gemini (Unknown window)", models: [] },
            { modelKey: "gemini-argon-unknown", name: "Gemini 4 Argon (Unknown window)", models: [] },
            { modelKey: "others-unknown", name: "Others (Unknown window)", models: [] },
          ];
          const groupMap = new Map(groups.map((group) => [group.modelKey, group]));

          Object.entries(data.quotas).forEach(([modelKey, quota]) => {
            const resetAtMs = quota.resetAt ? new Date(quota.resetAt).getTime() : NaN;
            const timeUntilReset = resetAtMs - now;
            // Weekly summary keys carry explicit window metadata and should not be
            // reclassified by reset proximity as their reset approaches.
            const explicitWeekly = ["gemini_weekly", "claude_gpt_weekly", "gemini_argon_weekly"].includes(modelKey);
            const explicitSession = ["gemini_session", "claude_gpt_session", "gemini_argon_session"].includes(modelKey);
            // Per-model entries expose no interval metadata. Valid future reset proximity
            // is the only window signal; a weekly reset in its final 5h remains ambiguous.
            const window = explicitWeekly
              ? "weekly"
              : explicitSession
                ? "5h"
                : !Number.isFinite(resetAtMs) || timeUntilReset <= 0
                  ? "unknown"
                  : timeUntilReset <= fiveHoursMs
                    ? "5h"
                    : "weekly";
            const family = modelKey.includes("argon")
              ? "gemini-argon"
              : modelKey.startsWith("gemini-") || modelKey === "gemini_weekly" || modelKey === "gemini_session"
                ? "gemini"
                : "others";
            groupMap.get(`${family}-${window}`).models.push(quota);
          });

          groups.forEach((group) => {
            if (group.models.length === 0) return;
            const representative = group.models.reduce((lowest, quota) =>
              (quota.remainingPercentage ?? 100) < (lowest.remainingPercentage ?? 100) ? quota : lowest
            );
            normalizedQuotas.push({
              name: group.name,
              modelKey: group.modelKey,
              used: representative.used || 0,
              total: representative.total || 0,
              resetAt: representative.resetAt || null,
              remainingPercentage: representative.remainingPercentage,
            });
          });

          // Synthesize a missing 5h/weekly sibling by cloning the observed
          // partner's quota values (unknown windows never participate).
          const byKey = new Map(normalizedQuotas.map((quota) => [quota.modelKey, quota]));
          const groupNameByKey = new Map(groups.map((group) => [group.modelKey, group.name]));
          const pairs = [
            ["gemini-5h", "gemini-weekly"],
            ["gemini-argon-5h", "gemini-argon-weekly"],
            ["others-5h", "others-weekly"],
          ];
          for (const [firstKey, secondKey] of pairs) {
            const first = byKey.get(firstKey);
            const second = byKey.get(secondKey);
            if (first && !second) {
              byKey.set(secondKey, { ...first, modelKey: secondKey, name: groupNameByKey.get(secondKey) });
            } else if (second && !first) {
              byKey.set(firstKey, { ...second, modelKey: firstKey, name: groupNameByKey.get(firstKey) });
            }
          }
          normalizedQuotas.length = 0;
          for (const group of groups) {
            const quota = byKey.get(group.modelKey);
            if (quota) normalizedQuotas.push(quota);
          }
        }
        break;

      case "codex":
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([quotaType, quota]) => {
            let displayName = quotaType;
            if (quotaType === "spark_session") displayName = "Spark (5h)";
            else if (quotaType === "spark_weekly") displayName = "Spark (Weekly)";
            else if (quotaType === "session") displayName = "5h";
            else if (quotaType === "weekly") displayName = "Weekly";
            else if (quotaType === "review_session") displayName = "Review (5h)";
            else if (quotaType === "review_weekly") displayName = "Review (Weekly)";

            normalizedQuotas.push({
              name: displayName,
              quotaType,
              used: quota.used || 0,
              total: quota.total || 0,
              remaining: quota.remaining,
              resetAt: quota.resetAt || null,
            });
          });
        }
        break;

      case "kiro":
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([quotaType, quota]) => {
            normalizedQuotas.push({
              name: quotaType,
              used: quota.used || 0,
              total: quota.total || 0,
              resetAt: quota.resetAt || null,
            });
          });
        }
        break;

      case "qoder":
      case "qoder-cn":
        // Qoder ships a `user` quota, an optional `organization` quota and —
        // when the account has redeemed a free-credit promo — an `addOn`
        // bucket. All share the shape {total, used, remaining, unit, resetAt}.
        // Skip any bucket whose total is 0: `personal_standard` accounts
        // report `user` as 0/0 (their grant lives in `addOn`) and most
        // accounts never have an organization bucket, so rendering "0/0"
        // rows is noise. Buckets holding an actual grant always have
        // total > 0 and are kept.
        // Don't forward Qoder's `remaining` field: it's an absolute credit
        // count, but getRemainingPercentage / QuotaTable interpret
        // `remaining` as a 0-100 percentage and would render 348 credits
        // as "348%". The percentage is computed from used/total instead.
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([quotaType, quota]) => {
            if (!quota || (Number(quota.total) || 0) === 0) {
              return;
            }
            normalizedQuotas.push({
              name:
                quotaType === "user"
                  ? "Personal"
                  : quotaType === "organization"
                    ? "Organization"
                    : quotaType === "addOn"
                      ? "Add-on"
                      : quotaType,
              used: quota.used || 0,
              total: quota.total || 0,
              unit: quota.unit,
              resetAt: quota.resetAt || null,
              // Qoder reports open-ended plans as a 9999 sentinel; the service
              // turns that into neverExpires so the row can read
              // "Never expires" instead of "N/A" or a year-9999 date.
              neverExpires: quota.neverExpires === true,
              // Present on add-on credits: links to Qoder's own usage page.
              detailUrl: quota.detailUrl || null,
            });
          });
        }
        break;

      case "claude":
        if (data.message) {
          // Handle error message case
          normalizedQuotas.push({
            name: "error",
            used: 0,
            total: 0,
            resetAt: null,
            message: data.message,
          });
        } else if (data.quotas) {
          Object.entries(data.quotas).forEach(([name, quota]) => {
            normalizedQuotas.push({
              name,
              used: quota.used || 0,
              total: quota.total || 0,
              remaining: quota.remaining !== undefined ? quota.remaining : Math.max(0, (quota.total || 100) - (quota.used || 0)),
              remainingPercentage: quota.remainingPercentage !== undefined ? quota.remainingPercentage : calculatePercentage(quota.used, quota.total),
              resetAt: quota.resetAt || null,
            });
          });
        }
        break;

      case "vercel-ai-gateway":
        // Vercel returns currency credit balance, not request quotas.
        // The 'Remaining (USD)' row needs explicit remainingPercentage because
        // its used/total values would otherwise compute the wrong direction
        // (e.g. used=95.5 / total=100 → 4% instead of 96%).
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([name, quota]) => {
            normalizedQuotas.push({
              name,
              used: quota.used || 0,
              total: quota.total || 0,
              resetAt: quota.resetAt || null,
              remainingPercentage: quota.remainingPercentage,
            });
          });
        }
        break;

      case "codebuddy-cn":
      case "codebuddy-intl":
        // CodeBuddy CN/Intl mix recurring refill packs ("Monthly"/"Weekly"/...)
        // with one-shot bonus packs ("Bonus Pack N"). Forward `recurring`
        // so the UI can show "Expires in" for bonus packs (whose resetAt is
        // a hard expiry, not a refresh) instead of "Reset in".
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([name, quota]) => {
            normalizedQuotas.push({
              name,
              used: quota.used || 0,
              total: quota.total || 0,
              resetAt: quota.resetAt || null,
              recurring: quota.recurring !== false,
            });
          });
        }
        break;

      case "glm":
      case "glm-cn":
        // Coding Plan rows already use a synthetic 0-100 capacity, while Start
        // Plan rows use real units. Never forward absolute `remaining`: the UI
        // treats that field as a percentage (for example, 750 units as 750%).
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([name, quota]) => {
            normalizedQuotas.push({
              name: quota.name || name,
              ...(quota.modelKey ? { modelKey: quota.modelKey, planId: quota.planId } : {}),
              used: quota.used || 0,
              total: quota.total || 0,
              resetAt: quota.resetAt || null,
              remainingPercentage: quota.remainingPercentage,
              unlimited: quota.unlimited === true,
            });
          });
        }
        break;

      case "grok-cli":
        // Grok Build credits (on-demand window + prepaid balance).
        // Do NOT forward absolute `remaining` — getRemainingPercentage treats
        // it as a 0–100 percentage (same as Qoder). Use remainingPercentage.
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([name, quota]) => {
            normalizedQuotas.push({
              name,
              used: quota.used || 0,
              total: quota.total || 0,
              resetAt: quota.resetAt || null,
              remainingPercentage: quota.remainingPercentage,
            });
          });
        }
        break;

      case "kimi":
        // Weekly / Ratelimit from /v1/usages. Prefer remainingPercentage only.
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([name, quota]) => {
            normalizedQuotas.push({
              name,
              used: quota.used || 0,
              total: quota.total || 0,
              resetAt: quota.resetAt || null,
              remainingPercentage: quota.remainingPercentage,
            });
          });
        }
        break;

      case "deepseek":
        // Credit balance — remainingPercentage only (no absolute remaining).
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([name, quota]) => {
            normalizedQuotas.push({
              name,
              used: quota.used || 0,
              total: quota.total || 0,
              resetAt: quota.resetAt || null,
              remainingPercentage: quota.remainingPercentage,
              isCreditBalance: quota.isCreditBalance ?? true,
              currency: quota.currency || (name.includes("(") ? name.slice(name.indexOf("(") + 1, name.indexOf(")")) : "USD"),
            });
          });
        }
        break;

      case "cursor":
        // Plan spend is USD (cents from GetCurrentPeriodUsage). Forward
        // remainingPercentage only — do not pass absolute remaining (UI treats it as %).
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([name, quota]) => {
            normalizedQuotas.push({
              name,
              used: quota.used || 0,
              total: quota.total || 0,
              resetAt: quota.resetAt || null,
              remainingPercentage: quota.remainingPercentage,
            });
          });
        }
        break;

      case "groq":
        // Requests/Tokens rate-limit windows from response headers — absolute
        // used/total (calculatePercentage derives the bar), like Codex/Kiro.
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([name, quota]) => {
            normalizedQuotas.push({
              name,
              used: quota.used || 0,
              total: quota.total || 0,
              resetAt: quota.resetAt || null,
            });
          });
        }
        break;

      case "ollama":
        // Session (5h) / Weekly (7d) / Monthly usage % from ollama.com/api/balance (or /api/usage).
        // remainingPercentage only — no absolute remaining (UI treats remaining as %).
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([name, quota]) => {
            normalizedQuotas.push({
              name,
              used: quota.used || 0,
              total: quota.total || 0,
              resetAt: quota.resetAt || null,
              remainingPercentage: quota.remainingPercentage,
              isCreditBalance: quota.isCreditBalance,
              currency: quota.currency,
              unit: quota.unit,
              unlimited: quota.unlimited,
            });
          });
        }
        break;

      case "clinepass":
        // five_hour / weekly / monthly percentUsed windows from
        // /api/v1/users/me/plan/usage-limits. remainingPercentage only.
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([name, quota]) => {
            normalizedQuotas.push({
              name,
              used: quota.used || 0,
              total: quota.total || 0,
              resetAt: quota.resetAt || null,
              remainingPercentage: quota.remainingPercentage,
            });
          });
        }
        break;

      case "zed":
        // Edit predictions + optional hosted model_requests; unlimited uses remainingPercentage.
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([name, quota]) => {
            normalizedQuotas.push({
              name,
              used: quota.used || 0,
              total: quota.total || 0,
              resetAt: quota.resetAt || null,
              remainingPercentage: quota.remainingPercentage,
              unlimited: quota.unlimited,
            });
          });
        }
        break;

      case "minimax-code":
      case "minimax-code-global":
        // Service already returns dashboard-shaped rows: a credits balance
        // (isCreditBalance → 💰 with the amount as total) plus M Plan rate
        // windows as 0-100 percent rows. Pass through, preserving extras.
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([name, quota]) => {
            normalizedQuotas.push({
              name,
              used: quota.used || 0,
              total: quota.total || 0,
              remaining: quota.remaining,
              remainingPercentage: quota.remainingPercentage,
              resetAt: quota.resetAt || null,
              message: quota.message,
              isCreditBalance: quota.isCreditBalance,
              currency: quota.currency,
            });
          });
        }
        break;

      case "opendesign-go":
      case "deeprelay":
      case "synthetic":
        // Gateway quota rows: windows carry remainingPercentage; wallet/spend
        // rows also carry a currency unit and an explicit unlimited flag.
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([name, quota]) => {
            normalizedQuotas.push({
              name: quota.name || name,
              used: quota.used || 0,
              total: quota.total || 0,
              remainingPercentage: quota.remainingPercentage,
              resetAt: quota.resetAt || null,
              unlimited: quota.unlimited,
              unit: quota.unit,
              windowStart: quota.windowStart,
            });
          });
        }
        break;

      default:
        // Generic fallback for unknown providers
        if (data.quotas) {
          Object.entries(data.quotas).forEach(([name, quota]) => {
            normalizedQuotas.push({
              name: quota.name || name,
              used: quota.used || 0,
              total: quota.total || 0,
              percentage: quota.percentage,
              colorPercentage: quota.colorPercentage,
              percentageIsUsed: quota.percentageIsUsed === true,
              resetAt: quota.resetAt || null,
              emptyMessage: quota.emptyMessage || null,
            });
          });
        }
    }
  } catch (error) {
    console.error(`Error parsing quota data for ${provider}:`, error);
    return [];
  }

  if (runtimeProvider?.toLowerCase() === "claude") {
    const CLAUDE_QUOTA_ORDER = {
      "session (5h)": 0,
      "weekly (7d)": 1,
      "weekly fable (7d)": 2,
      "weekly opus (7d)": 3,
      "weekly sonnet (7d)": 4,
    };
    normalizedQuotas.sort((a, b) => (CLAUDE_QUOTA_ORDER[a.name] ?? 99) - (CLAUDE_QUOTA_ORDER[b.name] ?? 99));
    return normalizedQuotas;
  }

  // Sort quotas according to PROVIDER_MODELS order
  const modelOrder = getModelsByProviderId(runtimeProvider);
  if (modelOrder.length > 0) {
    const orderMap = new Map(modelOrder.map((m, i) => [m.id, i]));
    
    normalizedQuotas.sort((a, b) => {
      // Use modelKey for antigravity (mapped to family anchor), otherwise use name
      let keyA = a.modelKey || a.name;
      let keyB = b.modelKey || b.name;
      if (keyA === "gemini_argon" || keyA === "gemini_argon_session") keyA = "gemini-4-argon-high";
      if (keyA === "gemini" || keyA === "gemini_session") keyA = "gemini-3.8-flash-high";
      if (keyA === "claude" || keyA === "claude_gpt_session") keyA = "claude-sonnet-4-6";
      if (keyB === "gemini_argon" || keyB === "gemini_argon_session") keyB = "gemini-4-argon-high";
      if (keyB === "gemini" || keyB === "gemini_session") keyB = "gemini-3.8-flash-high";
      if (keyB === "claude" || keyB === "claude_gpt_session") keyB = "claude-sonnet-4-6";
      const orderA = orderMap.get(keyA) ?? 999;
      const orderB = orderMap.get(keyB) ?? 999;
      return orderA - orderB;
    });
  }

  return normalizedQuotas;
}
