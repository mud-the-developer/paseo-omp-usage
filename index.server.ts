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
import { combinedWindows, quotaWindows, withUniqueIds } from "./server/quota-windows.mjs";
import { createSpender, savedResetRows } from "./server/saved-resets.mjs";
import { listSavedResets, spendSavedReset, spendStatus } from "./shared/saved-resets";

const limitSchema = z.object({
  id: z.string(),
  label: z.string(),
  scope: z
    .object({ tier: z.string().nullish(), sharedGroup: z.string().nullish(), windowId: z.string().nullish() })
    .nullish(),
  window: z
    .object({ durationMs: z.number().nullish(), resetsAt: z.number().nullish(), label: z.string().nullish() })
    .nullish(),
  amount: z
    .object({
      used: z.number().nullish(),
      limit: z.number().nullish(),
      usedFraction: z.number().nullish(),
      remainingFraction: z.number().nullish(),
      unit: z.string().nullish(),
    })
    .nullish(),
});
const reportSchema = z.object({
  provider: z.string(),
  limits: z.array(limitSchema),
  resetCredits: z.object({ availableCount: z.number().nullish() }).nullish(),
  metadata: z
    .object({
      credentialId: z.number().nullish(),
      accountId: z.string().nullish(),
      email: z.string().nullish(),
      planType: z.string().nullish(),
      subscriptionPlan: z.string().nullish(),
    })
    .nullish(),
});
const usageSchema = z.object({ reports: z.array(reportSchema) });
type OmpReport = z.infer<typeof reportSchema>;

const resetListingSchema = z.object({
  accounts: z.array(
    z.object({
      provider: z.string(),
      credentialId: z.number().nullish(),
      email: z.string().nullish(),
      accountId: z.string().nullish(),
      availableCount: z.number().nullish(),
      redeemableCount: z.number().nullish(),
      unavailableReason: z.string().nullish(),
      error: z.string().nullish(),
      credits: z
        .array(z.object({ id: z.string().nullish(), status: z.string().nullish(), expiresAt: z.string().nullish() }))
        .nullish(),
    }),
  ),
});

const credentialId = z.number().int().positive();
const inputSchema = z.union([
  z.object({ credentialId }).strict(),
  // Every login of the source's provider taken together: the ones listed when the card was.
  z.object({ all: z.literal(true), credentialIds: z.array(credentialId).min(2) }).strict(),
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
    providers: ["omp"],
    perLogin: false,
  },
  {
    id: "omp-claude",
    label: "Claude (OMP)",
    icon: "icons/claude.svg",
    ompProvider: "anthropic",
    providers: ["omp"],
    perLogin: false,
  },
  {
    id: "omp-antigravity",
    label: "Antigravity (OMP)",
    icon: "icons/antigravity.svg",
    ompProvider: "antigravity-acp-provider",
    // Paseo's Antigravity provider runs `agy` under the login the OMP provider is linked to.
    providers: ["omp", "antigravity"],
    // Paseo's own source shows one window per model for a quota the models share; this one
    // shows each quota once.
    perLogin: true,
  },
];

const run = promisify(execFile);
const REUSE_MS = 60_000;
let last: { settledAt?: number; reports: Promise<OmpReport[]> } | undefined;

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
  } catch (error) {
    const { code, signal, killed } = error as { code?: unknown; signal?: unknown; killed?: unknown };
    throw new Error(`omp usage failed (${killed ? "timed out" : (signal ?? code ?? "unknown")})`);
  }
  try {
    return usageSchema.parse(JSON.parse(stdout)).reports;
  } catch {
    throw new Error("omp usage printed output this plugin cannot read");
  }
}

/**
 * Discovery and every account's fetch share one `omp usage` run, and its result, a failure
 * included, is reused for a minute. OMP asks each vendor with its own logins, so this
 * plugin reads no credential.
 */
function ompReports(): Promise<OmpReport[]> {
  if (last && (last.settledAt === undefined || Date.now() - last.settledAt < REUSE_MS)) return last.reports;
  const entry: NonNullable<typeof last> = { reports: readOmpUsage() };
  const settle = () => {
    entry.settledAt = Date.now();
  };
  entry.reports.then(settle, settle);
  last = entry;
  return entry.reports;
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
  } catch (error) {
    const { code, signal, killed } = error as { code?: unknown; signal?: unknown; killed?: unknown };
    throw new Error(`omp usage reset failed (${killed ? "timed out" : (signal ?? code ?? "unknown")})`);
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
  settled: () => {
    last = undefined;
  },
});

function inScope(scope: UsageScope, source: Source): boolean {
  if (scope.kind === "global") return true;
  if (scope.provider !== "omp") return source.providers.includes(scope.provider);
  // Like Paseo's own sources, an agent that has not reported a model matches nothing.
  return scope.model?.startsWith(`${source.ompProvider}/`) === true;
}

/** OMP's reports for the source's provider, one per login, in credential order. */
async function loginReports(source: Source) {
  return (await ompReports())
    .filter((report) => {
      const credentialId = report.metadata?.credentialId;
      return report.provider === source.ompProvider && Number.isInteger(credentialId) && credentialId! > 0;
    })
    .sort((a, b) => a.metadata!.credentialId! - b.metadata!.credentialId!);
}

async function discover(scope: UsageScope, source: Source): Promise<UsageAccount[]> {
  if (!inScope(scope, source)) return [];
  const reports = await loginReports(source);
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
  return accounts;
}

/** Paseo's usage list takes no buttons, so the detail names where the spend button is. */
function savedResetsDetail(source: Source, count: number | null | undefined) {
  return source.ompProvider === "openai-codex" && count
    ? [{ id: "saved_resets", label: "Saved resets", value: `${count} · use one from the command center: "Use a Codex saved reset"` }]
    : [];
}

async function fetchUsage(input: unknown, source: Source): Promise<UsageReport> {
  const parsed = inputSchema.parse(input);
  if ("all" in parsed) return fetchTotal(source, parsed.credentialIds);
  const report = (await ompReports()).find(
    (candidate) =>
      candidate.provider === source.ompProvider && candidate.metadata?.credentialId === parsed.credentialId,
  );
  if (!report) throw new Error("OMP no longer reports this login");
  const planLabel = report.metadata?.planType ?? report.metadata?.subscriptionPlan;
  return {
    status: "available",
    ...(planLabel ? { planLabel } : {}),
    windows: withUniqueIds(
      quotaWindows(report).map((window) =>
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
    details: savedResetsDetail(source, report.resetCredits?.availableCount),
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

async function fetchTotal(source: Source, credentialIds: number[]): Promise<UsageReport> {
  const current = await loginReports(source);
  const reports = credentialIds.map((id) => current.find((report) => report.metadata?.credentialId === id));
  // The card is labelled with the logins listed with it; a total of other logins would be mislabelled.
  if (reports.includes(undefined) || current.length !== credentialIds.length) {
    throw new Error("OMP's logins changed since this card was listed; refresh the usage list");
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
        summary: true,
        tone: toneFromUsedPct(window.usedPct),
      }),
    ),
  );
  const partial = windows.flatMap((window, index) =>
    totals[index].logins < listed.length ? [`${window.label}: ${totals[index].logins}`] : [],
  );
  const savedResets = listed.reduce((sum, report) => sum + (report.resetCredits?.availableCount ?? 0), 0);
  return {
    status: "available",
    windows,
    details: [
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
      fetch: (input) => fetchUsage(input, source),
    });
  }
  server.handle(listSavedResets, async () => {
    try {
      const [listing, reports] = await Promise.all([readResetListing(), ompReports().catch(() => [])]);
      return { ok: true as const, rows: savedResetRows(listing, reports) };
    } catch (error) {
      return { ok: false as const, message: (error as Error).message };
    }
  });
  server.handle(spendSavedReset, (input) => spender.start(input));
  server.handle(spendStatus, ({ operationId }) => spender.status(operationId));
  return () => {};
}
