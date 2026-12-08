import assert from 'node:assert/strict';
import test from 'node:test';

import { combinedWindows, quotaWindows, withUniqueIds } from '../server/quota-windows.mjs';
import { createSpender, refusalOutcome, savedResetRows } from '../server/saved-resets.mjs';

test('a quota shared by several models becomes one window, summarized for the first tier', () => {
  const limit = (model, tier, windowId, durationMs, usedFraction, resetsAt) => ({
    id: `p:${tier}:${model}:${windowId}`,
    label: `${tier} ${windowId}`,
    scope: { tier, sharedGroup: `p:${tier}:${windowId}` },
    window: { durationMs, resetsAt },
    amount: { usedFraction, unit: 'percent' },
  });
  const report = {
    provider: 'antigravity-acp-provider',
    limits: [
      limit('neon', 'Gemini Models', '7d', 604800000, 0.7200000000000001, 1796735279000),
      limit('hydrogen', 'Gemini Models', '7d', 604800000, 0.7200000000000001, 1796735279000),
      limit('neon', 'Gemini Models', '5h', 18000000, 0, 1796267214000),
      limit('opus', 'Claude and GPT models', '7d', 604800000, 0, 0),
    ],
  };

  assert.deepEqual(quotaWindows(report), [
    {
      label: 'Gemini Models 7d',
      scope: { id: 'gemini-models', label: 'Gemini Models' },
      durationSeconds: 604800,
      usedPct: 72,
      resetsAt: '2026-12-08T13:07:59.000Z',
      summary: true,
    },
    {
      label: 'Gemini Models 5h',
      scope: { id: 'gemini-models', label: 'Gemini Models' },
      durationSeconds: 18000,
      usedPct: 0,
      resetsAt: '2026-12-03T03:06:54.000Z',
      summary: true,
    },
    {
      label: 'Claude and GPT models 7d',
      scope: { id: 'claude-and-gpt-models', label: 'Claude and GPT models' },
      durationSeconds: 604800,
      usedPct: 0,
      resetsAt: null,
      summary: false,
    },
  ]);
});

test('a limit without a tier or duration keeps a percent and drops any other unit', () => {
  const report = {
    provider: 'openai-codex',
    limits: [
      { id: 'openai-codex:primary', label: '7 days', amount: { used: 17, unit: 'percent' } },
      { id: 'openai-codex:spend', label: 'Spend cap', amount: { used: 50, unit: 'credits' } },
    ],
  };

  assert.deepEqual(quotaWindows(report), [
    { label: '7 days', durationSeconds: null, usedPct: 17, resetsAt: null, summary: true },
    { label: 'Spend cap', durationSeconds: null, usedPct: null, resetsAt: null, summary: true },
  ]);
});

test("Codex's empty second slot, which OMP calls \"1 hour\", is no window", () => {
  const report = {
    provider: 'openai-codex',
    limits: [
      { id: 'openai-codex:primary', label: '7 days', window: { durationMs: 604800000, resetsAt: 1797055640000 }, amount: { used: 45, unit: 'percent' } },
      { id: 'openai-codex:secondary', label: '1 hour', window: { durationMs: 0 }, amount: { used: 0, unit: 'percent' } },
    ],
  };

  assert.deepEqual(quotaWindows(report).map((window) => window.label), ['7 days']);
  assert.deepEqual(combinedWindows([report]).map((window) => window.label), ['7 days']);
});

test('all logins together average each login\'s highest use per window and keep a tier\'s own quota apart', () => {
  const limit = (id, label, durationMs, used, resetsAt, tier) => ({
    id,
    label,
    ...(tier ? { scope: { tier } } : {}),
    window: { durationMs, resetsAt },
    amount: { usedFraction: used, unit: 'percent' },
  });
  const claude = (used5h, used7d, usedFable, reset5h, reset7d) => ({
    provider: 'anthropic',
    limits: [
      limit('anthropic:5h', 'Claude 5 Hour', 18000000, used5h, reset5h),
      limit('anthropic:7d', 'Claude 7 Day', 604800000, used7d, reset7d),
      limit('anthropic:7d:fable', 'Claude 7 Day (Fable)', 604800000, usedFable, reset7d, 'fable'),
    ],
  });

  assert.deepEqual(
    combinedWindows([claude(0.14, 1, 0.95, 1796480999771, 1796497199771), claude(0.02, 0.85, 0.9, 1796497200000, 1796832000000)]),
    [
      { label: 'Claude 5 Hour', scope: { id: 'all', label: 'All' }, durationSeconds: 18000, windowKey: 'd-18000000', usedPct: 8, resetsAt: '2026-12-05T14:29:59.771Z', summary: true, logins: 2 },
      { label: 'Claude 7 Day', scope: { id: 'all', label: 'All' }, durationSeconds: 604800, windowKey: 'd-604800000', usedPct: 92.5, resetsAt: '2026-12-05T18:59:59.771Z', summary: true, logins: 2 },
      { label: 'Claude 7 Day (Fable)', scope: { id: 'all-fable', label: 'All · Fable' }, durationSeconds: 604800, windowKey: 'd-604800000', usedPct: 92.5, resetsAt: '2026-12-05T18:59:59.771Z', summary: true, logins: 2 },
    ],
  );

  // A Plus login's weekly window sits in the secondary slot; it joins the business logins' weekly one.
  const codex = (slots) => ({
    provider: 'openai-codex',
    limits: slots.map(([slot, durationMs, used]) => limit(`openai-codex:${slot}`, durationMs === 18000000 ? '5 hours' : '7 days', durationMs, used, 0)),
  });
  const weekly = combinedWindows([
    codex([['primary', 604800000, 0.45]]),
    codex([['primary', 604800000, 0.93]]),
    codex([['primary', 18000000, 0.5], ['secondary', 604800000, 0.12]]),
  ]);
  assert.deepEqual(
    weekly.map(({ label, usedPct, logins, resetsAt }) => ({ label, usedPct, logins, resetsAt })),
    [
      { label: '5 hours', usedPct: 50, logins: 1, resetsAt: null },
      { label: '7 days', usedPct: 50, logins: 3, resetsAt: null },
    ],
  );
});

test('all logins together follow OMP for a usage given another way and a window without a length', () => {
  const report = (amount, label) => ({
    provider: 'openai-codex',
    limits: [{ id: 'openai-codex:primary', label, scope: { windowId: 'chat' }, window: { label: 'Chat' }, amount }],
  });

  assert.deepEqual(
    combinedWindows([
      report({ used: 1, limit: 3, unit: 'credits' }, 'Chat (Ana)'),
      report({ remainingFraction: 0.5 }, 'Chat (Bo)'),
    ]).map(({ usedPct, logins }) => ({ usedPct, logins })),
    [{ usedPct: 41.7, logins: 2 }],
  );
});

test('a total window without a length keeps its key when another one comes or goes', () => {
  const slot = (slot, windowId, used) => ({ id: `openai-codex:${slot}`, label: windowId, scope: { windowId }, amount: { used, unit: 'percent' } });
  const keys = (limits) => combinedWindows([{ provider: 'openai-codex', limits }]).map(({ label, windowKey }) => [label, windowKey]);

  assert.deepEqual(keys([slot('primary', 'daily', 10), slot('secondary', 'monthly', 20)]), [['daily', 'daily'], ['monthly', 'monthly']]);
  assert.deepEqual(keys([slot('secondary', 'monthly', 20)]), [['monthly', 'monthly']]);
});

test('a zero-length slot with any use at all is kept', () => {
  const report = {
    provider: 'openai-codex',
    limits: [{ id: 'openai-codex:secondary', label: '1 hour', window: { durationMs: 0 }, amount: { usedFraction: 0.0004 } }],
  };

  assert.deepEqual(quotaWindows(report).map(({ usedPct }) => usedPct), [0]);
  assert.deepEqual(combinedWindows([report]).map(({ usedPct, logins }) => ({ usedPct, logins })), [{ usedPct: 0, logins: 1 }]);
});

test('windows that Paseo would name alike get distinct IDs', () => {
  const windows = [{ id: 'limit', n: 1 }, { id: 'weekly', n: 2 }, { id: 'limit', n: 3 }, { id: 'limit', n: 4 }];

  assert.deepEqual(withUniqueIds(windows), [
    { id: 'limit', n: 1 },
    { id: 'weekly', n: 2 },
    { id: 'limit-2', n: 3 },
    { id: 'limit-3', n: 4 },
  ]);
});

const credit = (id, expiresAt, status) => ({ id, expiresAt, ...(status ? { status } : {}) });
const account = (credentialId, credits, extra = {}) => ({
  provider: 'openai-codex',
  credentialId,
  email: `login${credentialId}@example.com`,
  availableCount: credits.length,
  redeemableCount: credits.length,
  credits,
  ...extra,
});

test('saved resets list the login whose reset OMP would spend first at the top', () => {
  const listing = {
    accounts: [
      account(4, [credit('c4b', '2026-12-26T06:05:26Z'), credit('c4a', '2026-12-12T22:23:51Z')]),
      account(12, [credit('c12', '2026-12-10T00:00:00Z', 'redeemed'), credit('c12b', '2026-12-26T05:56:54Z')]),
      account(13, [credit('c13', undefined)]),
      account(14, [], { availableCount: 0, redeemableCount: 0, error: 'Failed to load saved resets' }),
      account(15, [credit('c15', '2026-12-01T00:00:00Z')], { redeemableCount: 0, unavailableReason: 'not usable right now' }),
    ],
  };
  const reports = [
    {
      provider: 'openai-codex',
      metadata: { credentialId: 4 },
      limits: [{ id: 'p', label: '5 hours', window: { durationMs: 18000000, resetsAt: 0 }, amount: { usedFraction: 0.3 } }],
    },
  ];

  const rows = savedResetRows(listing, reports);

  assert.deepEqual(
    rows.map(({ credentialId, spendable, creditId, expiresAt, problem }) => ({ credentialId, spendable, creditId, expiresAt, problem })),
    [
      { credentialId: 4, spendable: true, creditId: 'c4a', expiresAt: '2026-12-12T22:23:51.000Z', problem: null },
      { credentialId: 12, spendable: true, creditId: 'c12b', expiresAt: '2026-12-26T05:56:54.000Z', problem: null },
      { credentialId: 13, spendable: true, creditId: 'c13', expiresAt: null, problem: null },
      { credentialId: 14, spendable: false, creditId: null, expiresAt: null, problem: 'Failed to load saved resets' },
      { credentialId: 15, spendable: false, creditId: 'c15', expiresAt: '2026-12-01T00:00:00.000Z', problem: 'not usable right now' },
    ],
  );
  assert.deepEqual(rows[0].windows, [{ label: '5 hours', usedPct: 30, resetsAt: null }]);
});

async function eventually(check, what) {
  for (let tries = 0; tries < 1000; tries += 1) {
    const value = check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert.fail(`timed out waiting for ${what}`);
}

const settle = (spender, operationId) =>
  eventually(() => {
    const status = spender.status(operationId);
    return status.state === 'done' && status;
  }, `spend ${operationId} to finish`);

test('a spend runs only when the login still offers the reset the dialog showed', async () => {
  const spent = [];
  const listing = { accounts: [account(4, [credit('c4a', '2026-12-12T22:23:51Z'), credit('c4b', '2026-12-26T06:05:26Z')])] };
  const spender = createSpender({
    list: async () => listing,
    spend: async (credentialId) => {
      spent.push(credentialId);
      return { exitCode: 0, stdout: 'Reset applied for login4@example.com (Codex) — your rate-limit window has been refreshed.\n', stderr: '' };
    },
  });

  const stale = spender.start({ credentialId: 4, creditId: 'c4b', availableCount: 2 });
  assert.equal((await settle(spender, stale.operationId)).outcome, 'failed');
  const counted = spender.start({ credentialId: 4, creditId: 'c4a', availableCount: 3 });
  assert.equal((await settle(spender, counted.operationId)).outcome, 'failed');
  assert.deepEqual(spent, []);

  const ok = spender.start({ credentialId: 4, creditId: 'c4a', availableCount: 2 });
  assert.deepEqual(await settle(spender, ok.operationId), {
    state: 'done',
    outcome: 'applied',
    message: 'Reset used for login4@example.com (login #4). Its Codex usage limits start over now.',
  });
  assert.deepEqual(spent, [4]);
  // A result stays readable after the next spend starts.
  spender.start({ credentialId: 4, creditId: 'c4b', availableCount: 2 });
  assert.equal(spender.status(ok.operationId).outcome, 'applied');
});

test('a spend reports OMP refusals, unconfirmed and unfinished runs, and a second spend while one runs', async () => {
  let release;
  const results = [
    () => ({ exitCode: 1, stdout: '', stderr: 'login4 (Codex): the reset offer changed — nothing was spent; reopen /usage reset.\n' }),
    () => ({ exitCode: 1, stdout: '', stderr: "login4 (Codex): couldn't confirm whether the reset applied — check /usage before trying again.\n" }),
    () => new Promise((_, reject) => { release = () => reject(new Error('killed')); }),
  ];
  let settledCount = 0;
  const spender = createSpender({
    list: async () => ({ accounts: [account(4, [credit('c4a', '2026-12-12T22:23:51Z')])] }),
    spend: async () => results.shift()(),
    settled: () => { settledCount += 1; },
  });
  const input = { credentialId: 4, creditId: 'c4a', availableCount: 1 };

  const refused = spender.start(input);
  assert.deepEqual(await settle(spender, refused.operationId), {
    state: 'done',
    outcome: 'failed',
    message: 'The saved resets changed just before the reset. Nothing was used. Refresh the list and try again.',
  });
  const unconfirmed = spender.start(input);
  assert.equal((await settle(spender, unconfirmed.operationId)).outcome, 'unknown');

  const hung = spender.start(input);
  assert.equal(hung.ok, true);
  assert.equal(spender.start(input).ok, false);
  await eventually(() => release, 'the spend command to start');
  release();
  assert.equal((await settle(spender, hung.operationId)).outcome, 'unknown');
  assert.equal(spender.status('forgotten').outcome, 'unknown');
  assert.equal(settledCount, 3);
});

test('only OMP messages that say nothing was spent count as a failed spend', () => {
  const outcome = (message) => refusalOutcome(message).outcome;
  assert.equal(outcome('a@example.com (Codex): the reset offer changed — nothing was spent; reopen /usage reset.'), 'failed');
  assert.equal(outcome('a@example.com [Codex]: no saved resets usable right now.'), 'failed');
  assert.equal(outcome('No stored account matches "openai-codex/9". List choices with `omp usage reset`.'), 'failed');
  assert.equal(
    outcome("a@example.com (Codex): couldn't confirm whether the reset applied — check /usage before trying again — a reset is already in progress."),
    'unknown',
  );
  assert.equal(outcome('a reset is already in progress (Codex): reset was not confirmed (http_500).'), 'unknown');
  assert.deepEqual(refusalOutcome('something OMP never printed before'), {
    outcome: 'unknown',
    message: 'OMP said: "something OMP never printed before" The reset may have gone through. Check the usage before trying again.',
  });
});
