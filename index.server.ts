import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { promisify } from "node:util";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  toneFromUsedPct,
  windowFromReportedDuration,
  type UsageAccount,
  type UsageReport,
  type UsageScope,
} from "@getpaseo/plugin/server/usage";
import { z } from "zod";
import { combinedWindows, quotaWindows, uniqueReports, withUniqueIds } from "./server/quota-windows.mjs";
import { createSpender, resetList } from "./server/saved-resets.mjs";
import { createUsageReader } from "./server/usage-reader.mjs";
import { listSavedResets, spendSavedReset, spendStatus, type UsageCheck } from "./shared/saved-resets";

const optionalNumber = z.number().nullish().catch(null);
const optionalText = z.string().nullish().catch(null);

const limitSchema = z.object({
  id: z.string(),
  label: z.string(),
  scope: z
    .object({ tier: z.string().nullish(), sharedGroup: optionalText, windowId: optionalText })
    .nullish().or(z.unknown().transform(() => ({ invalid: true }))),
  window: z
    .object({ durationMs: optionalNumber, resetsAt: optionalNumber, label: optionalText })
    .nullish().catch(null),
  amount: z
    .object({
      used: optionalNumber,
      limit: optionalNumber,
      usedFraction: optionalNumber,
      remainingFraction: optionalNumber,
      unit: optionalText,
    })
    .nullish().catch(null),
});
const reportSchema = z.object({
  provider: z.string(),
  limits: z.array(limitSchema),
  resetCredits: z.object({ availableCount: z.number().int().nonnegative().nullish().catch(null) }).nullish().catch(null),
  metadata: z
    .object({
      credentialId: z.number().int().positive().nullish().catch(null),
      accountId: optionalText,
      email: optionalText,
      planType: optionalText,
      subscriptionPlan: optionalText,
    })
    .nullish().catch(null),
});
const usageSchema = z.object({ reports: z.array(reportSchema) });
type OmpReport = z.infer<typeof reportSchema>;

const resetListingSchema = z.object({
  generatedAt: z.number().int().positive(),
  accounts: z.array(
    z.object({
      provider: z.string(),
      credentialId: z.number().int().positive().nullish().catch(null),
      email: optionalText,
      accountId: optionalText,
      availableCount: optionalNumber,
      redeemableCount: optionalNumber,
      nextCreditId: z.string().nullish().catch(""),
      soonestExpiry: z.string().nullish().catch(""),
      // Malformed restrictions must still prevent use, not become absent restrictions.
      unavailableReason: z.string().nullish().catch("invalid"),
      error: z.string().nullish().catch("invalid"),
      credits: z
        .array(z.object({
          id: z.string().nullish().catch(null),
          status: z.string().nullish().catch("invalid"),
          expiresAt: z.string().nullish().catch(""),
          usable: z.boolean().nullish().catch(false),
          remainingCount: z.number().nullish().catch(-1),
          blocking: z.array(z.string()).nullish(),
        }))
        // A malformed list is contradictory even if the reported count is zero.
        .nullish().catch([{ status: "invalid" }]),
    }),
  ),
});

const credentialId = z.number().int().positive();
const inputSchema = z.union([
  z.object({ credentialId }).strict(),
  // Every login of the source's provider taken together: the ones listed when the card was.
  z.object({
    all: z.literal(true),
    credentialIds: z.array(credentialId).min(2).refine((ids) => new Set(ids).size === ids.length),
  }).strict(),
]);

interface Source {
  id: string;
  label: string;
  /** A copy of the icon Paseo ships for this vendor, so the rows match its own. */
  icon: string;
  ompProvider: string;
  /** Paseo providers whose agents draw on these quotas. */
  providers: readonly string[];
  /**
   * False when Paseo's own "Oh My Pi" source (0.20) already lists each login the same way;
   * this one then adds only the total.
   */
  perLogin: boolean;
}
const sources: readonly Source[] = [
  {
    id: "omp-codex",
    label: "Codex (OMP)",
    icon: "icons/codex.svg",
    ompProvider: "openai-codex",
    providers: ["omp", "omp-lead"],
    perLogin: false,
  },
  {
    id: "omp-claude",
    label: "Claude (OMP)",
    icon: "icons/claude.svg",
    ompProvider: "anthropic",
    providers: ["omp", "omp-lead"],
    perLogin: false,
  },
  {
    id: "omp-antigravity",
    label: "Antigravity (OMP)",
    icon: "icons/antigravity.svg",
    ompProvider: "antigravity-acp-provider",
    // Paseo's Antigravity provider runs `agy` under the login the OMP provider is linked to.
    providers: ["omp", "omp-lead", "antigravity"],
    // Paseo's own source shows one window per model for a quota the models share; this one
    // shows each quota once.
    perLogin: true,
  },
];

const run = promisify(execFile);
const usage = createUsageReader(readOmpUsage);

/**
 * `omp usage --json` prints account emails, and Paseo logs a thrown error and shows its
 * message to clients. A failure is therefore replaced by an error that carries no output.
 * Extensions stay on: the Antigravity quota comes from one.
 */
async function readOmpUsage(): Promise<OmpReport[]> {
  let stdout: string;
  try {
    ({ stdout } = await run("omp", ["usage", "--json"], {
      cwd: homedir(),
      timeout: 15_000,
      maxBuffer: 16 * 1024 * 1024,
    }));
  } catch {
    throw new Error("OMP usage check failed");
  }
  try {
    return uniqueReports(usageSchema.parse(JSON.parse(stdout)).reports);
  } catch {
    throw new Error("omp usage printed output this plugin cannot read");
  }
}

/** Like `readOmpUsage`, a failure carries no command output. */
async function readResetListing() {
  let stdout: string;
  try {
    ({ stdout } = await run("omp", ["usage", "reset", "--provider", "openai-codex", "--json"], {
      cwd: homedir(),
      timeout: 20_000,
      maxBuffer: 16 * 1024 * 1024,
    }));
  } catch {
    throw new Error("OMP saved reset check failed");
  }
  try {
    return resetListingSchema.parse(JSON.parse(stdout));
  } catch {
    throw new Error("omp usage reset printed output this plugin cannot read");
  }
}

/** Resolves once `omp usage reset openai-codex/<id>` exits; rejects if it could not run or finish. */
async function spendReset(credentialId: number) {
  try {
    const { stdout, stderr } = await run("omp", ["usage", "reset", `openai-codex/${credentialId}`], {
      cwd: homedir(),
      env: { ...process.env, NO_COLOR: "1" },
      timeout: 60_000,
      maxBuffer: 1024 * 1024,
    });
    return { exitCode: 0, stdout, stderr };
  } catch (error) {
    const { code, killed, stdout, stderr } = error as {
      code?: unknown;
      killed?: boolean;
      stdout?: string;
      stderr?: string;
    };
    if (typeof code !== "number" || killed) throw new Error("omp usage reset did not finish");
    return { exitCode: code, stdout: stdout ?? "", stderr: stderr ?? "" };
  }
}

const spender = createSpender({
  list: readResetListing,
  spend: spendReset,
  // The next usage fetch reads the counts after the spend.
  settled: usage.invalidate,
});

function inScope(scope: UsageScope, source: Source): boolean {
  if (scope.kind === "global") return true;
  // omp-lead is the `extends: "omp"` provider that keeps Paseo orchestration tools.
  if (scope.provider !== "omp" && scope.provider !== "omp-lead") return source.providers.includes(scope.provider);
  // Like Paseo's own sources, an agent that has not reported a model matches nothing.
  return scope.model?.startsWith(`${source.ompProvider}/`) === true;
}

/** OMP's reports for the source's provider, one per login, in credential order. */
function loginReports(source: Source, reports: OmpReport[]) {
  return reports
    .filter((report) => {
      const credentialId = report.metadata?.credentialId;
      return report.provider === source.ompProvider && Number.isInteger(credentialId) && credentialId! > 0;
    })
    .sort((a, b) => a.metadata!.credentialId! - b.metadata!.credentialId!);
}

async function discover(scope: UsageScope, source: Source): Promise<UsageAccount[]> {
  if (!inScope(scope, source)) return [];
  const snapshot = await usage.get();
  if (!snapshot.available && !snapshot.lastSuccessAt) throw new Error(usageFailure(snapshot).error);
  const reports = loginReports(source, snapshot.reports);
  // No `provider` here: it would replace `source.providers` as Paseo's visibility hint.
  const accounts: UsageAccount[] = source.perLogin
    ? reports.map((report) => ({
        key: String(report.metadata!.credentialId),
        ...(report.metadata?.email ? { label: report.metadata.email } : {}),
        harness: "OMP",
        input: { credentialId: report.metadata!.credentialId! },
      }))
    : [];
  if (reports.length > 1) {
    accounts.push({
      key: "all",
      label: `All ${reports.length} logins`,
      harness: "OMP",
      input: { all: true, credentialIds: reports.map((report) => report.metadata!.credentialId!) },
    });
  }
  // Discovery already read quota data. A separate fetch is a fresh request from Paseo.
  for (const account of accounts) account.report = usageReport(account.input, source, snapshot);
  return accounts;
}

/** Paseo's usage list takes no buttons, so the detail names where the spend button is. */
function savedResetsDetail(source: Source, count: number | null | undefined) {
  return source.ompProvider === "openai-codex"
    ? [{ id: "saved_resets", label: "Saved resets", value: count == null ? "Count not reported" :
        count === 0 ? "0" : `${count} · check availability in the command center: "Use a Codex saved reset"` }]
    : [];
}

type Snapshot = UsageCheck & { reports: OmpReport[] };
const iso = (time: number) => new Date(time).toISOString();

function usageFailure(check: UsageCheck) {
  const last = check.lastSuccessAt === null ? "No successful check yet" : `Last successful check: ${iso(check.lastSuccessAt)}`;
  return {
    status: "error" as const,
    error: `Usage unavailable at ${iso(check.checkedAt)}. ${last}. Next check from ${iso(check.nextCheckAt)}.`,
    retryAt: iso(check.nextCheckAt),
  };
}

function readingDetails(snapshot: Snapshot, readings: { usedPct: number | null; conflict?: boolean; invalidScope?: boolean }[]) {
  const missing = readings.filter((reading) => reading.usedPct === null).length;
  return [
    { id: "checked", label: "Usage check", value: `Last success: ${iso(snapshot.checkedAt)}. Next check from ${iso(snapshot.nextCheckAt)}.` },
    ...(!readings.length || missing ? [{ id: "missing", label: "Usage availability",
      value: !readings.length ? "No quota windows reported." : `Usage not reported for ${missing} of ${readings.length} windows.` }] : []),
    ...(readings.some((reading) => reading.invalidScope) ? [{ id: "invalid-scope", label: "Unknown tier",
      value: "OMP reported invalid quota scope information. These windows are listed separately and excluded from the default summary.", tone: "warning" as const }] : []),
    ...(readings.some((reading) => reading.conflict) ? [{ id: "conflict", label: "Repeated or conflicting reports",
      value: "Each login counts once. Highest use wins; ties use the earliest known reset.", tone: "warning" as const }] : []),
  ];
}

function usageReport(input: unknown, source: Source, snapshot: Snapshot): UsageReport {
  if (!snapshot.available) return usageFailure(snapshot);
  const parsed = inputSchema.parse(input);
  if ("all" in parsed) return fetchTotal(source, parsed.credentialIds, snapshot);
  const report = snapshot.reports.find(
    (candidate) =>
      candidate.provider === source.ompProvider && candidate.metadata?.credentialId === parsed.credentialId,
  );
  if (!report) return { status: "error", error: "OMP no longer reports this login. Refresh the usage list." };
  const readings = quotaWindows(report);
  const planLabel = report.metadata?.planType ?? report.metadata?.subscriptionPlan;
  return {
    status: "available",
    observedAt: iso(snapshot.checkedAt),
    ...(planLabel ? { planLabel } : {}),
    windows: withUniqueIds(
      readings.map((window) =>
        paseoWindow({
          durationSeconds: window.durationSeconds,
          scope: window.scope,
          unknown: { id: "limit", label: window.label, shortLabel: "" },
          utilizationPct: window.usedPct,
          resetsAt: window.resetsAt,
          summary: window.summary,
          tone: toneFromUsedPct(window.usedPct),
        }),
      ),
    ),
    details: [
      ...readingDetails(snapshot, readings),
      ...(readings.some((reading) => !reading.summary)
        ? [{ id: "summary", label: "Summary", value: "Shows the first valid tier listed by OMP unless you pin other windows." }] : []),
      ...savedResetsDetail(source, report.resetCredits?.availableCount),
    ],
  };
}

/**
 * Paseo's window with a week named "7d", the way `omp usage` writes it: Paseo shortens a week
 * to "wk", which reads oddly beside "5h". Every other length keeps Paseo's name.
 */
function paseoWindow(input: Parameters<typeof windowFromReportedDuration>[0]) {
  const window = windowFromReportedDuration(input);
  if (input.durationSeconds !== 604800) return window;
  return { ...window, shortLabel: input.scope ? `${input.scope.label} 7d` : "7d" };
}

function fetchTotal(source: Source, credentialIds: number[], snapshot: Snapshot): UsageReport {
  const current = loginReports(source, snapshot.reports);
  const reports = credentialIds.map((id) => current.find((report) => report.metadata?.credentialId === id));
  // The card is labelled with the logins listed with it; a total of other logins would be mislabelled.
  if (reports.includes(undefined) || current.length !== credentialIds.length) {
    return { status: "error", error: "OMP's logins changed since this card was listed; refresh the usage list" };
  }
  const listed = reports as OmpReport[];
  const totals = combinedWindows(listed);
  const windows = withUniqueIds(
    totals.map((window) =>
      paseoWindow({
        durationSeconds: window.durationSeconds,
        scope: window.scope,
        unknown: { id: `limit-${window.windowKey}`, label: window.label, shortLabel: "" },
        utilizationPct: window.usedPct,
        resetsAt: window.resetsAt,
        summary: window.summary,
        tone: toneFromUsedPct(window.usedPct),
      }),
    ),
  );
  const partial = windows.flatMap((window, index) =>
    totals[index].logins < listed.length ? [`${window.label}: ${totals[index].logins || "not reported"}`] : [],
  );
  const savedResets = listed.reduce<number | null>((sum, report) => {
    const count = report.resetCredits?.availableCount;
    return sum == null || count == null ? null : sum + count;
  }, 0);
  return {
    status: "available",
    observedAt: iso(snapshot.checkedAt),
    windows,
    details: [
      ...readingDetails(snapshot, totals),
      {
        id: "combined",
        label: "How it adds up",
        value:
          `The average use of the ${listed.length} logins` +
          (partial.length ? `, or of those that report the window (${partial.join(", ")})` : "") +
          ". A reset time is when the first of them gets its quota back.",
      },
      ...savedResetsDetail(source, savedResets),
    ],
  };
}

export default function contribute(server: PluginServerContext) {
  for (const source of sources) {
    server.registerUsageSource({
      id: source.id,
      label: source.label,
      icon: source.icon,
      providers: source.providers,
      input: inputSchema,
      discover: (scope) => discover(scope, source),
      // Paseo does not tell fetch whether it was scheduled or user-initiated.
      fetch: async (input) => usageReport(input, source, await usage.get()),
    });
  }
  server.handle(listSavedResets, async ({ refresh }) => {
    const [listing, snapshot] = await Promise.all([readResetListing().catch(() => null), usage.get(refresh)]);
    const { reports, ...check } = snapshot;
    if (!listing) return { ok: false as const, message: "Couldn't check saved resets. Refresh the list.", usage: check };
    return { ok: true as const, ...resetList(listing, check.available ? reports : []), usage: check };
  });
  server.handle(spendSavedReset, (input) => spender.start(input));
  server.handle(spendStatus, ({ operationId }) => spender.status(operationId));
  return () => {};
}
