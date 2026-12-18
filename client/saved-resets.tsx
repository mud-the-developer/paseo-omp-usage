import { useCallback, useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Modal, SettingsAction, SettingsCard, SettingsRow, SettingsSection, useToast } from "@getpaseo/plugin/client/ui";
import { listSavedResets, spendSavedReset, spendStatus, type SavedResetRow, type UsageCheck } from "../shared/saved-resets";

type Listed =
  | { status: "loading" }
  | { status: "error"; message: string; usage?: UsageCheck }
  | { status: "ready"; rows: SavedResetRow[]; usage: UsageCheck; generatedAt: number; validUntil: number; serverOffset: number };
type Result = { outcome: "applied" | "failed" | "unknown"; message: string };

const POLL_MS = 2_000;
/** Longer than the server's listing (20 s) and spend (60 s) timeouts together. */
const GIVE_UP_MS = 120_000;
const UNKNOWN = "Lost contact with the daemon during the reset, so it may or may not have gone through. Check the usage before trying again.";
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "Dec 12 at 22:23 (in 7 days)" in this device's time zone. */
function when(iso: string, now: number): string {
  const at = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  const left = at.getTime() - now;
  const hours = Math.floor(left / 3_600_000);
  const days = Math.floor(hours / 24);
  const due =
    left <= 0 ? "already passed" : hours < 1 ? "in under an hour" : hours < 48 ? `in ${hours} hour${hours === 1 ? "" : "s"}` : `in ${days} days`;
  return `${MONTHS[at.getMonth()]} ${at.getDate()} at ${pad(at.getHours())}:${pad(at.getMinutes())} (${due})`;
}

function expiry(row: SavedResetRow, now: number): string {
  return row.expiresAt ? `Next one expires ${when(row.expiresAt, now)}` : "Expiry date unknown";
}

function checkHint(check: UsageCheck): string {
  const last = check.lastSuccessAt === null ? "No successful check yet" : `Last success: ${new Date(check.lastSuccessAt).toLocaleString()}`;
  const failure = check.available ? "" : `Usage unavailable at ${new Date(check.checkedAt).toLocaleString()} · `;
  return `${failure}${last} · Next check from ${new Date(check.nextCheckAt).toLocaleString()}`;
}

/** "7 days: 73% used · 5 hours: 10% used" */
function usage(row: SavedResetRow): string {
  if (row.usageState === "missing") return "Usage not received";
  if (row.usageState === "empty") return "No quota windows reported";
  const readings = row.windows.map((window) =>
    `${window.label}: ${window.usedPct === null ? "not reported" : `${window.usedPct}% used`}`,
  );
  if (row.usageState === "conflict") readings.push("Repeated or conflicting reports");
  return readings.join(" · ");
}

function login(row: SavedResetRow): string {
  return `Login #${row.credentialId}`;
}

function rowHint(row: SavedResetRow, now: number): string {
  const count = row.availableCount === null ? "Count unknown" : `${row.availableCount} saved reset${row.availableCount === 1 ? "" : "s"}`;
  return [login(row), count, row.spendable ? expiry(row, now) : row.problem, usage(row)].filter(Boolean).join(" · ");
}

type StartReply = { ok: true; operationId: string } | { ok: false; message: string };
/** `start` is the spend request; `operationId` is set once the daemon acknowledged it. */
type Pending = { label: string; deadline: number; start: Promise<StartReply>; operationId?: string };
/**
 * A spend still being followed, per host, recorded before the request is sent, so a reopened
 * screen follows the same request instead of sending another.
 */
const pendingSpends = new Map<string, Pending>();

export function SavedResets({ theme, host }: PluginSurfaceProps) {
  const list = useRpc(listSavedResets);
  const spend = useRpc(spendSavedReset);
  const status = useRpc(spendStatus);
  const toast = useToast();
  const [listed, setListed] = useState<Listed>({ status: "loading" });
  const [confirming, setConfirming] = useState<SavedResetRow | null>(null);
  const [pending, setPending] = useState<Pending | null>(() => pendingSpends.get(host.id) ?? null);
  const [result, setResult] = useState<Result | null>(null);
  const mounted = useRef(true);
  const request = useRef(0);
  const [now, setNow] = useState(Date.now);
  const spending = pending !== null;

  const load = useCallback(async (refresh = false) => {
    const id = ++request.current;
    setConfirming(null);
    setListed({ status: "loading" });
    try {
      const listing = await list({ refresh });
      if (!mounted.current || id !== request.current) return;
      if (!listing.ok) return setListed({ status: "error", ...listing });
      // Offer and credit deadlines use the daemon's clock, not the phone's.
      const serverOffset = listing.serverNow - Date.now();
      setNow(listing.serverNow);
      setListed({ status: "ready", ...listing, serverOffset });
    } catch {
      if (mounted.current && id === request.current) setListed({ status: "error", message: "Could not reach the OMP usage plugin." });
    }
  }, [list]);

  const finish = (outcome: Result) => {
    pendingSpends.delete(host.id);
    setPending(null);
    setConfirming(null);
    setResult(outcome);
    if (outcome.outcome === "applied") toast.show(outcome.message, { variant: "success" });
    else if (outcome.outcome === "failed") toast.error(outcome.message);
    else toast.show(outcome.message, { variant: "warning", durationMs: 10_000 });
    if (outcome.outcome === "applied") void load();
    else setListed({ status: "error", message: "Refresh to check current usage and saved resets before trying again." });
  };

  /**
   * Waits for the daemon to acknowledge the request, then asks for the result, at least once
   * and until the deadline. Stops quietly when the screen closes; a reopened screen resumes.
   */
  const follow = async (operation: Pending) => {
    let operationId = operation.operationId;
    if (!operationId) {
      let started: StartReply;
      try {
        started = await operation.start;
      } catch {
        if (mounted.current) finish({ outcome: "unknown", message: UNKNOWN });
        return;
      }
      if (!mounted.current) return;
      if (!started.ok) return finish({ outcome: "failed", message: started.message });
      operationId = operation.operationId = started.operationId;
    }
    for (;;) {
      await new Promise<void>((resolve) => setTimeout(resolve, POLL_MS));
      if (!mounted.current) return;
      try {
        const current = await status({ operationId });
        if (!mounted.current) return;
        if (current.state === "done") return finish({ outcome: current.outcome, message: current.message });
      } catch {
        // The daemon may be reconnecting; ask again until the deadline.
      }
      // A closed screen leaves the entry for the next one to read.
      if (!mounted.current) return;
      if (Date.now() >= operation.deadline) return finish({ outcome: "unknown", message: UNKNOWN });
    }
  };

  useEffect(() => {
    mounted.current = true;
    if (!pendingSpends.has(host.id)) void load();
    const operation = pendingSpends.get(host.id);
    if (operation) void follow(operation);
    return () => {
      mounted.current = false;
    };
  }, []);

  // Expire the visible offer locally, including an open dialog. Never poll for a new list.
  useEffect(() => {
    if (listed.status !== "ready" || spending) return;
    let deadline = listed.validUntil;
    for (const row of listed.rows) {
      if (!row.spendable || !row.expiresAt) continue;
      const at = Date.parse(row.expiresAt);
      if (at > now) deadline = Math.min(deadline, at);
    }
    if (deadline <= now) return;
    const serverTime = () => Date.now() + listed.serverOffset;
    const timer = setTimeout(() => setNow(serverTime()), Math.max(0, deadline - serverTime()));
    return () => clearTimeout(timer);
  }, [listed, now, spending]);

  const canUse = (row: SavedResetRow, at: number) => listed.status === "ready" && at < listed.validUntil &&
    row.spendable && (!row.expiresAt || Date.parse(row.expiresAt) > at);

  const confirm = () => {
    const row = confirming;
    if (listed.status !== "ready" || !row?.creditId || !row.availableCount || !row.redeemableCount ||
        spending || pendingSpends.has(host.id) || !canUse(row, Date.now() + listed.serverOffset)) return;
    const operation: Pending = {
      label: `${row.label} (${login(row)})`,
      deadline: Date.now() + GIVE_UP_MS,
      start: spend({
        credentialId: row.credentialId, creditId: row.creditId, availableCount: row.availableCount,
        redeemableCount: row.redeemableCount, expiresAt: row.expiresAt, generatedAt: listed.generatedAt,
      }),
    };
    pendingSpends.set(host.id, operation);
    setPending(operation);
    void follow(operation);
  };

  const text = { color: theme.colors.foreground };
  const muted = { color: theme.colors.foregroundMuted };
  const button = { paddingVertical: 10, paddingHorizontal: 16, borderRadius: 8, borderWidth: 1, borderColor: theme.colors.border };

  const resultRow = result ? <SettingsRow label={result.outcome === "applied" ? "Done" : result.outcome === "failed" ? "Not used" : "Result unknown"} hint={result.message} /> : null;
  if (listed.status === "loading") return <Text style={muted}>{pending ? `Using a saved reset… ${pending.label}` : "Checking saved resets…"}</Text>;
  if (listed.status === "error") {
    return (
      <SettingsSection title="Codex saved resets">
        <SettingsCard>
          {resultRow}
          {listed.usage ? <SettingsRow label="Usage check" hint={checkHint(listed.usage)} /> : null}
          <SettingsAction label={result ? "Check saved resets" : "Couldn't load saved resets"} hint={listed.message} actionLabel="Refresh" onPress={() => void load(true)} />
        </SettingsCard>
      </SettingsSection>
    );
  }
  const rows = listed.rows;
  const earliest = rows.find((row) => canUse(row, now) && row.expiresAt);
  const partial = rows.some((row) => row.state === "error" || row.state === "inconsistent" || row.state === "stale");
  const stale = now >= listed.validUntil;
  const disabled = spending || !confirming || !canUse(confirming, now);
  return (
    <>
      <SettingsSection
        title="Expiring soonest"
        info="A saved reset clears one Codex login's usage limits right away. Use the one that expires first so none go to waste."
      >
        <SettingsCard>
          {earliest ? (
            <SettingsAction
              label={earliest.label}
              hint={[login(earliest), expiry(earliest, now), usage(earliest), partial ? "Some logins couldn't be checked" : ""].filter(Boolean).join(" · ")}
              actionLabel="Use…"
              disabled={spending}
              onPress={() => setConfirming(earliest)}
            />
          ) : (
            stale ? (
              <SettingsRow label="Saved reset list out of date" hint="Refresh the list before using a reset." />
            ) : rows.some((row) => canUse(row, now)) ? (
              <SettingsRow label="No usable reset has a known expiry date." hint="You can still use one from a login below." />
            ) : (
              <SettingsRow label={partial ? "Some logins couldn't be checked." : "No saved reset can be used right now."} />
            )
          )}
          {pending ? <SettingsRow label="Using a saved reset…" hint={pending.label} /> : null}
          {resultRow}
          <SettingsRow label={listed.usage.available ? "Usage check" : "Usage unavailable"} hint={checkHint(listed.usage)} />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="All Codex logins" info="Sorted by when each login's next saved reset expires.">
        <SettingsCard>
          {rows.map((row) => (
            <SettingsAction
              key={row.credentialId}
              label={row.label}
              hint={rowHint(row, now)}
              error={row.spendable && !canUse(row, now) ? "Out of date. Refresh the list." : null}
              actionLabel="Use…"
              disabled={!canUse(row, now) || spending}
              onPress={() => setConfirming(row)}
            />
          ))}
          {!rows.length ? <SettingsRow label="OMP has no Codex login." hint="Sign in with /login in OMP." /> : null}
          <SettingsAction label="Refresh the list" actionLabel="Refresh" disabled={spending} onPress={() => void load(true)} />
        </SettingsCard>
      </SettingsSection>
      <Modal
        title="Use a saved reset?"
        open={confirming !== null}
        onOpenChange={(open) => {
          if (!open && !spending) setConfirming(null);
        }}
      >
        <Modal.Content>
          {confirming ? (
            <>
              <View style={{ gap: 4 }}>
                <Text style={[text, { fontWeight: "600" }]}>{confirming.label}</Text>
                <Text style={muted}>{login(confirming)}</Text>
              </View>
              <View style={{ gap: 4 }}>
                <Text style={text}>{expiry(confirming, now)}</Text>
                <Text style={text}>{usage(confirming)}</Text>
                <Text style={muted}>{checkHint(listed.usage)}</Text>
                {disabled && !spending ? <Text style={text}>This offer is out of date. Cancel and refresh the list.</Text> : null}
              </View>
              <Text style={muted}>
                This login's Codex usage limits start over right away. This can't be undone. OMP uses the login's reset that expires first.
              </Text>
              <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 12 }}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Cancel"
                  disabled={spending}
                  onPress={() => setConfirming(null)}
                  style={[button, { opacity: spending ? 0.5 : 1 }]}
                >
                  <Text style={text}>Cancel</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Use one saved reset"
                  disabled={disabled}
                  onPress={() => void confirm()}
                  style={[button, { backgroundColor: theme.colors.statusDanger, borderColor: theme.colors.statusDanger, opacity: disabled ? 0.6 : 1 }]}
                >
                  <Text style={{ color: theme.colors.accentForeground }}>{spending ? "Using…" : "Use reset"}</Text>
                </Pressable>
              </View>
            </>
          ) : null}
        </Modal.Content>
      </Modal>
    </>
  );
}
