import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const savedResetRow = z.object({
  credentialId: z.number().int().positive(),
  label: z.string(),
  availableCount: z.number().int().nonnegative().nullable(),
  redeemableCount: z.number().int().positive().nullable(),
  state: z.enum(["available", "empty", "unavailable", "inconsistent", "stale", "error"]),
  usageState: z.enum(["missing", "empty", "reported", "conflict"]),
  spendable: z.boolean(),
  /** The credit OMP would spend now; the spend is refused if it changed. */
  creditId: z.string().nullable(),
  expiresAt: z.string().nullable(),
  problem: z.string().nullable(),
  windows: z.array(z.object({ label: z.string(), usedPct: z.number().nullable(), resetsAt: z.string().nullable() })),
});
export type SavedResetRow = z.infer<typeof savedResetRow>;

const usageCheck = z.object({
  available: z.boolean(),
  checkedAt: z.number(),
  lastSuccessAt: z.number().nullable(),
  nextCheckAt: z.number(),
});
export type UsageCheck = z.infer<typeof usageCheck>;

export const listSavedResets = defineRpc({
  name: "saved-resets.list",
  input: z.object({ refresh: z.boolean() }).strict(),
  output: z.discriminatedUnion("ok", [
    z.object({
      ok: z.literal(true),
      generatedAt: z.number(),
      serverNow: z.number(),
      validUntil: z.number(),
      rows: z.array(savedResetRow),
      usage: usageCheck,
    }),
    z.object({ ok: z.literal(false), message: z.string(), usage: usageCheck }),
  ]),
});

export const spendSavedReset = defineRpc({
  name: "saved-resets.spend",
  input: z
    .object({
      credentialId: z.number().int().positive(),
      creditId: z.string().min(1),
      availableCount: z.number().int().positive(),
      redeemableCount: z.number().int().positive(),
      expiresAt: z.string().nullable(),
      generatedAt: z.number().int().positive(),
    })
    .strict(),
  output: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), operationId: z.string() }),
    z.object({ ok: z.literal(false), message: z.string() }),
  ]),
});

export const spendStatus = defineRpc({
  name: "saved-resets.status",
  input: z.object({ operationId: z.string() }).strict(),
  output: z.discriminatedUnion("state", [
    z.object({ state: z.literal("running") }),
    z.object({
      state: z.literal("done"),
      outcome: z.enum(["applied", "failed", "unknown"]),
      message: z.string(),
    }),
  ]),
});
