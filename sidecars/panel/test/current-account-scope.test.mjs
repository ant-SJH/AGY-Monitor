import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  classifyAccountPoolKey,
  extractGeminiBucketsFromQuotaSummary,
  getCurrentAccountScopeSummary,
  maskAccountEmail,
  observeCurrentAccountSteps,
  observeCurrentAccountUserStatus,
  setCurrentAccountScopePathForTest,
} from '../backend/member-scope-estimator.mjs';
import { createStepModelResolver } from '../backend/model-pricing.mjs';

test('maskAccountEmail, classifyAccountPoolKey, and extractGeminiBucketsFromQuotaSummary ignore Claude/3P pools', () => {
  assert.equal(maskAccountEmail('alice10086@gmail.com'), 'al***6@gmail.com');
  assert.equal(maskAccountEmail('ab@test.io'), 'a***@test.io');
  assert.equal(maskAccountEmail('invalid'), '');

  assert.equal(classifyAccountPoolKey('gemini-4-neon-high', 'Gemini 4 Neon (High)'), 'gemini');
  assert.equal(classifyAccountPoolKey('gemini-pro-orchestrator-neon', 'Orchestrator (Neon)'), 'gemini');
  assert.equal(classifyAccountPoolKey('claude-opus-5-5-high', 'Claude Opus 5.5 (High)'), 'claude');
  assert.equal(classifyAccountPoolKey('gpt-5', 'GPT-5'), 'claude');

  const nowMs = Date.now();
  const res5h = new Date(nowMs + 3 * 3_600_000).toISOString();
  const resWk = new Date(nowMs + 5 * 86_400_000).toISOString();
  const parsed = extractGeminiBucketsFromQuotaSummary(
    {
      response: {
        groups: [
          {
            displayName: 'Gemini Models',
            buckets: [
              { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.6, resetTime: resWk },
              { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.75, resetTime: res5h },
            ],
          },
          {
            displayName: 'Claude and GPT models',
            buckets: [
              { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 0.1, resetTime: resWk },
              { bucketId: '3p-5h', window: '5h', remainingFraction: 0.2, resetTime: res5h },
            ],
          },
        ],
      },
    },
    nowMs
  );
  assert.equal(parsed.fiveHour.remainingFraction, 0.75);
  assert.equal(parsed.weekly.remainingFraction, 0.6);
});

test('Gemini-only 5H & weekly cycle estimator excludes previous cycles and Claude usage, predicts via used/pct and delta', async (t) => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'agy-acct-scope-'));
  const stateFile = join(tmpDir, 'current_account_scope.json');
  setCurrentAccountScopePathForTest(stateFile);
  t.after(() => {
    setCurrentAccountScopePathForTest('');
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const nowMs = Date.now();
  const fiveHourResetIso = new Date(nowMs + 3 * 3_600_000).toISOString(); // 5H cycle started 2h ago
  const weeklyResetIso = new Date(nowMs + 5 * 86_400_000).toISOString(); // Weekly cycle started 2d ago
  const resolver = createStepModelResolver();

  observeCurrentAccountUserStatus({
    email: 'accountA@gmail.com',
    userTier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
    cascadeModelConfigData: {
      clientModelConfigs: [
        {
          modelId: 'gemini-4-neon-high',
          label: 'Gemini 4 Neon (High)',
          quotaInfo: { remainingFraction: 0.8, resetTime: fiveHourResetIso },
        },
      ],
    },
  });

  const stepsA = [
    // Previous weekly cycle (8 days ago) -> MUST NOT count into weekly or 5H
    {
      stepIndex: 0,
      createdAtMs: nowMs - 8 * 86_400_000,
      isComplete: true,
      modelKey: 'MODEL_PLACEHOLDER_M532',
      responseModel: 'gemini-4-neon-high',
      inputTokens: 10_000_000,
      cacheReadTokens: 0,
      outputTokens: 2_000_000,
    },
    // Current weekly cycle (1 day ago) but PREVIOUS 5H cycle -> MUST count in weekly ONLY, NOT in 5H
    {
      stepIndex: 1,
      createdAtMs: nowMs - 24 * 3_600_000,
      isComplete: true,
      modelKey: 'MODEL_PLACEHOLDER_M532',
      responseModel: 'gemini-4-neon-high',
      inputTokens: 2_000_000,
      cacheReadTokens: 0,
      outputTokens: 400_000, // $12.00
    },
    // Current 5H cycle (30m ago): Gemini $6.00 -> counts in BOTH 5H and weekly
    {
      stepIndex: 2,
      createdAtMs: nowMs - 30 * 60_000,
      isComplete: true,
      modelKey: 'MODEL_PLACEHOLDER_M532',
      responseModel: 'gemini-4-neon-high',
      inputTokens: 1_000_000,
      cacheReadTokens: 0,
      outputTokens: 200_000, // $6.00
    },
    // Current 5H cycle (20m ago): Claude -> MUST BE EXCLUDED from Gemini 5H & weekly quota
    {
      stepIndex: 3,
      createdAtMs: nowMs - 20 * 60_000,
      isComplete: true,
      modelKey: 'claude-opus-5-5-high',
      responseModel: 'claude-opus-5-5-high',
      inputTokens: 2_000_000,
      cacheReadTokens: 0,
      outputTokens: 500_000,
    },
  ];

  // Make sure stepIndex 1 (from 1 day ago) is also owned by accountA by setting first-seen before it
  // Simulating accountA having been active across this weekly cycle:
  const { readFileSync, writeFileSync } = await import('node:fs');
  const diskBefore = JSON.parse(readFileSync(stateFile, 'utf8'));
  diskBefore.accountSwitchGuardMs = nowMs - 10 * 86_400_000;
  writeFileSync(stateFile, JSON.stringify(diskBefore), 'utf8');

  const fakeStore = {
    listCachedTrajectoryEntries: () => [['conv-a', { appSource: 'desktop', steps: stepsA }]],
  };

  observeCurrentAccountSteps(fakeStore, resolver, { force: true });

  const sum1 = await getCurrentAccountScopeSummary({
    range: 'today',
    cacheStore: fakeStore,
    resolveStepModel: resolver,
    refreshUserStatus: false,
    quotaSummaryOverride: {
      response: {
        groups: [
          {
            displayName: 'Gemini Models',
            buckets: [
              { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.8, resetTime: fiveHourResetIso },
              { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.9, resetTime: weeklyResetIso },
            ],
          },
          {
            displayName: 'Claude and GPT models',
            buckets: [
              { bucketId: '3p-5h', window: '5h', remainingFraction: 0.5, resetTime: fiveHourResetIso },
              { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 0.5, resetTime: weeklyResetIso },
            ],
          },
        ],
      },
    },
    nowMs,
  });

  assert.equal(sum1.ok, true);
  assert.equal(sum1.available, true);
  assert.equal(sum1.account.accountLabel, 'accountA');

  // 5H: only stepIndex 2 ($6.00) counts; usedPct = 20% -> est5hTotalUsd = $30, remaining = $24
  const fh1 = sum1.geminiQuota.fiveHour;
  assert.equal(fh1.cycleCalls, 1);
  assert.ok(fh1.cycleUsedUsd > 5.9 && fh1.cycleUsedUsd < 6.1);
  assert.equal(fh1.estimateSource, 'window');
  assert.ok(fh1.estTotalUsd > 29 && fh1.estTotalUsd < 31);
  assert.ok(fh1.estRemainingUsd > 23 && fh1.estRemainingUsd < 25);

  // Weekly: stepIndex 1 ($12) + stepIndex 2 ($6) = $18 (stepIndex 0 from 8d ago & stepIndex 3 Claude excluded!)
  // usedPct = 10% -> estWeekTotalUsd = $180, remaining = $162
  const wk1 = sum1.geminiQuota.weekly;
  assert.equal(wk1.cycleCalls, 2);
  assert.ok(wk1.cycleUsedUsd > 17.9 && wk1.cycleUsedUsd < 18.1);
  assert.equal(wk1.estimateSource, 'window');
  assert.ok(wk1.estTotalUsd > 178 && wk1.estTotalUsd < 182);
  assert.ok(wk1.estRemainingUsd > 160 && wk1.estRemainingUsd < 164);

  // Live delta slope update: add $6 Gemini step, weekly drops 0.90 -> 0.85 (delta 5% => $6 / 0.05 = $120)
  stepsA.push({
    stepIndex: 4,
    createdAtMs: nowMs - 5 * 60_000,
    isComplete: true,
    modelKey: 'MODEL_PLACEHOLDER_M532',
    responseModel: 'gemini-4-neon-high',
    inputTokens: 1_000_000,
    cacheReadTokens: 0,
    outputTokens: 200_000,
  });
  const sum2 = await getCurrentAccountScopeSummary({
    range: 'today',
    cacheStore: fakeStore,
    resolveStepModel: resolver,
    refreshUserStatus: false,
    quotaSummaryOverride: {
      response: {
        groups: [
          {
            displayName: 'Gemini Models',
            buckets: [
              { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.5, resetTime: fiveHourResetIso },
              { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.85, resetTime: weeklyResetIso },
            ],
          },
        ],
      },
    },
    nowMs,
  });
  assert.equal(sum2.geminiQuota.fiveHour.estimateSource, 'delta');
  assert.ok(sum2.geminiQuota.fiveHour.estTotalUsd > 19 && sum2.geminiQuota.fiveHour.estTotalUsd < 21);
  assert.equal(sum2.geminiQuota.weekly.estimateSource, 'delta');
  assert.ok(sum2.geminiQuota.weekly.estTotalUsd > 118 && sum2.geminiQuota.weekly.estTotalUsd < 122);

  // Fresh cycle reset: new resetTime with remainingFraction=1.0 -> estTotalUsd must be null (no carryover from old cycle!)
  const nextFiveHourIso = new Date(nowMs + 5 * 3_600_000).toISOString();
  const sumReset = await getCurrentAccountScopeSummary({
    range: 'today',
    cacheStore: fakeStore,
    resolveStepModel: resolver,
    refreshUserStatus: false,
    quotaSummaryOverride: {
      response: {
        groups: [
          {
            displayName: 'Gemini Models',
            buckets: [
              { bucketId: 'gemini-5h', window: '5h', remainingFraction: 1.0, resetTime: nextFiveHourIso },
              { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 1.0, resetTime: new Date(nowMs + 7 * 86_400_000).toISOString() },
            ],
          },
        ],
      },
    },
    nowMs,
  });
  assert.equal(sumReset.geminiQuota.fiveHour.estTotalUsd, null);
  assert.equal(sumReset.geminiQuota.weekly.estTotalUsd, null);
});
