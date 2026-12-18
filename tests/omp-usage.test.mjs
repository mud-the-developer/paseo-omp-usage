import assert from 'node:assert/strict';
import test from 'node:test';

import { combinedWindows, quotaWindows, withUniqueIds } from '../server/quota-windows.mjs';
import { createSpender, refusalOutcome, savedResetRows, resetList } from '../server/saved-resets.mjs';
import { createUsageReader } from '../server/usage-reader.mjs';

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

test('an unknown scope never rolls a separate meter into the ordinary total', () => {
  const base = { id: 'base', label: 'Main', window: { durationMs: 1000 }, amount: { usedFraction: 0.1 } };
  const extra = { ...base, id: 'second', label: 'Extra', scope: { invalid: true }, amount: { usedFraction: 0.7 } };
  const report = { provider: 'anthropic', limits: [extra, base] };
  for (const readings of [quotaWindows(report), combinedWindows([report])]) {
    assert.deepEqual(readings.map(row => [row.label, row.usedPct, !!row.invalidScope, !!row.conflict, row.summary]).sort(),
      [['Extra', 70, true, false, false], ['Main', 10, false, false, true]]);
  }
});

test('genuine zero and unreported meters survive filtering of the empty Codex secondary slot', () => {
  const slot = { label: 'day', window: { durationMs: 0, resetsAt: 9e15 }, amount: { usedFraction: 0 } };
  const report = { provider: 'openai-codex', limits: [
    { ...slot, id: 'openai-codex:secondary' },
    { ...slot, id: 'openai-codex:primary' },
    { ...slot, id: 'openai-codex:extra', label: 'extra', amount: null },
  ] };
  for (const result of [quotaWindows(report), combinedWindows([report])]) {
    assert.deepEqual(result.map(w => [w.label, w.usedPct]), [['day', 0], ['extra', null]]);
  }
  assert.equal(quotaWindows({ ...report, provider: 'anthropic' }).length, 3);
});

test('group identifiers cannot hide other meters and blank aliases retain the original period', () => {
  const limits = ['day', 'week', 'month'].map((label, i) => ({
    id: String(i), label, amount: { usedFraction: i / 10 },
    scope: { sharedGroup: i === 0 ? '1' : ' ', windowId: '' }, window: { label },
  }));
  const report = { provider: 'anthropic', limits };
  assert.deepEqual(combinedWindows([report]).map(w => w.label), ['day', 'week', 'month']);
  for (const limit of limits) limit.window.label = 'same';
  assert.deepEqual(quotaWindows(report).map(w => w.usedPct), [0, 10, 20]);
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

test('shared windows keep separate periods and choose the same highest reading and tie reset in both views', () => {
  const shared = (id, durationMs, usedFraction, resetsAt) => ({
    id, label: id, scope: { tier: 'Models', sharedGroup: 'pool' }, window: { durationMs, resetsAt }, amount: { usedFraction },
  });
  const limits = [
    shared('lower', 3600000, 0, 1000), shared('late', 3600000, .6, 4000),
    shared('early', 3600000, .6, 3000), shared('unknown', 3600000, .6, 0),
    shared('week', 604800000, .2, 5000),
  ];
  for (const ordered of [limits, [...limits].reverse()]) {
    const report = { provider: 'antigravity-acp-provider', limits: ordered };
    for (const windows of [quotaWindows(report), combinedWindows([report])]) {
      assert.deepEqual(windows.sort((a, b) => a.durationSeconds - b.durationSeconds)
        .map(({ label, usedPct, resetsAt, conflict }) => [label, usedPct, resetsAt, conflict]), [
        ['early', 60, '1970-01-01T00:00:03.000Z', true],
        ['week', 20, '1970-01-01T00:00:05.000Z', undefined],
      ]);
    }
  }
});

test('only distinct login IDs with a reading count; unknown usage is not zero or an absent window', () => {
  const report = (credentialId, usedFraction) => ({
    provider: 'anthropic', metadata: { credentialId, email: 'same@example.com' },
    limits: [{ id: 'weekly', label: 'Weekly', amount: { usedFraction } }],
  });
  const low = report(1, .4);
  const [weekly] = combinedWindows([low, report(1, .8), report(2, 0), report(3, null)]);
  assert.deepEqual([weekly.usedPct, weekly.logins, weekly.conflict], [40, 2, true]);
  const [missing] = combinedWindows([report(1, null), report(2, null)]);
  assert.deepEqual([missing.label, missing.usedPct, missing.logins], ['Weekly', null, 0]);
});

test('invalid dates and fractions stay local; absolute overage survives', () => {
  const amounts = [{ used: 12, limit: 10 }, { usedFraction: -.1 }, { remainingFraction: -.2 },
    { remainingFraction: 1.2 }, { usedFraction: 1.1 }, { unit: 'percent', used: -1 },
    { unit: 'percent', used: 105 }, { usedFraction: 0 }, { usedFraction: 1 }];
  const report = { provider: 'anthropic', limits: amounts.map((amount, index) => ({
    id: String(index), label: String(index), window: { durationMs: (index + 1) * 1000, resetsAt: index ? 1e16 : 1000 }, amount,
  })) };
  for (const windows of [quotaWindows(report), combinedWindows([report])]) {
    assert.deepEqual(windows.map(window => window.usedPct), [120, null, null, null, null, null, null, 0, 100]);
    assert.equal(windows[0].resetsAt, '1970-01-01T00:00:01.000Z');
    assert.ok(windows.slice(1).every(window => window.resetsAt === null));
  }
  assert.deepEqual(withUniqueIds(['limit', 'limit', 'limit-2', 'limit-2', 'limit-2-2'].map(id => ({ id })))
    .map(window => window.id), ['limit', 'limit-3', 'limit-2', 'limit-2-3', 'limit-2-2']);
});

test('a clock correction cannot reuse a reading from the future', async () => {
  let now = 1234567;
  const reader = createUsageReader(async () => [now], () => now);
  await reader.get();
  now -= 120000;
  assert.deepEqual((await reader.get()).reports, [now]);
});

test('usage refresh joins pending work, failures carry timing but never replace the last success or retry themselves', async () => {
  let now = 1000;
  let calls = 0;
  const reader = createUsageReader(async () => {
    if (++calls === 2) throw new Error('private failure');
    return [calls];
  }, () => now);
  const first = reader.get();
  assert.equal(reader.get(true), first);
  assert.deepEqual((await first).reports, [1]);
  now += 1000;
  assert.equal((await reader.get()).checkedAt, 1000);
  const failed = await reader.get(true);
  assert.deepEqual([failed.available, failed.checkedAt, failed.lastSuccessAt, failed.nextCheckAt], [false, 2000, 1000, 62000]);
  assert.equal(await reader.get(), failed);
  now += 1000;
  const next = await reader.get(true);
  assert.deepEqual([next.available, next.lastSuccessAt, next.reports], [true, now, [3]]);
  reader.invalidate();
  assert.deepEqual((await reader.get()).reports, [4]);
  now += 60000;
  assert.equal(calls, 4);
  assert.deepEqual((await reader.get()).reports, [5]);
});

test('post-spend usage consumers wait out a pre-spend read and share a fresh one', async () => {
  let reads = 0;
  const reader = createUsageReader(async () => [++reads], () => 1000);
  const before = reader.get();
  reader.invalidate();
  const after = reader.get();
  const refresh = reader.get(true);
  assert.deepEqual((await before).reports, [1]);
  assert.deepEqual((await after).reports, [2]);
  assert.equal(await after, await refresh);
});

const generatedAt = Date.parse('2026-11-30T00:00:00Z');
const clock = () => generatedAt;
const shown = { credentialId: 4, creditId: 'c4a', generatedAt, availableCount: 1, redeemableCount: 1, expiresAt: '2026-12-12T22:23:51.000Z' };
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
    generatedAt,
    accounts: [
      account(4, [credit('c4b', '2026-12-26T06:05:26Z'), credit('c4a', '2026-12-12T22:23:51Z')]),
      account(12, [credit('c12', '2026-12-10T00:00:00Z', 'redeemed'), credit('c12b', '2026-12-26T05:56:54Z')], { availableCount: 1, redeemableCount: 1 }),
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

  const { rows, validUntil } = resetList(listing, reports, clock());
  assert.equal(savedResetRows(listing, reports, validUntil)[0].state, 'stale');

  assert.deepEqual(
    rows.map(({ credentialId, spendable, creditId, expiresAt, problem }) => ({ credentialId, spendable, creditId, expiresAt, problem })),
    [
      { credentialId: 4, spendable: true, creditId: 'c4a', expiresAt: '2026-12-12T22:23:51.000Z', problem: null },
      { credentialId: 12, spendable: true, creditId: 'c12b', expiresAt: '2026-12-26T05:56:54.000Z', problem: null },
      { credentialId: 13, spendable: true, creditId: 'c13', expiresAt: null, problem: null },
      { credentialId: 14, spendable: false, creditId: null, expiresAt: null, problem: "Couldn't check saved resets. Refresh the list." },
      { credentialId: 15, spendable: false, creditId: null, expiresAt: null, problem: 'Not usable right now.' },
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

test('missing usage, no windows, missing values, failed check, zero balance and temporary unavailability remain distinct', () => {
  const accounts = [account(1, []), account(2, [], { error: 'private' }),
    account(3, [credit('x')], { redeemableCount: 0, unavailableReason: 'private' })];
  const report = (credentialId, limits) => ({ provider: 'openai-codex', metadata: { credentialId }, limits });
  const rows = savedResetRows({ accounts, generatedAt }, [report(2, []), report(3, [{ id: 'p', label: 'Day' }])], clock());
  assert.deepEqual(rows.map(row => [row.state, row.availableCount, row.usageState]), [
    ['empty', 0, 'missing'], ['error', null, 'empty'], ['unavailable', 1, 'reported'],
  ]);
  assert.equal(rows[2].windows[0].usedPct, null);
  assert.doesNotMatch(JSON.stringify(rows), /private/);
});

test('invalid inventory cannot be reported as zero or obscure an unrelated login', () => {
  const accounts = [
    account(1, [], { credits: [{ status: 'invalid' }] }),
    account(2, []),
    account(3, [credit('usable')]),
  ];
  const rows = savedResetRows({ accounts, generatedAt }, [], clock());
  assert.deepEqual(rows.map(row => [row.credentialId, row.state, row.availableCount, row.spendable]), [
    [3, 'available', 1, true], [1, 'inconsistent', null, false], [2, 'empty', 0, false],
  ]);
});

test('a malformed tier and repeated usage reports are distinct on the saved reset card', () => {
  const report = { provider: 'openai-codex', metadata: { credentialId: 4 },
    limits: [{ id: 'extra', label: 'Day', scope: { invalid: true }, amount: { usedFraction: 0.4 } }] };
  const listing = { accounts: [account(4, [])], generatedAt };
  for (const reports of [[report], [report, report]]) {
    const [row] = savedResetRows(listing, reports, clock());
    assert.equal(row.usageState, reports.length === 1 ? 'reported' : 'conflict');
    assert.deepEqual(row.windows, [{ label: 'Day (Unknown tier)', usedPct: 40, resetsAt: null }]);
    assert.equal(row.spendable, false);
  }
});

test('inconsistent, stale or expired offers cannot be recommended or spent even on a fresh recheck', async () => {
  const good = account(4, [credit('c4a', shown.expiresAt)]);
  const invalid = [
    { availableCount: null }, { redeemableCount: null }, { availableCount: 0 }, { availableCount: 2 },
    { redeemableCount: 2 }, { availableCount: -1 }, { nextCreditId: 'other' }, { soonestExpiry: '2030-01-01' },
    { unavailableReason: 'private' }, { error: 'private' }, { credits: [] },
    { credits: [credit('c4a', shown.expiresAt, 'redeemed')] },
    { credits: [{ ...good.credits[0], usable: false }] }, { credits: [{ ...good.credits[0], remainingCount: 0 }] },
    { credits: [credit('c4a', '2027-02-30')] }, { credits: [credit('c4a', 'not a date')] },
    { credits: [credit('c4a', '2026-11-30')] }, { credits: [credit(' ', shown.expiresAt)] },
    { credits: [credit(null, '2026-12-01'), ...good.credits], availableCount: 2, redeemableCount: 2 },
    { credits: [...good.credits, ...good.credits], availableCount: 2, redeemableCount: 2 },
  ].map(patch => ({ generatedAt, accounts: [{ ...good, ...patch }] }));
  invalid.push({ generatedAt, accounts: [good, good] }, { generatedAt: generatedAt - 60000, accounts: [good] });
  let spends = 0;
  for (const listing of invalid) {
    const rows = savedResetRows(listing, [], clock());
    assert.equal(rows.length, 1);
    assert.equal(rows[0].spendable, false);
    assert.equal(rows[0].creditId, null);
    assert.ok(rows[0].problem);
    const spender = createSpender({ clock, list: async () => listing, spend: async () => { spends++; } });
    assert.equal((await settle(spender, spender.start(shown).operationId)).outcome, 'failed');
  }
  const spender = createSpender({ clock, list: async () => ({ generatedAt, accounts: [good] }), spend: async () => { spends++; } });
  for (const change of [{ expiresAt: null }, { generatedAt: generatedAt - 60000 }, { redeemableCount: 2 }]) {
    const request = spender.start({ ...shown, ...change });
    assert.equal((await settle(spender, request.operationId)).outcome, 'failed');
  }
  assert.equal(spends, 0);
});

test('a timely confirmation survives a slow recheck, but stale clicks and expired credits do not', async () => {
  let now = generatedAt + 50_000;
  let reads = 0;
  let spends = 0;
  const spender = createSpender({
    clock: () => now,
    list: async () => {
      reads++;
      now += 15_000;
      return { generatedAt: now, accounts: [account(4, [credit('c4a', shown.expiresAt)])] };
    },
    spend: async () => { spends++; return { exitCode: 0, stdout: '', stderr: '' }; },
  });
  const request = input => settle(spender, spender.start(input).operationId);
  assert.equal((await request(shown)).outcome, 'applied');
  assert.match((await request(shown)).message, /out of date/);
  assert.equal(reads, 1);
  now = Date.parse(shown.expiresAt) - 10_000;
  assert.equal((await request({ ...shown, generatedAt: now })).outcome, 'failed');
  assert.equal(spends, 1);
});

test('late readers keep a result until a later completion beyond the ten minute minimum', async () => {
  let now = generatedAt;
  const spender = createSpender({
    clock: () => now,
    list: async () => ({ generatedAt: now, accounts: [account(4, [credit('c4a', shown.expiresAt)])] }),
    spend: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
  });
  const first = spender.start(shown);
  await settle(spender, first.operationId);
  now += 600000;
  await settle(spender, spender.start({ ...shown, generatedAt: now }).operationId);
  now++;
  assert.equal(spender.status(first.operationId).outcome, 'applied');
  await settle(spender, spender.start({ ...shown, generatedAt: now }).operationId);
  assert.equal(spender.status(first.operationId).outcome, 'unknown');
});

test('a spend runs only when the login still offers the reset the dialog showed', async () => {
  const spent = [];
  const listing = { generatedAt, accounts: [account(4, [credit('c4a', '2026-12-12T22:23:51Z'), credit('c4b', '2026-12-26T06:05:26Z')])] };
  const input = { ...shown, availableCount: 2, redeemableCount: 2 };
  const spender = createSpender({
    clock,
    list: async () => listing,
    spend: async (credentialId) => {
      spent.push(credentialId);
      return { exitCode: 0, stdout: 'Reset applied for login4@example.com (Codex) — your rate-limit window has been refreshed.\n', stderr: '' };
    },
  });

  const stale = spender.start({ ...input, creditId: 'c4b' });
  assert.equal((await settle(spender, stale.operationId)).outcome, 'failed');
  const counted = spender.start({ ...input, availableCount: 3 });
  assert.equal((await settle(spender, counted.operationId)).outcome, 'failed');
  assert.deepEqual(spent, []);

  const ok = spender.start(input);
  assert.deepEqual(await settle(spender, ok.operationId), {
    state: 'done',
    outcome: 'applied',
    message: 'Reset used for login4@example.com (login #4). Its Codex usage limits start over now.',
  });
  assert.deepEqual(spent, [4]);
  // A result stays readable after the next spend starts.
  spender.start({ ...input, creditId: 'c4b' });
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
    clock,
    list: async () => ({ generatedAt, accounts: [account(4, [credit('c4a', '2026-12-12T22:23:51Z')])] }),
    spend: async () => results.shift()(),
    settled: () => { settledCount += 1; },
  });
  const input = shown;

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

test('an earlier ambiguous result cannot be discarded in favor of a trailing refusal', async () => {
  const list = async () => ({ generatedAt, accounts: [account(4, [credit('c4a', shown.expiresAt)])] });
  for (const diagnostic of ["couldn't confirm the reset", "Operation interrupted while applying"]) {
    const spend = async () => ({ exitCode: 1, stdout: '', stderr: `${diagnostic}\r\nlogin [Codex]: nothing to reset right now.\n` });
    const spender = createSpender({ clock, list, spend });
    const result = await settle(spender, spender.start(shown).operationId);
    assert.equal(result.outcome, 'unknown');
    assert.doesNotMatch(result.message, /nothing was used/i);
  }
});

test('only OMP messages that say nothing was spent count as a failed spend', () => {
  const outcome = (message) => refusalOutcome(message).outcome;
  assert.equal(outcome('a@example.com (Codex): the reset offer changed — nothing was spent; reopen /usage reset.'), 'failed');
  assert.equal(outcome('a@example.com [Codex]: no saved resets usable right now.'), 'failed');
  assert.equal(outcome('a@example.com (Codex): that reset was already redeemed.'), 'failed');
  assert.equal(outcome('No stored account matches "openai-codex/9". List choices with `omp usage reset`.'), 'failed');
  assert.equal(
    outcome("a@example.com (Codex): couldn't confirm whether the reset applied — check /usage before trying again — a reset is already in progress."),
    'unknown',
  );
  assert.equal(outcome('a reset is already in progress (Codex): reset was not confirmed (http_500).'), 'unknown');
  assert.equal(outcome("couldn't confirm (Codex): nothing to reset right now"), 'unknown');
  assert.equal(outcome('no stored account matchesBackup stopped while applying'), 'unknown');
  assert.deepEqual(refusalOutcome('something OMP never printed before'), {
    outcome: 'unknown',
    message: 'OMP did not confirm the result. The reset may have gone through. Check the usage before trying again.',
  });
});
