// Codex saved resets for the settings screen. It imports only quota-windows.mjs, so
// tests/omp-usage.test.mjs loads it without the Paseo SDK.
import { quotaWindows } from "./quota-windows.mjs";

/**
 * @typedef {{ id?: string | null, status?: string | null, expiresAt?: string | null }} OmpResetCredit
 * @typedef {{
 *   provider: string,
 *   credentialId?: number | null,
 *   email?: string | null,
 *   accountId?: string | null,
 *   availableCount?: number | null,
 *   redeemableCount?: number | null,
 *   unavailableReason?: string | null,
 *   error?: string | null,
 *   credits?: OmpResetCredit[] | null,
 * }} OmpResetAccount
 * @typedef {{
 *   credentialId: number,
 *   label: string,
 *   availableCount: number,
 *   spendable: boolean,
 *   creditId: string | null,
 *   expiresAt: string | null,
 *   problem: string | null,
 *   windows: { label: string, usedPct: number | null, resetsAt: string | null }[],
 * }} SavedResetRow
 * @typedef {{ outcome: "applied" | "failed" | "unknown", message: string }} SpendResult
 */

/**
 * The credit `omp usage reset openai-codex/<id>` spends: OMP's `pickSoonestExpiringCredit`.
 * A credit without a status counts as available; the earliest parseable expiry wins and the
 * first one wins a tie; an undated available credit comes after every dated one.
 *
 * @param {OmpResetCredit[]} credits
 * @returns {OmpResetCredit | undefined}
 */
export function selectCredit(credits) {
  let best;
  let bestExpiry = Number.POSITIVE_INFINITY;
  let undated;
  for (const credit of credits) {
    if ((credit.status ?? "available") !== "available") continue;
    const expiry = credit.expiresAt ? Date.parse(credit.expiresAt) : Number.NaN;
    if (Number.isNaN(expiry)) {
      undated ??= credit;
      continue;
    }
    if (expiry < bestExpiry) {
      best = credit;
      bestExpiry = expiry;
    }
  }
  return best ?? undated ?? credits[0];
}

/**
 * One row per Codex login of `omp usage reset --provider openai-codex --json`, with that
 * login's windows from `omp usage --json`. Spendable rows come first, the earliest expiry
 * first among them, then spendable rows whose expiry is unknown, then the rest.
 *
 * @param {{ accounts: OmpResetAccount[] }} listing
 * @param {import("./quota-windows.mjs").OmpReport[]} usageReports
 * @returns {SavedResetRow[]}
 */
export function savedResetRows(listing, usageReports) {
  const rows = listing.accounts
    .filter((account) => account.provider === "openai-codex" && Number.isInteger(account.credentialId) && account.credentialId > 0)
    .map((account) => {
      const credentialId = /** @type {number} */ (account.credentialId);
      const credit = selectCredit(account.credits ?? []);
      const expiry = credit?.expiresAt ? Date.parse(credit.expiresAt) : Number.NaN;
      const redeemable = account.redeemableCount ?? account.availableCount ?? 0;
      const report = usageReports.find(
        (candidate) => candidate.provider === "openai-codex" && candidate.metadata?.credentialId === credentialId,
      );
      return {
        credentialId,
        // OMP allows two Codex logins with one email; the screen shows credentialId beside it.
        label: account.email ?? account.accountId ?? "Codex login",
        availableCount: account.availableCount ?? 0,
        spendable: !account.error && redeemable > 0 && typeof credit?.id === "string" && credit.id.length > 0,
        creditId: typeof credit?.id === "string" && credit.id.length > 0 ? credit.id : null,
        expiresAt: Number.isNaN(expiry) ? null : new Date(expiry).toISOString(),
        problem: account.error ?? (redeemable > 0 ? null : (account.unavailableReason ?? null)),
        windows: report ? quotaWindows(report).map(({ label, usedPct, resetsAt }) => ({ label, usedPct, resetsAt })) : [],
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

const CHECK_USAGE = "Check the usage before trying again.";

/**
 * OMP 19.4.3's `omp usage reset` messages for a nonzero exit, matched on the text after OMP's
 * `<login> (Codex): ` or `<login> [Codex]: ` prefix, with what to tell the user. "failed"
 * means OMP said nothing was spent. Uncertainty is checked first.
 *
 * @type {[RegExp, SpendResult["outcome"], string][]}
 */
const OMP_MESSAGES = [
  [/^(couldn't confirm|reset was not confirmed)/i, "unknown", `OpenAI did not confirm whether the reset went through. ${CHECK_USAGE}`],
  [/^the reset offer changed — nothing was spent/i, "failed", "The saved resets changed just before the reset. Nothing was used. Refresh the list and try again."],
  [/^couldn't load this account's saved resets|^saved resets unavailable/i, "failed", "Couldn't check this login's saved resets with OpenAI. Nothing was used. Try again in a moment."],
  [/^nothing to reset right now/i, "failed", "There's nothing to reset on this login right now, so no saved reset was used."],
  [/^no saved resets (available to spend|usable right now)/i, "failed", "This login has no saved reset it can use right now. Nothing was used."],
  [/^that reset was already redeemed/i, "failed", "That reset was already used. Nothing more was used."],
  [/^could not authenticate this account|^this login stores no account id or email/i, "failed", "This login needs to sign in again: run /login in OMP. Nothing was used."],
  [/^a reset is already in progress/i, "failed", "A reset is already in progress for this login. Nothing more was used."],
  [/^another omp process spent a saved reset/i, "failed", `Another OMP session just used a reset in this ChatGPT workspace, so this one wasn't used. ${CHECK_USAGE}`],
  [/^another omp process started spending a saved reset/i, "failed", `Another reset was tried in this ChatGPT workspace less than a minute ago. This request didn't use a reset. ${CHECK_USAGE}`],
  [/^could not find the stored account|^no stored account matches/i, "failed", "OMP no longer has this login. Nothing was used. Refresh the list."],
];

/**
 * What a nonzero `omp usage reset` exit means. A message this does not know may have spent
 * the credit.
 *
 * @param {string} message
 * @returns {SpendResult}
 */
export function refusalOutcome(message) {
  const prefix = /\(Codex\): |\[Codex\]: /.exec(message);
  const text = prefix ? message.slice(prefix.index + prefix[0].length) : message;
  const known = OMP_MESSAGES.find(([pattern]) => pattern.test(text));
  if (known) return { outcome: known[1], message: known[2] };
  return { outcome: "unknown", message: `OMP said: "${text}" The reset may have gone through. ${CHECK_USAGE}` };
}

/** Longer than the client's two-minute polling window, so a late reader still gets its result. */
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
 *   list: () => Promise<{ accounts: OmpResetAccount[] }>,
 *   spend: (credentialId: number) => Promise<{ exitCode: number, stdout: string, stderr: string }>,
 *   settled?: () => void,
 * }} deps
 */
export function createSpender({ list, spend, settled }) {
  /** @type {string | undefined} */
  let running;
  /** @type {Map<string, { result: SpendResult, at: number }>} */
  const results = new Map();

  /**
   * @param {{ credentialId: number, creditId: string, availableCount: number }} input
   * @returns {Promise<SpendResult>}
   */
  async function run(input) {
    let listing;
    try {
      listing = await list();
    } catch {
      return { outcome: "failed", message: "Couldn't check the saved resets, so nothing was used. Try again in a moment." };
    }
    const row = savedResetRows(listing, []).find((candidate) => candidate.credentialId === input.credentialId);
    if (!row?.spendable || row.creditId !== input.creditId || row.availableCount !== input.availableCount) {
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
    const message = exit.stderr
      .split("\n")
      .map((part) => part.trim())
      .filter(Boolean)
      .at(-1);
    if (message) return refusalOutcome(message);
    return { outcome: "unknown", message: `OMP stopped without saying why, so the reset may have gone through. ${CHECK_USAGE}` };
  }

  return {
    /**
     * @param {{ credentialId: number, creditId: string, availableCount: number }} input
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
          const now = Date.now();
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
