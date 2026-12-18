// Reshapes one `omp usage --json` report. It imports nothing, so
// tests/omp-usage.test.mjs loads it without the Paseo SDK.

/**
 * @typedef {{
 *   id: string,
 *   label: string,
 *   scope?: { tier?: string | null, sharedGroup?: string | null, windowId?: string | null, invalid?: boolean } | null,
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
 *   duplicate?: boolean,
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
 *   conflict?: boolean,
 *   invalidScope?: boolean,
 * }} QuotaWindow
 */

/** Merge repeated reports only for the same provider and stored login, never by email.
 * @param {OmpReport[]} reports
 * @returns {OmpReport[]}
 */
export function uniqueReports(reports) {
  const byLogin = new Map();
  for (const report of reports) {
    const id = report.metadata?.credentialId;
    const key = Number.isSafeInteger(id) && id > 0 ? `${report.provider}:${id}` : report;
    const previous = byLogin.get(key);
    if (!previous) byLogin.set(key, report);
    else {
      // Don't mutate a report shared with another reader or sum duplicate inventories.
      byLogin.set(key, { ...previous, duplicate: true, limits: [...previous.limits, ...report.limits], resetCredits: null });
    }
  }
  return [...byLogin.values()];
}

/** @param {OmpReport} report */
function readings(report, combined) {
  const own = new Map();
  for (const limit of report.limits) {
    const duration = limit.window?.durationMs;
    const durationMs = Number.isSafeInteger(duration) && duration > 0 ? duration : null;
    const window = durationMs !== null ? `d:${durationMs}` : (limit.scope?.windowId?.trim() || limit.window?.label?.trim() || limit.label);
    const invalid = limit.scope?.invalid;
    const tier = invalid ? "Unknown tier" : combined ? meter(report.provider, limit) : limit.scope?.tier?.trim() || null;
    const group = limit.scope?.sharedGroup?.trim();
    const quota = invalid ? `unknown:${limit.id}` : combined ? null : group ? `group:${group}` : `limit:${limit.id}`;
    const key = JSON.stringify([tier, quota, durationMs, window]);
    const reset = limit.window?.resetsAt;
    const resetsAt = Number.isSafeInteger(reset) && reset > 0 && reset <= 8.64e15 ? reset : null;
    const fraction = usedFraction(limit.amount);
    // Only Codex's unused second slot is a placeholder. Other meters can report a genuine zero.
    if (report.provider === "openai-codex" && limit.id === "openai-codex:secondary" &&
        duration === 0 && resetsAt === null && !fraction) continue;
    const previous = own.get(key);
    const conflict = report.duplicate || (previous &&
      (previous.conflict || fraction !== previous.fraction || resetsAt !== previous.resetsAt));
    // A missing reading never beats zero. With equal usage prefer the earliest known reset.
    const order = previous && ((previous.fraction ?? -1) - (fraction ?? -1) ||
      (resetsAt ?? Infinity) - (previous.resetsAt ?? Infinity) || limit.label.localeCompare(previous.label));
    if (previous && order >= 0) {
      previous.conflict = conflict;
    } else {
      own.set(key, { fraction, resetsAt, label: limit.label, tier, durationMs, window, conflict, invalid });
    }
  }
  return own;
}

/**
 * One window per quota. OMP repeats a shared quota once for every model that draws on it.
 * Windows of the first valid tier OMP lists are marked for Paseo's summary.
 *
 * @param {OmpReport} report
 * @returns {QuotaWindow[]}
 */
export function quotaWindows(report) {
  const own = readings(report, false);
  let firstTier;
  const windows = [];
  for (const { label, tier, durationMs, fraction, resetsAt, conflict, invalid } of own.values()) {
    if (!invalid && firstTier === undefined) firstTier = tier;
    windows.push({
      label,
      ...(tier ? { scope: { id: slug(tier), label: tier } } : {}),
      durationSeconds: durationMs > 0 ? durationMs / 1000 : null,
      usedPct: fraction === null ? null : percent(fraction),
      resetsAt: resetsAt === null ? null : new Date(resetsAt).toISOString(),
      ...(conflict ? { conflict: true } : {}),
      ...(invalid ? { invalidScope: true } : {}),
      summary: !invalid && tier === firstTier,
    });
  }
  return windows;
}

/**
 * The windows of all of one provider's logins taken together, like the `capacity:` line of
 * `omp usage`. Logins' windows of the same length are one window; a tier keeps its own, since
 * it is a separate quota (Claude's Fable cap, an Antigravity model group). A login counts once
 * per window, with its highest use. The window shows the average over the logins that report
 * a value. The earliest known reset among those readings is the first recovery.
 *
 * @param {OmpReport[]} reports one provider's, one per login
 * @returns {(QuotaWindow & { scope: { id: string, label: string }, windowKey: string, logins: number })[]}
 */
export function combinedWindows(reports) {
  const buckets = new Map();
  for (const report of uniqueReports(reports)) {
    for (const [key, entry] of readings(report, true)) {
      const bucket = buckets.get(key) ?? { ...entry, total: 0, logins: 0, resetsAt: null };
      if (entry.conflict) bucket.conflict = true;
      if (entry.fraction !== null) {
        bucket.total += entry.fraction;
        bucket.logins += 1;
        if (entry.resetsAt !== null && (bucket.resetsAt === null || entry.resetsAt < bucket.resetsAt)) {
          bucket.resetsAt = entry.resetsAt;
        }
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
      usedPct: bucket.logins ? percent(bucket.total / bucket.logins) : null,
      ...(bucket.conflict ? { conflict: true } : {}),
      ...(bucket.invalid ? { invalidScope: true } : {}),
      resetsAt: bucket.resetsAt === null ? null : new Date(bucket.resetsAt).toISOString(),
      summary: !bucket.invalid,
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
  const reserved = new Set(windows.map(({ id }) => id));
  const count = new Map();
  return windows.map((window) => {
    let n = count.get(window.id) ?? 0;
    if (!n) {
      count.set(window.id, 1);
      return window;
    }
    let id;
    do id = `${window.id}-${++n}`; while (reserved.has(id));
    reserved.add(id);
    count.set(window.id, n);
    return { ...window, id };
  });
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
  if (!amount) return null;
  const { usedFraction, used, limit, remainingFraction } = amount;
  // Fractions must be shares. Absolute usage can legitimately exceed the allowance.
  if (Number.isFinite(used) && used >= 0 && Number.isFinite(limit) && limit > 0) {
    const ratio = used / limit;
    if (ratio > 1 || usedFraction == null) return Number.isFinite(ratio * 1000) ? ratio : null;
  }
  if (usedFraction != null) return Number.isFinite(usedFraction) && usedFraction >= 0 && usedFraction <= 1 ? usedFraction : null;
  if (amount.unit === "percent" && Number.isFinite(used) && used >= 0 && used <= 100) return used / 100;
  if (Number.isFinite(remainingFraction) && remainingFraction >= 0 && remainingFraction <= 1) return 1 - remainingFraction;
  return null;
}
