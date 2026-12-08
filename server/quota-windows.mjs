// Reshapes one `omp usage --json` report. It imports nothing, so
// tests/omp-usage.test.mjs loads it without the Paseo SDK.

/**
 * @typedef {{
 *   id: string,
 *   label: string,
 *   scope?: { tier?: string | null, sharedGroup?: string | null, windowId?: string | null } | null,
 *   window?: { durationMs?: number | null, resetsAt?: number | null, label?: string | null } | null,
 *   amount?: {
 *     used?: number | null,
 *     limit?: number | null,
 *     usedFraction?: number | null,
 *     remainingFraction?: number | null,
 *     unit?: string | null,
 *   } | null,
 * }} OmpLimit
 * @typedef {{
 *   provider: string,
 *   limits: OmpLimit[],
 *   resetCredits?: { availableCount?: number | null } | null,
 *   metadata?: {
 *     credentialId?: number | null,
 *     accountId?: string | null,
 *     email?: string | null,
 *     planType?: string | null,
 *     subscriptionPlan?: string | null,
 *   } | null,
 * }} OmpReport
 * @typedef {{
 *   label: string,
 *   scope?: { id: string, label: string },
 *   durationSeconds: number | null,
 *   usedPct: number | null,
 *   resetsAt: string | null,
 *   summary: boolean,
 * }} QuotaWindow
 */

/**
 * One window per quota. OMP repeats a shared quota once for every model that draws on it.
 * Windows of the first tier OMP lists are marked for Paseo's summary.
 *
 * @param {OmpReport} report
 * @returns {QuotaWindow[]}
 */
export function quotaWindows(report) {
  const limits = report.limits.filter((limit) => !isEmptySlot(limit));
  const firstTier = limits[0]?.scope?.tier ?? null;
  const seen = new Set();
  const windows = [];
  for (const limit of limits) {
    const quota = limit.scope?.sharedGroup ?? limit.id;
    if (seen.has(quota)) continue;
    seen.add(quota);
    const tier = limit.scope?.tier ?? null;
    const durationMs = limit.window?.durationMs;
    const resetsAt = limit.window?.resetsAt;
    windows.push({
      label: limit.label,
      ...(tier ? { scope: { id: slug(tier), label: tier } } : {}),
      durationSeconds: durationMs > 0 ? durationMs / 1000 : null,
      usedPct: usedPct(limit.amount),
      // OMP reports 0 for a window that has not started.
      resetsAt: resetsAt > 0 ? new Date(resetsAt).toISOString() : null,
      summary: tier === firstTier,
    });
  }
  return windows;
}

/**
 * The windows of all of one provider's logins taken together, like the `capacity:` line of
 * `omp usage`. Logins' windows of the same length are one window; a tier keeps its own, since
 * it is a separate quota (Claude's Fable cap, an Antigravity model group). A login counts once
 * per window, with its highest use. The window shows the average over the logins that report
 * it, so 100% means each of them is spent, and the soonest reset, when the first of them gets
 * its quota back.
 *
 * @param {OmpReport[]} reports one provider's, one per login
 * @returns {(QuotaWindow & { scope: { id: string, label: string }, windowKey: string, logins: number })[]}
 */
export function combinedWindows(reports) {
  const buckets = new Map();
  for (const report of reports) {
    const own = new Map();
    for (const limit of report.limits) {
      const fraction = usedFraction(limit.amount);
      if (fraction === null || isEmptySlot(limit)) continue;
      const durationMs = limit.window?.durationMs ?? null;
      const tier = meter(report.provider, limit);
      // OMP's window identity: the length, else the window's ID or name.
      const window = durationMs !== null ? `d:${durationMs}` : (limit.scope?.windowId ?? limit.window?.label ?? limit.label);
      const key = `${tier ?? ""}\0${window}`;
      const resetsAt = limit.window?.resetsAt > 0 ? limit.window.resetsAt : null;
      const previous = own.get(key);
      if (!previous || fraction > previous.fraction) {
        own.set(key, { fraction, resetsAt, label: limit.label, tier, durationMs, window });
      }
    }
    for (const [key, entry] of own) {
      const bucket = buckets.get(key) ?? { ...entry, total: 0, logins: 0, resetsAt: null };
      bucket.total += entry.fraction;
      bucket.logins += 1;
      if (entry.resetsAt !== null && (bucket.resetsAt === null || entry.resetsAt < bucket.resetsAt)) {
        bucket.resetsAt = entry.resetsAt;
      }
      buckets.set(key, bucket);
    }
  }
  return [...buckets.values()]
    .sort(
      (a, b) =>
        (a.durationMs ?? Number.POSITIVE_INFINITY) - (b.durationMs ?? Number.POSITIVE_INFINITY) ||
        (a.tier ?? "").localeCompare(b.tier ?? ""),
    )
    .map((bucket) => ({
      label: bucket.label,
      scope: bucket.tier
        ? { id: `all-${slug(bucket.tier)}`, label: `All · ${bucket.tier.charAt(0).toUpperCase()}${bucket.tier.slice(1)}` }
        : { id: "all", label: "All" },
      durationSeconds: bucket.durationMs > 0 ? bucket.durationMs / 1000 : null,
      // Names a window without a length by what it was matched on, so its ID stays put when
      // another such window comes or goes.
      windowKey: slug(bucket.window),
      usedPct: percent(bucket.total / bucket.logins),
      resetsAt: bucket.resetsAt === null ? null : new Date(bucket.resetsAt).toISOString(),
      summary: true,
      logins: bucket.logins,
    }));
}

/**
 * The quota a limit draws on within its window, as `omp usage` tells them apart: the tier, or
 * for Codex the meter named in the limit ID (`openai-codex:primary` and `:secondary` are slots).
 *
 * @param {string} provider
 * @param {OmpLimit} limit
 */
function meter(provider, limit) {
  const tier = limit.scope?.tier?.trim();
  if (tier) return tier;
  if (provider !== "openai-codex") return null;
  const name = limit.id.toLowerCase().split(":")[1];
  return name && name !== "primary" && name !== "secondary" ? name : null;
}

/**
 * OpenAI sometimes sends a second Codex slot with no length, use or reset. OMP names a
 * zero-length window "1 hour", but the slot is no limit.
 *
 * @param {OmpLimit} limit
 */
function isEmptySlot(limit) {
  return limit.window?.durationMs === 0 && !(limit.window?.resetsAt > 0) && !usedFraction(limit.amount);
}

/** @param {string} text */
function slug(text) {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-");
}

/**
 * Paseo names a window after its tier and duration, so two quotas of one tier with the same
 * duration, or with none, would share an ID. Each later one gets a numbered ID.
 *
 * @template {{ id: string }} T
 * @param {T[]} windows
 * @returns {T[]}
 */
export function withUniqueIds(windows) {
  const count = new Map();
  return windows.map((window) => {
    const n = (count.get(window.id) ?? 0) + 1;
    count.set(window.id, n);
    return n === 1 ? window : { ...window, id: `${window.id}-${n}` };
  });
}

/** @param {OmpLimit["amount"]} amount */
function usedPct(amount) {
  const fraction = usedFraction(amount);
  return fraction === null ? null : percent(fraction);
}

/** @param {number} fraction */
function percent(fraction) {
  return Math.round(fraction * 1000) / 10;
}

/**
 * The share of a limit used, resolved in the order OMP's `resolveUsedFraction` uses.
 *
 * @param {OmpLimit["amount"]} amount
 * @returns {number | null}
 */
function usedFraction(amount) {
  if (typeof amount?.usedFraction === "number") return amount.usedFraction;
  if (typeof amount?.used === "number" && typeof amount.limit === "number" && amount.limit > 0) {
    return amount.used / amount.limit;
  }
  if (amount?.unit === "percent" && typeof amount.used === "number") return amount.used / 100;
  if (typeof amount?.remainingFraction === "number") return Math.max(0, 1 - amount.remainingFraction);
  return null;
}
