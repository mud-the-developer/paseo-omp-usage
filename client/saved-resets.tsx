import { useCallback, useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Modal, SettingsAction, SettingsCard, SettingsRow, SettingsSection, useToast } from "@getpaseo/plugin/client/ui";
import { listSavedResets, spendSavedReset, spendStatus, type SavedResetRow } from "../shared/saved-resets";

type Listed = { status: "loading" } | { status: "error"; message: string } | { status: "ready"; rows: SavedResetRow[] };
type Result = { outcome: "applied" | "failed" | "unknown"; message: string };

const POLL_MS = 2_000;
/** Longer than the server's listing (20 s) and spend (60 s) timeouts together. */
const GIVE_UP_MS = 120_000;
const UNKNOWN = "Lost contact with the daemon during the reset, so it may or may not have gone through. Check the usage before trying again.";
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "Dec 12 at 22:23 (in 7 days)" in this device's time zone. */
function when(iso: string): string {
  const at = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  const left = at.getTime() - Date.now();
  const hours = Math.floor(left / 3_600_000);
  const days = Math.floor(hours / 24);
  const due =
    left <= 0 ? "already passed" : hours < 1 ? "in under an hour" : hours < 48 ? `in ${hours} hour${hours === 1 ? "" : "s"}` : `in ${days} days`;
  return `${MONTHS[at.getMonth()]} ${at.getDate()} at ${pad(at.getHours())}:${pad(at.getMinutes())} (${due})`;
}

function expiry(row: SavedResetRow): string {
  return row.expiresAt ? `Next one expires ${when(row.expiresAt)}` : "Expiry date unknown";
}

/** "7 days: 73% used · 5 hours: 10% used" */
function usage(row: SavedResetRow): string {
  return row.windows
    .filter((window) => window.usedPct !== null)
    .map((window) => `${window.label}: ${window.usedPct}% used`)
    .join(" · ");
}

function login(row: SavedResetRow): string {
  return `Login #${row.credentialId}`;
}

function rowHint(row: SavedResetRow): string {
  if (row.problem && !row.spendable) return `${login(row)} · ${row.problem}`;
  const count = `${row.availableCount} saved reset${row.availableCount === 1 ? "" : "s"}`;
  return [login(row), count, expiry(row), usage(row)].filter(Boolean).join(" · ");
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
  const spending = pending !== null;

  const load = useCallback(async () => {
    setListed({ status: "loading" });
    try {
      const listing = await list({});
      if (!mounted.current) return;
      setListed(listing.ok ? { status: "ready", rows: listing.rows } : { status: "error", message: listing.message });
    } catch {
      if (mounted.current) setListed({ status: "error", message: "Could not reach the OMP usage plugin." });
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
    void load();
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
    void load();
    const operation = pendingSpends.get(host.id);
    if (operation) void follow(operation);
    return () => {
      mounted.current = false;
    };
  }, []);

  const confirm = () => {
    const row = confirming;
    if (!row?.creditId || spending) return;
    const operation: Pending = {
      label: `${row.label} (${login(row)})`,
      deadline: Date.now() + GIVE_UP_MS,
      start: spend({ credentialId: row.credentialId, creditId: row.creditId, availableCount: row.availableCount }),
    };
    pendingSpends.set(host.id, operation);
    setPending(operation);
    void follow(operation);
  };

  const text = { color: theme.colors.foreground };
  const muted = { color: theme.colors.foregroundMuted };
  const button = { paddingVertical: 10, paddingHorizontal: 16, borderRadius: 8, borderWidth: 1, borderColor: theme.colors.border };

  if (listed.status === "loading") return <Text style={muted}>Checking saved resets…</Text>;
  if (listed.status === "error") {
    return (
      <SettingsSection title="Codex saved resets">
        <SettingsCard>
          <SettingsAction label="Couldn't load saved resets" hint={listed.message} actionLabel="Try again" onPress={() => void load()} />
        </SettingsCard>
      </SettingsSection>
    );
  }
  const rows = listed.rows;
  const earliest = rows.find((row) => row.spendable && row.expiresAt);
  const partial = rows.some((row) => row.problem && row.availableCount === 0);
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
              hint={[login(earliest), expiry(earliest), usage(earliest), partial ? "Some logins couldn't be checked" : ""].filter(Boolean).join(" · ")}
              actionLabel="Use…"
              disabled={spending}
              onPress={() => setConfirming(earliest)}
            />
          ) : (
            rows.some((row) => row.spendable) ? (
              <SettingsRow label="No usable reset has a known expiry date." hint="You can still use one from a login below." />
            ) : (
              <SettingsRow label="No saved reset can be used right now." />
            )
          )}
          {pending ? <SettingsRow label="Using a saved reset…" hint={pending.label} /> : null}
          {result ? <SettingsRow label={result.outcome === "applied" ? "Done" : result.outcome === "failed" ? "Not used" : "Result unknown"} hint={result.message} /> : null}
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="All Codex logins" info="Sorted by when each login's next saved reset expires.">
        <SettingsCard>
          {rows.map((row) => (
            <SettingsAction
              key={row.credentialId}
              label={row.label}
              hint={rowHint(row)}
              error={row.problem && !row.spendable ? "Not available right now" : null}
              actionLabel="Use…"
              disabled={!row.spendable || spending}
              onPress={() => setConfirming(row)}
            />
          ))}
          {!rows.length ? <SettingsRow label="OMP has no Codex login." hint="Sign in with /login in OMP." /> : null}
          <SettingsAction label="Refresh the list" actionLabel="Refresh" disabled={spending} onPress={() => void load()} />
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
                <Text style={text}>{expiry(confirming)}</Text>
                {usage(confirming) ? <Text style={text}>Now: {usage(confirming)}</Text> : null}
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
                  disabled={spending}
                  onPress={() => void confirm()}
                  style={[button, { backgroundColor: theme.colors.statusDanger, borderColor: theme.colors.statusDanger, opacity: spending ? 0.6 : 1 }]}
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
