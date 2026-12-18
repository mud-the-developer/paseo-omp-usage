// Codex saved resets for the settings screen. It imports only quota-windows.mjs, so
// tests/omp-usage.test.mjs loads it without the Paseo SDK.
import { quotaWindows, uniqueReports } from "./quota-windows.mjs";

/**
 * @typedef {{ id?: string | null, status?: string | null, expiresAt?: string | null,
 *   usable?: boolean | null, remainingCount?: number | null, blocking?: string[] | null }} OmpResetCredit
 * @typedef {{
 *   provider: string,
 *   credentialId?: number | null,
 *   email?: string | null,
 *   accountId?: string | null,
 *   availableCount?: number | null,
 *   redeemableCount?: number | null,
 *   nextCreditId?: string | null,
 *   soonestExpiry?: string | null,
 *   unavailableReason?: string | null,
 *   error?: string | null,
 *   credits?: OmpResetCredit[] | null,
 * }} OmpResetAccount
 * @typedef {import("../shared/saved-resets").SavedResetRow} SavedResetRow
 * @typedef {{ generatedAt: number, accounts: OmpResetAccount[] }} Listing
 * @typedef {{ credentialId: number, availableCount: number, redeemableCount: number,
 *   creditId: string, expiresAt: string | null, generatedAt: number }} Offer
 * @typedef {{ outcome: "applied" | "failed" | "unknown", message: string }} SpendResult
 */

const OFFER_MS = 60_000;

/** OMP supplies ISO dates or timestamps. Date.parse alone rolls Feb 30 into March.
 * @param {string} text
 */
function expiryTime(text) {
  if (!/^\d{4}-\d{2}-\d{2}(?:T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d))?$/.test(text)) return NaN;
  const day = text.slice(0, 10);
  const at = Date.parse(day);
  return Number.isFinite(at) && new Date(at).toISOString().startsWith(day) ? Date.parse(text) : NaN;
}

/**
 * Match OMP's first tie and undated fallback. Never skip a bad offer to spend the next one.
 * Codex omits status on available credits. Undated credits are distinct from invalid dates.
 *
 * @param {OmpResetCredit[]} credits
 * @param {number} [now]
 * @returns {OmpResetCredit | undefined}
 */
export function selectCredit(credits, now = Date.now()) {
  let best;
  let bestExpiry = Number.POSITIVE_INFINITY;
  let undated;
  const ids = new Set();
  for (const credit of credits) {
    if (!credit.id?.trim() || credit.id.trim() !== credit.id || ids.has(credit.id)) return;
    ids.add(credit.id);
    if ((credit.status ?? "available") !== "available") continue;
    if (credit.expiresAt == null) {
      undated ??= credit;
      continue;
    }
    const expiry = expiryTime(credit.expiresAt);
    if (!Number.isFinite(expiry) || expiry <= now) return;
    if (expiry < bestExpiry) {
      best = credit;
      bestExpiry = expiry;
    }
  }
  return best ?? undated;
}

/** @param {OmpResetAccount} account @param {number} now @param {boolean} stale */
function offer(account, now, stale) {
  const { availableCount, redeemableCount, nextCreditId, soonestExpiry } = account;
  const credits = account.credits ?? [];
  const blocked = { spendable: false, creditId: null, expiresAt: null };
  const invalid = { ...blocked, state: "inconsistent", problem: "Saved reset details disagree. Refresh the list." };
  if (account.error != null) return { ...blocked, state: "error", problem: "Couldn't check saved resets. Refresh the list." };
  if (stale) return { ...blocked, state: "stale", problem: "This list is out of date. Refresh the list." };
  if (!Number.isSafeInteger(availableCount) || !Number.isSafeInteger(redeemableCount) ||
      redeemableCount < 0 || redeemableCount > availableCount) return invalid;
  let banked = 0;
  let usable = 0;
  for (const credit of credits) {
    if ((credit.status ?? "available") !== "available") {
      if (!["redeemed", "expired"].includes(credit.status) || credit.usable ||
          (credit.remainingCount != null && credit.remainingCount !== 0)) return invalid;
      continue;
    }
    const remaining = credit.remainingCount ?? 1;
    if (!Number.isSafeInteger(remaining) || remaining <= 0) return invalid;
    banked += remaining;
    if (credit.usable !== false && !credit.blocking?.length) usable += remaining;
  }
  if (banked !== availableCount || redeemableCount > usable) return invalid;
  if (!banked) {
    if (nextCreditId != null || soonestExpiry != null) return invalid;
    if (account.unavailableReason != null) return { ...blocked, state: "unavailable", problem: "Not usable right now." };
    return { ...blocked, state: "empty", problem: null };
  }
  const credit = selectCredit(credits, now);
  if (!credit || (nextCreditId != null && nextCreditId !== credit.id)) return invalid;
  const expiresAt = credit.expiresAt == null ? null : new Date(expiryTime(credit.expiresAt)).toISOString();
  if (soonestExpiry != null && (!expiresAt || expiryTime(soonestExpiry) !== Date.parse(expiresAt))) return invalid;
  if (!redeemableCount) return { ...blocked, state: "unavailable", problem: "Not usable right now." };
  if (account.unavailableReason != null || credit.usable === false || credit.blocking?.length) return invalid;
  return { state: "available", spendable: true, creditId: credit.id, expiresAt, problem: null };
}

/**
 * One row per Codex login of `omp usage reset --provider openai-codex --json`, with that
 * login's windows from `omp usage --json`. Spendable rows come first, the earliest expiry
 * first among them, then spendable rows whose expiry is unknown, then the rest.
 *
 * @param {Listing} listing
 * @param {import("./quota-windows.mjs").OmpReport[]} usageReports
 * @param {number} [now]
 * @returns {SavedResetRow[]}
 */
export function savedResetRows(listing, usageReports, now = Date.now()) {
  const reports = new Map(uniqueReports(usageReports)
    .filter((report) => report.provider === "openai-codex")
    .map((report) => [report.metadata?.credentialId, report]));
  const accounts = new Map();
  for (const account of listing.accounts) {
    if (account.provider !== "openai-codex" || !Number.isSafeInteger(account.credentialId) || account.credentialId <= 0) continue;
    const id = account.credentialId;
    accounts.set(id, accounts.has(id) ? { provider: account.provider, credentialId: id } : account);
  }
  const stale = !fresh(listing.generatedAt, now);
  const rows = Array.from(accounts, ([credentialId, account]) => {
    const report = reports.get(credentialId);
    const windows = report ? quotaWindows(report) : [];
    const details = offer(account, now, stale);
    return {
      credentialId,
      // OMP allows two Codex logins with one email; the screen shows credentialId beside it.
      label: account.email ?? account.accountId ?? "Codex login",
      ...details,
      availableCount: ["error", "inconsistent", "stale"].includes(details.state) ? null : account.availableCount,
      redeemableCount: details.spendable ? account.redeemableCount : null,
      usageState: !report ? "missing" : report.duplicate || windows.some((window) => window.conflict) ? "conflict" :
        windows.length ? "reported" : "empty",
      windows: windows.map(({ label, usedPct, resetsAt, invalidScope }) => ({
        label: invalidScope ? `${label} (Unknown tier)` : label, usedPct, resetsAt,
      })),
    };
  });
  const rank = (/** @type {SavedResetRow} */ row) => (row.spendable ? (row.expiresAt ? 0 : 1) : 2);
  return rows.sort(
    (a, b) =>
      rank(a) - rank(b) ||
      (a.expiresAt && b.expiresAt ? Date.parse(a.expiresAt) - Date.parse(b.expiresAt) : 0) ||
      a.credentialId - b.credentialId,
  );
}

/** @param {number} generatedAt @param {number} now */
function fresh(generatedAt, now) {
  return Number.isSafeInteger(generatedAt) && generatedAt > 0 && generatedAt <= now && now - generatedAt < OFFER_MS;
}

/** @param {Listing} listing @param {import("./quota-windows.mjs").OmpReport[]} reports @param {number} [now] */
export function resetList(listing, reports, now = Date.now()) {
  return { generatedAt: listing.generatedAt, serverNow: now, validUntil: listing.generatedAt + OFFER_MS, rows: savedResetRows(listing, reports, now) };
}

const CHECK_USAGE = "Check the usage before trying again.";

/**
 * OMP 19.4.3's `omp usage reset` messages for a nonzero exit, matched on the text after OMP's
 * `<login> (Codex): ` or `<login> [Codex]: ` prefix, with what to tell the user. "failed"
 * means OMP said nothing was spent. Uncertainty is checked first.
 *
 * @type {[RegExp, SpendResult["outcome"], string][]}
 */
const OMP_MESSAGES = [
  [/\b(couldn't confirm|reset was not confirmed)\b/i, "unknown", `OpenAI did not confirm whether the reset went through. ${CHECK_USAGE}`],
  [/^the reset offer changed — nothing was spent\b/i, "failed", "The saved resets changed just before the reset. Nothing was used. Refresh the list and try again."],
  [/^couldn't load this account's saved resets\b|^saved resets unavailable\b/i, "failed", "Couldn't check this login's saved resets with OpenAI. Nothing was used. Try again in a moment."],
  [/^nothing to reset right now\b/i, "failed", "There's nothing to reset on this login right now, so no saved reset was used."],
  [/^no saved resets (available to spend|usable right now)\b/i, "failed", "This login has no saved reset it can use right now. Nothing was used."],
  [/^that reset was already redeemed\b/i, "failed", "That reset was already used. Nothing more was used."],
  [/^could not authenticate this account\b|^this login stores no account id or email\b/i, "failed", "This login needs to sign in again: run /login in OMP. Nothing was used."],
  [/^a reset is already in progress\b/i, "failed", "A reset is already in progress for this login. Nothing more was used."],
  [/^another omp process spent a saved reset\b/i, "failed", `Another OMP session just used a reset in this ChatGPT workspace, so this one wasn't used. ${CHECK_USAGE}`],
  [/^another omp process started spending a saved reset\b/i, "failed", `Another reset was tried in this ChatGPT workspace less than a minute ago. This request didn't use a reset. ${CHECK_USAGE}`],
  [/^could not find the stored account\b|^no stored account matches\b/i, "failed", "OMP no longer has this login. Nothing was used. Refresh the list."],
];

/**
 * What a nonzero `omp usage reset` exit means. A message this does not know may have spent
 * the credit.
 *
 * @param {string} message
 * @returns {SpendResult}
 */
export function refusalOutcome(message) {
  // A later refusal cannot clear an earlier indeterminate response.
  const prefix = /\(Codex\): |\[Codex\]: /.exec(message);
  const text = /[\r\n\u2028\u2029]/.test(message) ? "" : prefix ? message.slice(prefix.index + prefix[0].length) : message;
  const known = OMP_MESSAGES.find(([pattern, outcome]) => pattern.test(outcome === "unknown" ? message : text));
  if (known) return { outcome: known[1], message: known[2] };
  return { outcome: "unknown", message: `OMP did not confirm the result. The reset may have gone through. ${CHECK_USAGE}` };
}

/** Minimum retention, not a deletion deadline: prune only on the next completion. */
const RESULT_KEPT_MS = 10 * 60_000;

/**
 * One spend at a time. `start` returns at once, because Paseo drops an RPC reply after 30
 * seconds while the handler keeps running; the client asks `status` until it is done.
 *
 * - `list()` resolves to the parsed `omp usage reset --provider openai-codex --json` output.
 * - `spend(credentialId)` resolves to `{ exitCode, stdout, stderr }` once
 *   `omp usage reset openai-codex/<id>` exits, and rejects when it could not run or finish.
 *
 * @param {{
 *   list: () => Promise<Listing>,
 *   spend: (credentialId: number) => Promise<{ exitCode: number, stdout: string, stderr: string }>,
 *   settled?: () => void,
 *   clock?: () => number,
 * }} deps
 */
export function createSpender({ list, spend, settled, clock = Date.now }) {
  /** @type {string | undefined} */
  let running;
  /** @type {Map<string, { result: SpendResult, at: number }>} */
  const results = new Map();

  /**
   * @param {Offer} input
   * @returns {Promise<SpendResult>}
   */
  async function run(input) {
    if (!fresh(input.generatedAt, clock())) {
      return { outcome: "failed", message: "This list is out of date. Nothing was used. Refresh the list." };
    }
    let listing;
    try {
      listing = await list();
    } catch {
      return { outcome: "failed", message: "Couldn't check the saved resets, so nothing was used. Try again in a moment." };
    }
    const now = clock();
    const row = savedResetRows(listing, [], now).find((candidate) => candidate.credentialId === input.credentialId);
    if (!fresh(listing.generatedAt, now)) {
      return { outcome: "failed", message: "The new list is out of date. Nothing was used. Refresh the list." };
    }
    if (listing.generatedAt < input.generatedAt ||
        !row?.spendable || row.creditId !== input.creditId || row.availableCount !== input.availableCount ||
        row.redeemableCount !== input.redeemableCount || row.expiresAt !== input.expiresAt) {
      return {
        outcome: "failed",
        message: "This login's saved resets changed after the list loaded, so nothing was used. Check the list and try again.",
      };
    }
    let exit;
    try {
      exit = await spend(input.credentialId);
    } catch {
      return {
        outcome: "unknown",
        message: `The reset didn't finish, so it may or may not have gone through. ${CHECK_USAGE}`,
      };
    }
    if (exit.exitCode === 0) return { outcome: "applied", message: `Reset used for ${row.label} (login #${row.credentialId}). Its Codex usage limits start over now.` };
    const message = exit.stderr.trim();
    if (message) return refusalOutcome(message);
    return { outcome: "unknown", message: `OMP stopped without saying why, so the reset may have gone through. ${CHECK_USAGE}` };
  }

  return {
    /**
     * @param {Offer} input
     * @returns {{ ok: true, operationId: string } | { ok: false, message: string }}
     */
    start(input) {
      if (running) return { ok: false, message: "Another reset is still in progress. Wait for it to finish." };
      const id = crypto.randomUUID();
      running = id;
      void run(input)
        .catch(
          () =>
            /** @type {SpendResult} */ ({ outcome: "unknown", message: `Something went wrong during the reset, so it may or may not have gone through. ${CHECK_USAGE}` }),
        )
        .then((result) => {
          const now = clock();
          for (const [key, kept] of results) if (now - kept.at > RESULT_KEPT_MS) results.delete(key);
          results.set(id, { result, at: now });
          running = undefined;
          settled?.();
        });
      return { ok: true, operationId: id };
    },
    /**
     * @param {string} operationId
     * @returns {{ state: "running" } | { state: "done", outcome: SpendResult["outcome"], message: string }}
     */
    status(operationId) {
      if (running === operationId) return { state: "running" };
      const kept = results.get(operationId);
      if (kept) return { state: "done", ...kept.result };
      return {
        state: "done",
        outcome: "unknown",
        message: `The result of this reset is no longer available, for example because the plugin restarted. ${CHECK_USAGE}`,
      };
    },
  };
}
