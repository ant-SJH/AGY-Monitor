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

  // Add another $6 Gemini step -> 5H has $12 / 50% = $24; weekly has $24 / 15% = $160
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
  assert.equal(sum2.geminiQuota.fiveHour.estimateSource, 'window');
  assert.ok(sum2.geminiQuota.fiveHour.estTotalUsd > 23 && sum2.geminiQuota.fiveHour.estTotalUsd < 25);
  assert.equal(sum2.geminiQuota.weekly.estimateSource, 'window');
  assert.ok(sum2.geminiQuota.weekly.estTotalUsd > 158 && sum2.geminiQuota.weekly.estTotalUsd < 162);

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

test('5H cycle includes the opening step whose start predates resetTime-5h while billing completes inside the cycle', async (t) => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'agy-acct-opening-'));
  const stateFile = join(tmpDir, 'current_account_scope.json');
  setCurrentAccountScopePathForTest(stateFile);
  t.after(() => {
    setCurrentAccountScopePathForTest('');
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const nowMs = Date.now();
  // 5H bucket opened 3 minutes ago on server
  const cycleStartMs = nowMs - 3 * 60_000;
  const fiveHourResetIso = new Date(cycleStartMs + 5 * 3_600_000).toISOString();
  const weeklyResetIso = new Date(nowMs + 4 * 86_400_000).toISOString();
  const resolver = createStepModelResolver();

  observeCurrentAccountUserStatus({
    email: 'opening@gmail.com',
    userTier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
    cascadeModelConfigData: {
      clientModelConfigs: [
        {
          modelId: 'gemini-4-neon-high',
          label: 'Gemini 4 Neon (High)',
          quotaInfo: { remainingFraction: 0.9, resetTime: fiveHourResetIso },
        },
      ],
    },
  });

  const { readFileSync, writeFileSync } = await import('node:fs');
  const diskBefore = JSON.parse(readFileSync(stateFile, 'utf8'));
  diskBefore.accountSwitchGuardMs = nowMs - 24 * 3_600_000;
  writeFileSync(stateFile, JSON.stringify(diskBefore), 'utf8');

  const steps = [
    // Previous cycle step ended 2m before cycleStartMs -> MUST remain excluded
    {
      stepIndex: 0,
      createdAtMs: cycleStartMs - 140_000,
      totalDurationSec: 10,
      isComplete: true,
      modelKey: 'MODEL_PLACEHOLDER_M532',
      responseModel: 'gemini-4-neon-high',
      inputTokens: 1_000_000,
      cacheReadTokens: 0,
      outputTokens: 200_000, // $6.00
    },
    // Opening step started 12s before server cycleStartMs, took 21s to finish (completed 9s AFTER cycleStartMs) -> MUST be included!
    {
      stepIndex: 1,
      createdAtMs: cycleStartMs - 12_000,
      totalDurationSec: 21,
      isComplete: true,
      modelKey: 'MODEL_PLACEHOLDER_M532',
      responseModel: 'gemini-4-neon-high',
      inputTokens: 500_000,
      cacheReadTokens: 0,
      outputTokens: 100_000, // $3.00
    },
    // Second step started inside cycle -> MUST be included
    {
      stepIndex: 2,
      createdAtMs: cycleStartMs + 20_000,
      totalDurationSec: 15,
      isComplete: true,
      modelKey: 'MODEL_PLACEHOLDER_M532',
      responseModel: 'gemini-4-neon-high',
      inputTokens: 500_000,
      cacheReadTokens: 0,
      outputTokens: 100_000, // $3.00
    },
  ];

  const fakeStore = {
    listCachedTrajectoryEntries: () => [['conv-open', { appSource: 'desktop', steps }]],
  };
  observeCurrentAccountSteps(fakeStore, resolver, { force: true });

  const sum = await getCurrentAccountScopeSummary({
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
              { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.9, resetTime: fiveHourResetIso },
              { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.8, resetTime: weeklyResetIso },
            ],
          },
        ],
      },
    },
    nowMs,
  });

  // Both stepIndex 1 ($3) and stepIndex 2 ($3) counted -> $6.00; stepIndex 0 excluded
  assert.equal(sum.geminiQuota.fiveHour.cycleCalls, 2);
  assert.ok(sum.geminiQuota.fiveHour.cycleUsedUsd > 5.9 && sum.geminiQuota.fiveHour.cycleUsedUsd < 6.1);
  assert.ok(sum.geminiQuota.fiveHour.estTotalUsd > 59 && sum.geminiQuota.fiveHour.estTotalUsd < 61);
});

test('detects mid-cycle Google quota reset (remainingFraction rebounds with same resetTime) and fresh full bucket without resetTime', async (t) => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'agy-acct-reset-'));
  const stateFile = join(tmpDir, 'current_account_scope.json');
  setCurrentAccountScopePathForTest(stateFile);
  t.after(() => {
    setCurrentAccountScopePathForTest('');
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const t1 = Date.now() - 2 * 3_600_000; // 2 hours ago
  const t2 = Date.now(); // now
  const fiveHourResetIso = new Date(t1 + 4 * 3_600_000).toISOString();
  const weeklyResetIso = new Date(t1 + 5 * 86_400_000).toISOString();
  const resolver = createStepModelResolver();

  observeCurrentAccountUserStatus({
    email: 'reset-user@gmail.com',
    userTier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
    cascadeModelConfigData: {
      clientModelConfigs: [
        {
          modelId: 'gemini-4-neon-high',
          label: 'Gemini 4 Neon (High)',
          quotaInfo: { remainingFraction: 0.5, resetTime: fiveHourResetIso },
        },
      ],
    },
  });

  const { readFileSync, writeFileSync } = await import('node:fs');
  const diskBefore = JSON.parse(readFileSync(stateFile, 'utf8'));
  diskBefore.accountSwitchGuardMs = t1 - 24 * 3_600_000;
  writeFileSync(stateFile, JSON.stringify(diskBefore), 'utf8');

  const steps = [
    // Pre-reset spend inside the same weekly cycle: $18
    {
      stepIndex: 0,
      createdAtMs: t1 - 30 * 60_000,
      isComplete: true,
      modelKey: 'MODEL_PLACEHOLDER_M532',
      responseModel: 'gemini-4-neon-high',
      inputTokens: 3_000_000,
      cacheReadTokens: 0,
      outputTokens: 600_000, // $18
    },
  ];
  const fakeStore = {
    listCachedTrajectoryEntries: () => [['conv-reset', { appSource: 'desktop', steps }]],
  };
  observeCurrentAccountSteps(fakeStore, resolver, { force: true });

  // Observation 1: weekly used 20% (remaining 0.80) after $18 spend -> ~$90
  const s1 = await getCurrentAccountScopeSummary({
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
              { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.8, resetTime: weeklyResetIso },
            ],
          },
        ],
      },
    },
    nowMs: t1,
  });
  assert.ok(s1.geminiQuota.weekly.cycleUsedUsd > 17.9 && s1.geminiQuota.weekly.cycleUsedUsd < 18.1);

  // Google resets/replenishes weekly quota mid-cycle (same resetTime, remaining jumps from 0.80 -> 0.90),
  // and user spends $6 AFTER t1. Only the post-reset $6 should be counted -> $6 / 10% = $60!
  // Meanwhile 5H resets to a brand-new full bucket (remainingFraction: 1, no resetTime) -> 0 spend!
  steps.push({
    stepIndex: 1,
    createdAtMs: t2 - 10 * 60_000,
    isComplete: true,
    modelKey: 'MODEL_PLACEHOLDER_M532',
    responseModel: 'gemini-4-neon-high',
    inputTokens: 1_000_000,
    cacheReadTokens: 0,
    outputTokens: 200_000, // $6
  });

  const s2 = await getCurrentAccountScopeSummary({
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
              { bucketId: 'gemini-5h', window: '5h', remainingFraction: 1 },
              { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.9, resetTime: weeklyResetIso },
            ],
          },
        ],
      },
    },
    nowMs: t2,
  });

  // 5H fresh full bucket without resetTime MUST show 0 spend and pending estimate
  assert.equal(s2.geminiQuota.fiveHour.cycleUsedUsd, 0);
  assert.equal(s2.geminiQuota.fiveHour.cycleCalls, 0);
  assert.equal(s2.geminiQuota.fiveHour.estTotalUsd, null);

  // Weekly mid-cycle reset MUST cut off the pre-reset $18 and count only the post-reset $6 -> $60
  assert.ok(s2.geminiQuota.weekly.midCycleResetAtMs >= t1);
  assert.equal(s2.geminiQuota.weekly.cycleCalls, 1);
  assert.ok(s2.geminiQuota.weekly.cycleUsedUsd > 5.9 && s2.geminiQuota.weekly.cycleUsedUsd < 6.1);
  assert.ok(s2.geminiQuota.weekly.estTotalUsd > 59 && s2.geminiQuota.weekly.estTotalUsd < 61);
});

test('carpool team linkage keeps own spend in cycleUsedUsd, predicts total from joint team spend, and honors cloud mid-cycle reset', async (t) => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'agy-acct-carpool-'));
  const stateFile = join(tmpDir, 'current_account_scope.json');
  setCurrentAccountScopePathForTest(stateFile);
  t.after(() => {
    setCurrentAccountScopePathForTest('');
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const nowMs = Date.now();
  const fhResetIso = new Date(nowMs + 3 * 3_600_000).toISOString();
  const wkResetIso = new Date(nowMs + 5 * 86_400_000).toISOString();
  const resolver = createStepModelResolver();

  observeCurrentAccountUserStatus({
    email: 'carpool-member@gmail.com',
    userTier: { id: 'g1-ultra-tier', name: 'Google AI Ultra' },
    cascadeModelConfigData: {
      clientModelConfigs: [
        {
          modelId: 'gemini-4-neon-high',
          label: 'Gemini 4 Neon (High)',
          quotaInfo: { remainingFraction: 0.5, resetTime: fhResetIso },
        },
      ],
    },
  });

  const { readFileSync, writeFileSync } = await import('node:fs');
  const diskBefore = JSON.parse(readFileSync(stateFile, 'utf8'));
  diskBefore.accountSwitchGuardMs = nowMs - 48 * 3_600_000;
  writeFileSync(stateFile, JSON.stringify(diskBefore), 'utf8');

  const steps = [
    // Old pre-reset step (1 day ago): $12 -> should be dropped once cloud reports a mid-cycle reset 1h ago
    {
      stepIndex: 0,
      createdAtMs: nowMs - 24 * 3_600_000,
      isComplete: true,
      modelKey: 'MODEL_PLACEHOLDER_M532',
      responseModel: 'gemini-4-neon-high',
      inputTokens: 2_000_000,
      cacheReadTokens: 0,
      outputTokens: 400_000, // $12
    },
    // Recent step inside current 5H & post-reset weekly (15m ago): $6 (not yet synced to cloud!)
    {
      stepIndex: 1,
      createdAtMs: nowMs - 15 * 60_000,
      isComplete: true,
      modelKey: 'MODEL_PLACEHOLDER_M532',
      responseModel: 'gemini-4-neon-high',
      inputTokens: 1_000_000,
      cacheReadTokens: 0,
      outputTokens: 200_000, // $6
    },
  ];
  const fakeStore = {
    listCachedTrajectoryEntries: () => [['conv-carpool', { appSource: 'desktop', steps }]],
  };
  observeCurrentAccountSteps(fakeStore, resolver, { force: true });

  const cloudMidResetAtMs = nowMs - 60 * 60_000; // 1 hour ago
  const sum = await getCurrentAccountScopeSummary({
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
              { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.5, resetTime: fhResetIso }, // 50% used
              { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.8, resetTime: wkResetIso }, // 20% used
            ],
          },
        ],
      },
    },
    teamQuotaEstimateOverride: {
      ok: true,
      teamId: 'team_1',
      teamName: 'alexone10086',
      windows: {
        '5h': {
          windowKey: '5h',
          effectiveStartMs: nowMs - 2 * 3_600_000,
          midCycleResetAtMs: 0,
          selfGeminiUsedUsd: 0, // local $6 not uploaded yet -> must use local $6 without double counting
          selfGeminiTokens: 0,
          selfGeminiCalls: 0,
          otherMembersGeminiUsedUsd: 14, // teammates spent $14
          otherMembersGeminiTokens: 2_800_000,
          otherMembersGeminiCalls: 5,
          activeMembersInCycle: 2,
        },
        weekly: {
          windowKey: 'weekly',
          effectiveStartMs: cloudMidResetAtMs,
          midCycleResetAtMs: cloudMidResetAtMs, // cloud detected reset 1h ago -> cuts off local $12 from 1d ago!
          selfGeminiUsedUsd: 6,
          selfGeminiTokens: 1_200_000,
          selfGeminiCalls: 1,
          otherMembersGeminiUsedUsd: 34, // teammates spent $34 after reset
          otherMembersGeminiTokens: 6_800_000,
          otherMembersGeminiCalls: 10,
          activeMembersInCycle: 3,
        },
      },
    },
    nowMs,
  });

  assert.equal(sum.geminiQuota.teamScoped, true);
  assert.equal(sum.geminiQuota.teamName, 'alexone10086');

  // 5H: self shows own $6, joint team total = ($6 + $14) / 50% = $40
  const fh = sum.geminiQuota.fiveHour;
  assert.equal(fh.teamScoped, true);
  assert.equal(fh.estimateSource, 'team_window');
  assert.ok(fh.cycleUsedUsd > 5.9 && fh.cycleUsedUsd < 6.1);
  assert.ok(fh.teamCycleUsedUsd > 19.9 && fh.teamCycleUsedUsd < 20.1);
  assert.ok(fh.estTotalUsd > 39.5 && fh.estTotalUsd < 40.5);

  // Weekly: cloud mid-cycle reset cut off the old $12, so self shows $6 only;
  // joint team total = ($6 + $34) / 20% = $200!
  const wk = sum.geminiQuota.weekly;
  assert.equal(wk.teamScoped, true);
  assert.equal(wk.midCycleResetAtMs, cloudMidResetAtMs);
  assert.ok(wk.cycleUsedUsd > 5.9 && wk.cycleUsedUsd < 6.1);
  assert.ok(wk.teamCycleUsedUsd > 39.9 && wk.teamCycleUsedUsd < 40.1);
  assert.ok(wk.estTotalUsd > 199 && wk.estTotalUsd < 201);
});
