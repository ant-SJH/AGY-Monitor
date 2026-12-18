import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  classifyAccountPoolKey,
  getCurrentAccountScopeSummary,
  maskAccountEmail,
  observeCurrentAccountSteps,
  observeCurrentAccountUserStatus,
  setCurrentAccountScopePathForTest,
  updateCurrentAccountScopeConfig,
} from '../backend/member-scope-estimator.mjs';
import { createStepModelResolver } from '../backend/model-pricing.mjs';

test('maskAccountEmail and classifyAccountPoolKey behave as expected', () => {
  assert.equal(maskAccountEmail('alice10086@gmail.com'), 'al***6@gmail.com');
  assert.equal(maskAccountEmail('ab@test.io'), 'a***@test.io');
  assert.equal(maskAccountEmail('invalid'), '');

  assert.equal(classifyAccountPoolKey('gemini-4-neon-high', 'Gemini 4 Neon (High)'), 'gemini');
  assert.equal(classifyAccountPoolKey('gemini-pro-orchestrator-neon', 'Orchestrator (Neon)'), 'gemini');
  assert.equal(classifyAccountPoolKey('claude-opus-5-5-high', 'Claude Opus 5.5 (High)'), 'claude');
  assert.equal(classifyAccountPoolKey('gpt-5', 'GPT-5'), 'other');
});

test('current-account-scope isolates accounts on switch, estimates 5H capacity via delta/window, and supports weekly cap override', async (t) => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'agy-acct-scope-'));
  const stateFile = join(tmpDir, 'current_account_scope.json');
  setCurrentAccountScopePathForTest(stateFile);
  t.after(() => {
    setCurrentAccountScopePathForTest('');
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const nowMs = Date.now();
  const resetIso = new Date(nowMs + 3 * 3_600_000).toISOString(); // 3h left in 5H window
  const claudeResetIso = new Date(nowMs + 5 * 3_600_000).toISOString();
  const resolver = createStepModelResolver();

  // 1. Account A logs in with Gemini remainingFraction = 0.80 (20% used)
  observeCurrentAccountUserStatus({
    email: 'accountA@gmail.com',
    userTier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
    cascadeModelConfigData: {
      clientModelConfigs: [
        {
          modelId: 'gemini-4-neon-high',
          label: 'Gemini 4 Neon (High)',
          quotaInfo: { remainingFraction: 0.8, resetTime: resetIso },
        },
        {
          modelId: 'claude-opus-5-5-high',
          label: 'Claude Opus 5.5 (High)',
          quotaInfo: { remainingFraction: 1, resetTime: claudeResetIso },
        },
      ],
    },
  });

  // Account A has 1 step in the current 5H window: 1,000,000 input ($3) + 200,000 output ($3) = $6.00
  const stepsA = [
    {
      stepIndex: 1,
      createdAtMs: nowMs - 30 * 60_000,
      isComplete: true,
      modelKey: 'MODEL_PLACEHOLDER_M532',
      responseModel: 'gemini-4-neon-high',
      inputTokens: 1_000_000,
      cacheReadTokens: 0,
      outputTokens: 200_000,
    },
  ];
  const fakeStore = {
    listCachedTrajectoryEntries: () => [['conv-a', { appSource: 'desktop', steps: stepsA }]],
  };

  observeCurrentAccountSteps(fakeStore, resolver, { force: true });
  const sum1 = await getCurrentAccountScopeSummary({
    range: 'today',
    cacheStore: fakeStore,
    resolveStepModel: resolver,
    refreshUserStatus: false,
    nowMs,
  });

  assert.equal(sum1.ok, true);
  assert.equal(sum1.available, true);
  assert.equal(sum1.account.emailMasked, 'ac***a@gmail.com');
  assert.equal(sum1.account.tierShort, 'Pro');
  assert.equal(sum1.consumption.account.calls, 1);
  assert.ok(sum1.consumption.account.costUsd > 5.5 && sum1.consumption.account.costUsd < 6.5);

  const geminiPool1 = sum1.fiveHour.pools.find((p) => p.poolKey === 'gemini');
  assert.ok(geminiPool1);
  assert.equal(geminiPool1.remainingPct, 80);
  // $6 used at 20% usedFraction => ~$30 5H total, ~$24 remaining
  assert.equal(geminiPool1.estimateSource, 'window');
  assert.ok(geminiPool1.est5hTotalUsd > 28 && geminiPool1.est5hTotalUsd < 32);
  assert.ok(geminiPool1.est5hRemainingUsd > 22 && geminiPool1.est5hRemainingUsd < 26);

  // Weekly auto-derived = 5H * 7 (~$210)
  assert.equal(sum1.weekly.source, 'derived_5h');
  assert.ok(sum1.weekly.estTotalUsd > 200 && sum1.weekly.estTotalUsd < 220);

  // 2. Account A generates another $6 step and remainingFraction drops 0.80 -> 0.50 (delta 0.30 => $6 / 0.30 = $20 total)
  stepsA.push({
    stepIndex: 2,
    createdAtMs: nowMs - 10 * 60_000,
    isComplete: true,
    modelKey: 'MODEL_PLACEHOLDER_M532',
    responseModel: 'gemini-4-neon-high',
    inputTokens: 1_000_000,
    cacheReadTokens: 0,
    outputTokens: 200_000,
  });
  observeCurrentAccountUserStatus({
    email: 'accountA@gmail.com',
    userTier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
    cascadeModelConfigData: {
      clientModelConfigs: [
        {
          modelId: 'gemini-4-neon-high',
          label: 'Gemini 4 Neon (High)',
          quotaInfo: { remainingFraction: 0.5, resetTime: resetIso },
        },
      ],
    },
  });
  const sum2 = await getCurrentAccountScopeSummary({
    range: 'today',
    cacheStore: fakeStore,
    resolveStepModel: resolver,
    refreshUserStatus: false,
    nowMs,
  });
  const geminiPool2 = sum2.fiveHour.pools.find((p) => p.poolKey === 'gemini');
  assert.equal(geminiPool2.estimateSource, 'delta');
  assert.ok(geminiPool2.est5hTotalUsd > 19 && geminiPool2.est5hTotalUsd < 21);
  assert.ok(geminiPool2.est5hRemainingUsd > 9.5 && geminiPool2.est5hRemainingUsd < 10.5);

  // 3. Manual weekly budget override and reset
  const cfgRes = updateCurrentAccountScopeConfig({ customWeeklyBudgetUsd: 180 });
  assert.equal(cfgRes.ok, true);
  assert.equal(cfgRes.customWeeklyBudgetUsd, 180);
  const sum3 = await getCurrentAccountScopeSummary({
    range: 'today',
    cacheStore: fakeStore,
    resolveStepModel: resolver,
    refreshUserStatus: false,
    nowMs,
  });
  assert.equal(sum3.weekly.source, 'manual');
  assert.equal(sum3.weekly.estTotalUsd, 180);

  // 4. Switch to Account B -> Account A's steps must NOT appear in Account B's summary
  observeCurrentAccountUserStatus({
    email: 'accountB@gmail.com',
    userTier: { id: 'g1-ultra-tier', name: 'Google AI Ultra' },
    cascadeModelConfigData: {
      clientModelConfigs: [
        {
          modelId: 'gemini-4-neon-high',
          label: 'Gemini 4 Neon (High)',
          quotaInfo: { remainingFraction: 1.0, resetTime: claudeResetIso },
        },
      ],
    },
  });
  const sumB = await getCurrentAccountScopeSummary({
    range: 'today',
    cacheStore: fakeStore,
    resolveStepModel: resolver,
    refreshUserStatus: false,
    nowMs,
  });
  assert.equal(sumB.account.emailMasked, 'ac***b@gmail.com');
  assert.equal(sumB.account.tierShort, 'Ultra');
  assert.equal(sumB.consumption.account.calls, 0);
  assert.equal(sumB.weekly.estTotalUsd, 600);
});
