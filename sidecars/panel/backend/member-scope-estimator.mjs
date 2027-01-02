/**
 * @fileoverview 当前登录账号独立用量分账与 Gemini 本周期 5H / 周额度推算引擎 (`member-scope-estimator.mjs`)。
 *
 * 设计原则：
 * 1. 只统计当前登录账号的 Gemini 模型池额度（不统计 Claude / 第三方池）；
 * 2. 5H 与周额度均严格限定在各自当前周期内（5H: `[resetTime - 5h, now]`，周: `[resetTime - 7d, now]`），
 *    绝不把上一个周期的用量或缓存估算混入本周期；
 * 3. 5H 与周额度均按「本周期已用金额 / 已用百分比」（实时增量斜率优先，窗口实耗兜底）推算本周期预计总额度与剩余可用估值；
 * 4. 本地仅存脱敏邮箱与加盐哈希，绝不落盘明文邮箱，绝不污染 `/api/telemetry` 通用遥测。
 */

import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DATA_DIR, lsRuntimeEndpoint } from './config.mjs';
import { writeJsonAtomicSync } from './fs-atomic.mjs';
import { getEndpointCacheStore } from './endpoint-registry.mjs';
import { callLsRpc } from './ls-rpc.mjs';
import { computeStepCost, createStepModelResolver, resolveStepPricing } from './model-pricing.mjs';
import { aggregateSelectedWindowUsage } from './usage-aggregator.mjs';
import {
  fetchCloudTeamQuotaEstimate,
  registerBackgroundQuotaSyncHandler,
} from './cloud-team-sync.mjs';

const ACCOUNT_SCOPE_STATE_FILE = join(DATA_DIR, 'current_account_scope.json');
const CLOUD_TEAM_STATE_PATH = join(DATA_DIR, 'cloud_team_state.json');

const FIVE_HOURS_MS = 5 * 3_600_000;
const SEVEN_DAYS_MS = 7 * 86_400_000;
const WEEKLY_WINDOW_THRESHOLD_MS = 6 * 3_600_000;
const CYCLE_START_SKEW_MS = 15_000;
const MAX_STEP_DURATION_MS = 15 * 60_000;
const STEP_OWNER_RETENTION_MS = 45 * 86_400_000;
const OBSERVE_STEPS_THROTTLE_MS = 2_500;
const AUTO_FORCE_QUOTA_INTERVAL_MS = 5 * 60_000;
const QUOTA_LOCAL_CACHE_TTL_MS = 2_000;
const RESET_REBOUND_THRESHOLD = 0.02;
const RESET_EXPIRY_GRACE_MS = 3_000;
const MIN_FRACTION_FOR_EST = 0.005;
const MIN_SANE_5H_USD = 0.5;
const MAX_SANE_5H_USD = 10_000;
const MIN_SANE_WEEK_USD = 1;
const MAX_SANE_WEEK_USD = 100_000;

let customScopeStateFile = '';
let cachedDiskState = null;
let cachedDiskMtimeMs = -1;
let lastObserveStepsMs = 0;

/** @type {{ emailRaw: string, emailMasked: string, tierId: string, tierName: string, tierShort: string, observedAtMs: number, gemini5hFallback: { remainingFraction: number, resetTimeMs: number } | null }} */
let runtimeAccountSnapshot = {
  emailRaw: '',
  emailMasked: '',
  accountLabel: '',
  tierId: '',
  tierName: '',
  tierShort: '',
  observedAtMs: 0,
  gemini5hFallback: null,
};

/** @type {{ observedAtMs: number, lastForceRefreshAtMs: number, fiveHour: { remainingFraction: number, resetTimeMs: number } | null, weekly: { remainingFraction: number, resetTimeMs: number } | null }} */
let runtimeQuotaSummarySnapshot = {
  observedAtMs: 0,
  lastForceRefreshAtMs: 0,
  fiveHour: null,
  weekly: null,
};

let lastResolverFn = null;

function getScopeStatePath() {
  return customScopeStateFile || ACCOUNT_SCOPE_STATE_FILE;
}

export function setCurrentAccountScopePathForTest(filePath) {
  customScopeStateFile = filePath || '';
  cachedDiskState = null;
  cachedDiskMtimeMs = -1;
  lastObserveStepsMs = 0;
  runtimeAccountSnapshot = {
    emailRaw: '',
    emailMasked: '',
    accountLabel: '',
    tierId: '',
    tierName: '',
    tierShort: '',
    observedAtMs: 0,
    gemini5hFallback: null,
  };
  runtimeQuotaSummarySnapshot = {
    observedAtMs: 0,
    lastForceRefreshAtMs: 0,
    fiveHour: null,
    weekly: null,
  };
}

function sha256HexLocal(str) {
  return createHash('sha256').update(String(str || ''), 'utf8').digest('hex');
}

function normalizeEmailForAccount(raw) {
  return String(raw || '').trim().toLowerCase();
}

export function maskAccountEmail(raw) {
  const norm = normalizeEmailForAccount(raw);
  const at = norm.indexOf('@');
  if (at <= 0) return '';
  const local = norm.slice(0, at);
  const domain = norm.slice(at + 1);
  if (local.length <= 2) return `${local[0] || '*'}***@${domain}`;
  return `${local.slice(0, 2)}***${local.slice(-1)}@${domain}`;
}

export function extractAccountLocalName(raw) {
  const trimmed = String(raw || '').trim();
  const at = trimmed.indexOf('@');
  return at > 0 ? trimmed.slice(0, at) : '';
}

function resolveTierShort(tierId, tierName) {
  const combined = `${String(tierId || '')} ${String(tierName || '')}`.toLowerCase();
  if (combined.includes('ultra')) return 'Ultra';
  if (combined.includes('pro')) return 'Pro';
  if (combined.includes('team') || combined.includes('enterprise')) return 'Team';
  if (combined.includes('free')) return 'Free';
  return '';
}

export function classifyAccountPoolKey(rawModelId, rawLabel = '', rawFamily = '') {
  const text = `${String(rawModelId || '')} ${String(rawLabel || '')} ${String(rawFamily || '')}`.toLowerCase();
  if (/claude|opus|sonnet|haiku|fable|\bgpt\b|\bastra\b|openai|^3p[-_]/.test(text)) return 'claude';
  if (/gemini|neon|carbon|argon|hydrogen|helium|helix|orchestrator|nano[-_\s]?banana/.test(text)) return 'gemini';
  return 'other';
}

function createEmptyDiskState() {
  return {
    version: 2,
    ledgerSalt: randomBytes(16).toString('hex'),
    lastActiveAccountId: '',
    accountSwitchGuardMs: 0,
    accounts: {},
    stepOwners: {},
  };
}

function normalizeDiskState(raw) {
  const base = createEmptyDiskState();
  if (!raw || typeof raw !== 'object') return base;
  return {
    version: 2,
    ledgerSalt:
      typeof raw.ledgerSalt === 'string' && raw.ledgerSalt.length >= 16
        ? raw.ledgerSalt
        : base.ledgerSalt,
    lastActiveAccountId: typeof raw.lastActiveAccountId === 'string' ? raw.lastActiveAccountId : '',
    accountSwitchGuardMs: Number(raw.accountSwitchGuardMs || 0) || 0,
    accounts: raw.accounts && typeof raw.accounts === 'object' ? { ...raw.accounts } : {},
    stepOwners: raw.stepOwners && typeof raw.stepOwners === 'object' ? { ...raw.stepOwners } : {},
  };
}

function pruneOldStepOwners(state, nowMs = Date.now()) {
  const cutoff = nowMs - STEP_OWNER_RETENTION_MS;
  for (const [k, v] of Object.entries(state.stepOwners || {})) {
    const t = Number(v?.t || 0);
    if (t > 0 && t < cutoff) {
      delete state.stepOwners[k];
    }
  }
}

function loadDiskState({ force = false } = {}) {
  const filePath = getScopeStatePath();
  let mtimeMs = -1;
  let existed = false;
  try {
    if (existsSync(filePath)) {
      existed = true;
      mtimeMs = statSync(filePath).mtimeMs;
    }
  } catch {
    mtimeMs = -1;
  }

  if (!force && cachedDiskState && mtimeMs === cachedDiskMtimeMs) {
    return { state: cachedDiskState, existed };
  }

  let parsed = null;
  if (existed) {
    try {
      parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    } catch {
      parsed = null;
    }
  }
  const state = normalizeDiskState(parsed);
  cachedDiskState = state;
  cachedDiskMtimeMs = mtimeMs;
  return { state, existed: Boolean(parsed && typeof parsed === 'object') };
}

function persistDiskStateMerged(mutator) {
  const filePath = getScopeStatePath();
  const { state: fresh } = loadDiskState({ force: true });
  const next = mutator(fresh) || fresh;
  pruneOldStepOwners(next);
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    writeJsonAtomicSync(filePath, next);
    cachedDiskState = next;
    try {
      cachedDiskMtimeMs = statSync(filePath).mtimeMs;
    } catch {
      cachedDiskMtimeMs = Date.now();
    }
  } catch {
    cachedDiskState = next;
  }
  return next;
}

function computeAccountId(salt, emailRaw) {
  return `acc_${sha256HexLocal(`${salt}:${normalizeEmailForAccount(emailRaw)}`).slice(0, 20)}`;
}

function readTeamStateMatchingSteps(emailRaw) {
  const matched = new Map();
  const unmatched = new Set();
  if (!emailRaw || customScopeStateFile) return { matched, unmatched };
  try {
    if (!existsSync(CLOUD_TEAM_STATE_PATH)) return { matched, unmatched };
    const raw = JSON.parse(readFileSync(CLOUD_TEAM_STATE_PATH, 'utf8'));
    const binding = raw?.binding;
    const stamps = raw?.stepStamps;
    if (!binding || !stamps || typeof stamps !== 'object') return { matched, unmatched };
    const salt = String(binding.emailHashSalt || '');
    const expectedHash = String(binding.emailHash || '').trim().toLowerCase();
    const curHash = salt ? sha256HexLocal(`${salt}:${normalizeEmailForAccount(emailRaw)}`).toLowerCase() : '';
    const isSameAsBound = Boolean(expectedHash && curHash && curHash === expectedHash);
    for (const [k, v] of Object.entries(stamps)) {
      if (!v || typeof v !== 'object') continue;
      if (isSameAsBound) {
        if (v.s === 'm') matched.set(k, Number(v.t || 0));
        else if (v.s === 'u') unmatched.add(k);
      } else {
        if (v.s === 'm') unmatched.add(k);
      }
    }
  } catch {
    // Ignore team state read errors
  }
  return { matched, unmatched };
}

function normalizeRawBucket(rawObj, nowMs = Date.now()) {
  if (!rawObj || typeof rawObj !== 'object') return null;
  const resetMs = rawObj.resetTime ? Date.parse(String(rawObj.resetTime)) : NaN;
  const validResetMs = Number.isFinite(resetMs) && resetMs > 0 ? resetMs : 0;
  let frac = null;
  if (rawObj.disabled === true) {
    frac = 0;
  } else if (
    rawObj.remainingFraction !== undefined &&
    rawObj.remainingFraction !== null &&
    Number.isFinite(Number(rawObj.remainingFraction))
  ) {
    frac = Math.max(0, Math.min(1, Number(rawObj.remainingFraction)));
  } else if (validResetMs > nowMs) {
    // Proto3 omits 0.0 when quota is exhausted
    frac = 0;
  }
  if (frac === null) return null;
  return { remainingFraction: frac, resetTimeMs: validResetMs };
}

function extractGemini5hFallbackFromUserStatus(userStatus, nowMs = Date.now()) {
  const configs = userStatus?.cascadeModelConfigData?.clientModelConfigs;
  if (!Array.isArray(configs) || configs.length === 0) return null;
  let best = null;
  for (const cfg of configs) {
    if (!cfg || typeof cfg !== 'object') continue;
    const poolKey = classifyAccountPoolKey(
      cfg.modelId || cfg.modelOrAlias?.model || '',
      cfg.label || ''
    );
    if (poolKey !== 'gemini') continue;
    const norm = normalizeRawBucket(cfg.quotaInfo, nowMs);
    if (!norm) continue;
    if (!best || norm.remainingFraction < best.remainingFraction) {
      best = norm;
    }
  }
  return best;
}

/**
 * 从 `RetrieveUserQuotaSummary` 响应中提取 Gemini 组的 5H 与 Weekly 配额桶（忽略 Claude/3P 组）。
 */
export function extractGeminiBucketsFromQuotaSummary(rawSummary, nowMs = Date.now()) {
  const groups = rawSummary?.response?.groups || rawSummary?.groups || [];
  if (!Array.isArray(groups) || groups.length === 0) {
    return { fiveHour: null, weekly: null };
  }
  let fiveHour = null;
  let weekly = null;

  for (const group of groups) {
    if (!group || typeof group !== 'object') continue;
    const gName = String(group.displayName || '').toLowerCase();
    // Skip Claude / GPT / third-party groups
    if (/claude|gpt|third[-_\s]?party/.test(gName)) continue;
    const isGeminiGroup = /gemini|argon|carbon|neon|hydrogen|helium/.test(gName);
    const buckets = Array.isArray(group.buckets) ? group.buckets : [];
    for (const b of buckets) {
      if (!b || typeof b !== 'object') continue;
      const bId = String(b.bucketId || '').toLowerCase();
      const bName = String(b.displayName || '').toLowerCase();
      if (/^3p[-_]|claude|gpt/.test(bId) || /claude|gpt/.test(bName)) continue;
      if (!isGeminiGroup && !/gemini/.test(bId)) continue;

      const norm = normalizeRawBucket(b, nowMs);
      if (!norm) continue;

      const w = String(b.window || '').trim().toLowerCase();
      const is5h =
        w === '5h' ||
        /(?:^|[-_\s])5h(?:$|[-_\s])|five[-_\s]?hour/.test(`${w} ${bId} ${bName}`) ||
        (w === '' && norm.resetTimeMs > nowMs && norm.resetTimeMs - nowMs <= WEEKLY_WINDOW_THRESHOLD_MS);
      const isWeekly =
        !is5h &&
        (w === 'weekly' ||
          w === '7d' ||
          /week/.test(`${w} ${bId} ${bName}`) ||
          (norm.resetTimeMs > nowMs + WEEKLY_WINDOW_THRESHOLD_MS));

      if (is5h) {
        if (!fiveHour || norm.remainingFraction < fiveHour.remainingFraction) {
          fiveHour = norm;
        }
      } else if (isWeekly) {
        if (!weekly || norm.remainingFraction < weekly.remainingFraction) {
          weekly = norm;
        }
      }
    }
  }

  return { fiveHour, weekly };
}

export function observeCurrentAccountQuotaSummary(
  rawSummary,
  nowMs = Date.now(),
  { forced = false } = {}
) {
  const parsed = extractGeminiBucketsFromQuotaSummary(rawSummary, nowMs);
  if (parsed.fiveHour || parsed.weekly) {
    runtimeQuotaSummarySnapshot = {
      observedAtMs: nowMs,
      lastForceRefreshAtMs: forced ? nowMs : runtimeQuotaSummarySnapshot.lastForceRefreshAtMs || 0,
      fiveHour: parsed.fiveHour,
      weekly: parsed.weekly,
    };
  }
  return parsed;
}

/**
 * 被动接收现有 `GetUserStatus` 响应，更新内存账号画像与 Gemini 5H 兜底快照，并在账号切换时刷新隔离水位。
 */
export function observeCurrentAccountUserStatus(userStatus) {
  if (!userStatus || typeof userStatus !== 'object') return;
  const emailRaw = normalizeEmailForAccount(userStatus.email);
  if (!emailRaw || !emailRaw.includes('@')) return;

  const nowMs = Date.now();
  const tierId = String(userStatus.userTier?.id || '').trim();
  const tierName = String(userStatus.userTier?.name || userStatus.planStatus?.planInfo?.planName || '').trim();
  const tierShort = resolveTierShort(tierId, tierName);
  const gemini5hFallback = extractGemini5hFallbackFromUserStatus(userStatus, nowMs);

  const emailChanged = Boolean(runtimeAccountSnapshot.emailRaw && runtimeAccountSnapshot.emailRaw !== emailRaw);
  runtimeAccountSnapshot = {
    emailRaw,
    emailMasked: maskAccountEmail(emailRaw),
    accountLabel: extractAccountLocalName(userStatus.email),
    tierId,
    tierName,
    tierShort,
    observedAtMs: nowMs,
    gemini5hFallback,
  };
  if (emailChanged) {
    runtimeQuotaSummarySnapshot = {
      observedAtMs: 0,
      lastForceRefreshAtMs: 0,
      fiveHour: null,
      weekly: null,
    };
  }

  if (lsRuntimeEndpoint?.addr === 'test.invalid' && !customScopeStateFile) {
    return;
  }

  const { state, existed } = loadDiskState();
  const accountId = computeAccountId(state.ledgerSalt, emailRaw);
  const existingAcct = state.accounts[accountId];
  const isSwitch = Boolean(state.lastActiveAccountId && state.lastActiveAccountId !== accountId);

  if (!existed || !existingAcct || isSwitch || existingAcct.tierShort !== tierShort) {
    let initialGuardMs = nowMs - 60_000;
    if (!existed && gemini5hFallback?.resetTimeMs > nowMs) {
      const msLeft = gemini5hFallback.resetTimeMs - nowMs;
      if (msLeft <= WEEKLY_WINDOW_THRESHOLD_MS) {
        initialGuardMs = Math.max(
          nowMs - FIVE_HOURS_MS - 60_000,
          gemini5hFallback.resetTimeMs - FIVE_HOURS_MS - 60_000
        );
      }
    }

    persistDiskStateMerged((disk) => {
      const aid = computeAccountId(disk.ledgerSalt, emailRaw);
      const switched = Boolean(disk.lastActiveAccountId && disk.lastActiveAccountId !== aid);
      const prevAcct = disk.accounts[aid] || {};
      disk.accounts[aid] = {
        emailMasked: maskAccountEmail(emailRaw),
        tierShort: tierShort || prevAcct.tierShort || '',
        tierName: tierName || prevAcct.tierName || '',
        firstSeenMs: prevAcct.firstSeenMs || nowMs,
        lastSeenMs: nowMs,
        baselinesByWindow:
          prevAcct.baselinesByWindow && typeof prevAcct.baselinesByWindow === 'object'
            ? { ...prevAcct.baselinesByWindow }
            : {},
      };
      if (switched) {
        disk.accountSwitchGuardMs = nowMs - 30_000;
      } else if (!disk.accountSwitchGuardMs) {
        disk.accountSwitchGuardMs = initialGuardMs;
      }
      disk.lastActiveAccountId = aid;
      return disk;
    });
  }
}

/**
 * 扫描本地轨迹缓存，将新完成的 Step 一次性固化归属到当前登录账号。
 */
export function observeCurrentAccountSteps(cacheStore, resolveStepModel = null, { force = false } = {}) {
  if (typeof resolveStepModel === 'function') {
    lastResolverFn = resolveStepModel;
  }
  const emailRaw = runtimeAccountSnapshot.emailRaw;
  if (!emailRaw) return;
  if (lsRuntimeEndpoint?.addr === 'test.invalid' && !customScopeStateFile) {
    return;
  }

  const nowMs = Date.now();
  if (!force && nowMs - lastObserveStepsMs < OBSERVE_STEPS_THROTTLE_MS) return;
  lastObserveStepsMs = nowMs;

  const { state } = loadDiskState({ force });
  const accountId = computeAccountId(state.ledgerSalt, emailRaw);
  const guardMs = Number(state.accountSwitchGuardMs || 0);
  const teamRef = readTeamStateMatchingSteps(emailRaw);

  const entries =
    cacheStore && typeof cacheStore.listCachedTrajectoryEntries === 'function'
      ? cacheStore.listCachedTrajectoryEntries()
      : [];

  const newlyClaimed = {};
  let newCount = 0;

  for (const [rawCascadeId, entry] of entries) {
    if (!rawCascadeId || !entry || !Array.isArray(entry.steps) || entry.steps.length === 0) continue;
    const cascadeHash = sha256HexLocal(String(rawCascadeId).trim().toLowerCase()).slice(0, 32);
    for (const st of entry.steps) {
      if (!st) continue;
      const hasUsage =
        Number(st.inputTokens || 0) > 0 ||
        Number(st.cacheReadTokens || 0) > 0 ||
        Number(st.outputTokens || 0) > 0;
      if (!st.isComplete && !hasUsage) continue;
      const stepIndex = Number(st.stepIndex);
      const createdAtMs = Math.floor(Number(st.createdAtMs || 0));
      if (!Number.isInteger(stepIndex) || stepIndex < 0 || createdAtMs <= 0) continue;

      const key = `${cascadeHash}:${stepIndex}`;
      if (state.stepOwners[key]) continue;

      if (teamRef.matched.has(key)) {
        newlyClaimed[key] = { a: accountId, t: createdAtMs };
        newCount += 1;
        continue;
      }
      if (teamRef.unmatched.has(key)) {
        continue;
      }
      if (createdAtMs >= guardMs) {
        newlyClaimed[key] = { a: accountId, t: createdAtMs };
        newCount += 1;
      }
    }
  }

  if (newCount > 0) {
    persistDiskStateMerged((disk) => {
      for (const [k, v] of Object.entries(newlyClaimed)) {
        if (!disk.stepOwners[k]) {
          disk.stepOwners[k] = v;
        }
      }
      return disk;
    });
  }
}

function buildFilteredUsageEntriesForAccount(cacheStore, accountId, stepOwners, activeCascadeId = '') {
  const allLiveByLower = new Map();
  for (const [rawId, entry] of cacheStore.listCachedTrajectoryEntries()) {
    const cidLower = String(rawId || '').toLowerCase();
    if (!cidLower || !entry || typeof entry !== 'object') continue;
    const prev = allLiveByLower.get(cidLower);
    if (!prev || (entry.steps?.length || 0) > (prev.steps?.length || 0)) {
      allLiveByLower.set(cidLower, entry);
    }
  }

  const activeLower = String(activeCascadeId || '').toLowerCase();
  const filteredEntries = [];
  const ownedStepsFlat = [];

  for (const [cidLower, entry] of allLiveByLower.entries()) {
    const steps = Array.isArray(entry.steps) ? entry.steps : [];
    if (steps.length === 0) continue;
    const cascadeHash = sha256HexLocal(cidLower).slice(0, 32);
    const keptSteps = [];
    for (const st of steps) {
      if (!st || typeof st !== 'object') continue;
      const stepIndex = Number(st.stepIndex);
      if (!Number.isInteger(stepIndex) || stepIndex < 0) continue;
      const owner = stepOwners[`${cascadeHash}:${stepIndex}`];
      if (owner && owner.a === accountId) {
        keptSteps.push(st);
        ownedStepsFlat.push(st);
      }
    }
    if (keptSteps.length === 0) continue;
    const groupCascadeId = String(
      entry.rootConversationId || entry.parentConversationId || cidLower
    ).toLowerCase();
    const rootLive = allLiveByLower.get(groupCascadeId);
    filteredEntries.push({
      cascadeId: groupCascadeId,
      title: String(rootLive?.title || entry.title || '').trim(),
      appSource: entry.appSource || 'standalone',
      workspaceUri: String(rootLive?.workspaceUri || entry.workspaceUri || '').trim(),
      steps: keptSteps,
      isCurrentConv: Boolean(activeLower && (cidLower === activeLower || groupCascadeId === activeLower)),
    });
  }

  return { filteredEntries, ownedStepsFlat };
}

function roundMoney(v) {
  if (!Number.isFinite(v) || v < 0) return 0;
  return Math.round(v * 10000) / 10000;
}

function clampSaneUsd(v, minUsd, maxUsd) {
  if (!Number.isFinite(v) || v < minUsd || v > maxUsd) return null;
  return roundMoney(v);
}

function sumGeminiStepsSince(geminiSteps, startMs, nowMs, skewMs = CYCLE_START_SKEW_MS) {
  let usedUsd = 0;
  let usedTokens = 0;
  let calls = 0;
  for (const s of geminiSteps) {
    const billingMs = Number.isFinite(s.endMs) && s.endMs >= s.tMs ? s.endMs : s.tMs;
    if (billingMs >= startMs - skewMs && s.tMs <= nowMs + 60_000) {
      usedUsd += s.costUsd;
      usedTokens += s.tokens;
      calls += 1;
    }
  }
  return { usedUsd, usedTokens, calls };
}

/**
 * 统一的单周期（5H 或 周）Gemini 额度推算器：
 * 1. 严格只使用当前周期 `[effectiveStartMs, nowMs]` 内的 Gemini 消耗，绝不混入上一周期数据；
 * 2. 自动感知 Google 周期内提前清零/补额（例如 resetTime 不变但 remainingFraction 明显回升，
 *    或连续观测中剩余比例突然反弹），自动把统计起点切到重置时刻并重锚基线，避免旧消耗污染本轮估算；
 * 3. 当 `resetTime` 已过期或 `remainingFraction === 1` 且无 `resetTime`（全新满额空桶）时归零为 0 消耗。
 */
function computeGeminiCycleEstimate({
  windowKey,
  bucket,
  cycleDurationMs,
  minSaneUsd,
  maxSaneUsd,
  geminiSteps,
  prevBaseline,
  nowMs,
}) {
  if (!bucket) {
    return { estimate: null, nextBaseline: prevBaseline || null, baselineChanged: false };
  }

  const remainingFraction = Math.max(0, Math.min(1, Number(bucket.remainingFraction)));
  const usedFraction = Math.max(0, Math.min(1, 1 - remainingFraction));
  const resetTimeMs = Number(bucket.resetTimeMs || 0);
  const msUntilReset = resetTimeMs > nowMs ? resetTimeMs - nowMs : 0;
  const resetExpired = resetTimeMs > 0 && resetTimeMs <= nowMs;
  const isFreshFullBucket = resetTimeMs === 0 && remainingFraction >= 0.9999;

  const nominalCycleStartMs =
    resetTimeMs > nowMs
      ? resetTimeMs - cycleDurationMs
      : resetExpired
        ? resetTimeMs
        : nowMs;

  const resetBucketMs = resetTimeMs > 0 ? Math.round(resetTimeMs / 60_000) * 60_000 : 0;
  const prevResetBucketMs = Number(prevBaseline?.resetBucketMs || 0);
  const sameCycleAsPrev = Boolean(
    prevBaseline &&
      resetBucketMs > 0 &&
      prevResetBucketMs > 0 &&
      Math.abs(prevResetBucketMs - resetBucketMs) <= 5 * 60_000
  );

  // Track lowest observed remainingFraction inside the same cycle so any mid-cycle quota reset
  // (e.g., Google admin/bonus/proactive reset that keeps resetTime unchanged) is immediately detected.
  const prevMinRem = sameCycleAsPrev
    ? Number(
        prevBaseline?.minRemainingFraction ??
          prevBaseline?.lastRemainingFraction ??
          prevBaseline?.baseRemainingFraction ??
          1
      )
    : remainingFraction;
  const prevLastRem = sameCycleAsPrev
    ? Number(prevBaseline?.lastRemainingFraction ?? prevBaseline?.baseRemainingFraction ?? 1)
    : remainingFraction;
  const prevLastObservedAtMs = sameCycleAsPrev
    ? Number(prevBaseline?.lastObservedAtMs ?? prevBaseline?.observedAtMs ?? 0)
    : 0;

  let midCycleResetAtMs =
    sameCycleAsPrev && Number(prevBaseline?.midCycleResetAtMs || 0) > nominalCycleStartMs
      ? Number(prevBaseline.midCycleResetAtMs)
      : 0;
  let midCycleResetDetected = false;

  if (
    sameCycleAsPrev &&
    (remainingFraction > prevMinRem + RESET_REBOUND_THRESHOLD ||
      remainingFraction > prevLastRem + RESET_REBOUND_THRESHOLD)
  ) {
    // Quota jumped back UP inside the same resetTime window -> Google reset/replenished quota!
    // Cut off all spend prior to the last pre-reset observation (or right now if observed continuously).
    midCycleResetDetected = true;
    const prevAnchor = prevLastObservedAtMs > nominalCycleStartMs ? prevLastObservedAtMs : nowMs;
    midCycleResetAtMs = Math.max(midCycleResetAtMs, prevAnchor);
  }

  let effectiveCycleStartMs = Math.max(nominalCycleStartMs, midCycleResetAtMs);
  let cycleSum = isFreshFullBucket
    ? { usedUsd: 0, usedTokens: 0, calls: 0 }
    : sumGeminiStepsSince(
        geminiSteps,
        effectiveCycleStartMs,
        nowMs,
        midCycleResetAtMs > nominalCycleStartMs ? 0 : CYCLE_START_SKEW_MS
      );

  let baseline = prevBaseline || null;
  let baselineChanged = false;

  if (!sameCycleAsPrev || midCycleResetDetected) {
    // New natural cycle OR mid-cycle reset detected
    baseline = {
      resetBucketMs,
      baseRemainingFraction: remainingFraction,
      lastRemainingFraction: remainingFraction,
      minRemainingFraction: remainingFraction,
      baseUsedUsd: roundMoney(cycleSum.usedUsd),
      baseUsedTokens: cycleSum.usedTokens,
      observedAtMs: nowMs,
      lastObservedAtMs: nowMs,
      midCycleResetAtMs,
    };
    baselineChanged = true;
  } else {
    const nextMinRem = Math.min(prevMinRem, remainingFraction);
    const remMoved = Math.abs(prevLastRem - remainingFraction) >= 0.002;
    const minMoved = nextMinRem < prevMinRem - 0.002;
    if (remMoved || minMoved || !prevBaseline.lastObservedAtMs) {
      baseline = {
        ...prevBaseline,
        lastRemainingFraction: remainingFraction,
        minRemainingFraction: nextMinRem,
        lastObservedAtMs: nowMs,
      };
      baselineChanged = true;
    }
  }

  const cycleUsedUsd = cycleSum.usedUsd;
  const cycleUsedTokens = cycleSum.usedTokens;
  const cycleCalls = cycleSum.calls;

  const deltaFraction = Math.max(0, Number(baseline.baseRemainingFraction || 0) - remainingFraction);
  const deltaUsd = Math.max(0, cycleUsedUsd - Number(baseline.baseUsedUsd || 0));

  let estTotalUsd = null;
  let estTotalTokens = null;
  let estimateSource = 'pending';

  // Direct cycle formula: current cycle actual spend / usedFraction (strictly since effectiveCycleStartMs)
  if (usedFraction >= MIN_FRACTION_FOR_EST && cycleUsedUsd > 0) {
    const candidate = clampSaneUsd(cycleUsedUsd / usedFraction, minSaneUsd, maxSaneUsd);
    if (candidate !== null) {
      estTotalUsd = candidate;
      estTotalTokens = Math.round(cycleUsedTokens / usedFraction);
      estimateSource = 'window';
    }
  }

  const estRemainingUsd =
    estTotalUsd !== null ? roundMoney(estTotalUsd * remainingFraction) : null;

  return {
    estimate: {
      windowKey,
      available: true,
      remainingFraction,
      remainingPct: Math.round(remainingFraction * 1000) / 10,
      usedPct: Math.round(usedFraction * 1000) / 10,
      resetTimeMs,
      msUntilReset,
      cycleStartMs: effectiveCycleStartMs,
      midCycleResetAtMs: midCycleResetAtMs || 0,
      cycleUsedUsd: roundMoney(cycleUsedUsd),
      cycleUsedTokens,
      cycleCalls,
      estTotalUsd,
      estRemainingUsd,
      estTotalTokens,
      estimateSource,
      deltaUsd: roundMoney(deltaUsd),
      deltaPct: Math.round(deltaFraction * 1000) / 10,
    },
    nextBaseline: baseline,
    baselineChanged,
  };
}

/**
 * 将云端车队联合 Gemini 消耗与共享重置锚点叠加到本地单账号推算结果上：
 * - `cycleUsedUsd` 保持为**当前账号自己**在该周期（或重置点之后）的实际用量；
 * - `teamCycleUsedUsd` 为**整个拼车车队**在该周期（或重置点之后）的联合用量（本地未上报增量自动补齐且不重复计费）；
 * - `estTotalUsd` 按 `teamCycleUsedUsd / usedFraction` 推算整个车队的总额度；
 * - 若云端感知到更晚的周期内重置锚点（例如其他车友先触发了重置检测），自动同步裁剪本地统计起点并持久化基线。
 */
function applyTeamQuotaOverlay({
  result,
  teamWindow,
  teamName,
  bucket,
  cycleDurationMs,
  minSaneUsd,
  maxSaneUsd,
  geminiSteps,
  nowMs,
}) {
  if (!result?.estimate || !teamWindow) return result;
  const est = result.estimate;
  const remainingFraction = Number(est.remainingFraction);
  const usedFraction = Math.max(0, Math.min(1, 1 - remainingFraction));
  const resetTimeMs = Number(bucket?.resetTimeMs || est.resetTimeMs || 0);
  const isFreshFullBucket = resetTimeMs === 0 && remainingFraction >= 0.9999;

  // Synchronize shared mid-cycle reset anchor from cloud team state if newer
  let effectiveStartMs = Number(est.cycleStartMs || 0);
  let effectiveMidResetMs = Number(est.midCycleResetAtMs || 0);
  let localUsedUsd = Number(est.cycleUsedUsd || 0);
  let localTokens = Number(est.cycleUsedTokens || 0);
  let localCalls = Number(est.cycleCalls || 0);
  let nextBaseline = result.nextBaseline;
  let baselineChanged = Boolean(result.baselineChanged);

  const cloudMidResetMs = Number(teamWindow.midCycleResetAtMs || 0);
  if (!isFreshFullBucket && cloudMidResetMs > effectiveStartMs && cloudMidResetMs <= nowMs + 60_000) {
    effectiveStartMs = cloudMidResetMs;
    effectiveMidResetMs = Math.max(effectiveMidResetMs, cloudMidResetMs);
    const reSum = sumGeminiStepsSince(geminiSteps, effectiveStartMs, nowMs, 0);
    localUsedUsd = roundMoney(reSum.usedUsd);
    localTokens = reSum.usedTokens;
    localCalls = reSum.calls;
    if (nextBaseline) {
      nextBaseline = {
        ...nextBaseline,
        midCycleResetAtMs: effectiveMidResetMs,
        baseRemainingFraction: remainingFraction,
        lastRemainingFraction: remainingFraction,
        minRemainingFraction: remainingFraction,
        baseUsedUsd: localUsedUsd,
        baseUsedTokens: localTokens,
        lastObservedAtMs: nowMs,
      };
      baselineChanged = true;
    }
  }

  // Combine: other team members' cloud spend + max(local self spend, cloud self spend)
  // so un-uploaded local steps (within 5m sync window) are reflected immediately without double counting,
  // and multi-device self spend already uploaded to cloud is also preserved!
  const otherUsd = Math.max(0, Number(teamWindow.otherMembersGeminiUsedUsd || 0));
  const otherTok = Math.max(0, Number(teamWindow.otherMembersGeminiTokens || 0));
  const otherCalls = Math.max(0, Number(teamWindow.otherMembersGeminiCalls || 0));
  const cloudSelfUsd = Math.max(0, Number(teamWindow.selfGeminiUsedUsd || 0));
  const cloudSelfTok = Math.max(0, Number(teamWindow.selfGeminiTokens || 0));
  const cloudSelfCalls = Math.max(0, Number(teamWindow.selfGeminiCalls || 0));

  const effectiveSelfUsd = isFreshFullBucket ? 0 : Math.max(localUsedUsd, cloudSelfUsd);
  const effectiveSelfTok = isFreshFullBucket ? 0 : Math.max(localTokens, cloudSelfTok);
  const effectiveSelfCalls = isFreshFullBucket ? 0 : Math.max(localCalls, cloudSelfCalls);

  const teamUsedUsd = isFreshFullBucket ? 0 : roundMoney(otherUsd + effectiveSelfUsd);
  const teamTokens = isFreshFullBucket ? 0 : Math.round(otherTok + effectiveSelfTok);
  const teamCalls = isFreshFullBucket ? 0 : Math.round(otherCalls + effectiveSelfCalls);

  let estTotalUsd = null;
  let estTotalTokens = null;
  let estimateSource = 'pending';

  if (usedFraction >= MIN_FRACTION_FOR_EST && teamUsedUsd > 0) {
    const candidate = clampSaneUsd(teamUsedUsd / usedFraction, minSaneUsd, maxSaneUsd);
    if (candidate !== null) {
      estTotalUsd = candidate;
      estTotalTokens = Math.round(teamTokens / usedFraction);
      estimateSource = 'team_window';
    }
  }

  const estRemainingUsd =
    estTotalUsd !== null ? roundMoney(estTotalUsd * remainingFraction) : null;

  return {
    estimate: {
      ...est,
      cycleStartMs: effectiveStartMs,
      midCycleResetAtMs: effectiveMidResetMs,
      cycleUsedUsd: roundMoney(effectiveSelfUsd),
      cycleUsedTokens: effectiveSelfTok,
      cycleCalls: effectiveSelfCalls,
      teamScoped: true,
      teamName: String(teamName || ''),
      teamCycleUsedUsd: teamUsedUsd,
      teamCycleUsedTokens: teamTokens,
      teamCycleCalls: teamCalls,
      otherMembersUsedUsd: roundMoney(otherUsd),
      activeMembersInCycle: Math.max(
        Number(teamWindow.activeMembersInCycle || 0),
        effectiveSelfCalls > 0 ? 1 : 0
      ),
      estTotalUsd,
      estRemainingUsd,
      estTotalTokens,
      estimateSource,
    },
    nextBaseline,
    baselineChanged,
  };
}

/**
 * 构建当前登录账号的过滤消费统计，以及 Gemini 本周期 5H / 周额度实时推算。
 */
export async function getCurrentAccountScopeSummary({
  range = 'today',
  startMs = 0,
  endMs = 0,
  activeCascadeId = '',
  cacheStore = null,
  resolveStepModel = null,
  refreshUserStatus = true,
  forceRefreshQuota = false,
  quotaSummaryOverride = null,
  teamQuotaEstimateOverride = null,
  nowMs = Date.now(),
} = {}) {
  const userStatusTtlMs = forceRefreshQuota ? 0 : 15_000;
  if (
    refreshUserStatus &&
    lsRuntimeEndpoint?.addr !== 'test.invalid' &&
    (!runtimeAccountSnapshot.emailRaw || nowMs - runtimeAccountSnapshot.observedAtMs >= userStatusTtlMs)
  ) {
    try {
      const data = await callLsRpc('GetUserStatus', {}, 3500);
      if (data?.userStatus) {
        observeCurrentAccountUserStatus(data.userStatus);
      }
    } catch {
      // Fall back to last observed snapshot
    }
  }

  const manualForce = Boolean(forceRefreshQuota);
  const cached5hResetMs = Number(runtimeQuotaSummarySnapshot.fiveHour?.resetTimeMs || 0);
  const cachedWkResetMs = Number(runtimeQuotaSummarySnapshot.weekly?.resetTimeMs || 0);
  const lastForceAtMs =
    runtimeQuotaSummarySnapshot.lastForceRefreshAtMs || runtimeQuotaSummarySnapshot.observedAtMs || 0;
  // If a cached 5H or Weekly resetTime has just passed (and we haven't already forced a refresh after it),
  // perform ONE immediate forceRefresh so the UI picks up the newly reset quota right away.
  const resetJustPassed =
    (cached5hResetMs > 0 && nowMs >= cached5hResetMs + RESET_EXPIRY_GRACE_MS && lastForceAtMs < cached5hResetMs) ||
    (cachedWkResetMs > 0 && nowMs >= cachedWkResetMs + RESET_EXPIRY_GRACE_MS && lastForceAtMs < cachedWkResetMs);
  const autoForceDue =
    !manualForce &&
    Boolean(runtimeQuotaSummarySnapshot.observedAtMs) &&
    nowMs - lastForceAtMs >= AUTO_FORCE_QUOTA_INTERVAL_MS;
  const shouldForceUpstream = manualForce || resetJustPassed || autoForceDue;
  const quotaTtlMs = shouldForceUpstream ? 0 : QUOTA_LOCAL_CACHE_TTL_MS;

  if (quotaSummaryOverride) {
    observeCurrentAccountQuotaSummary(quotaSummaryOverride, nowMs, { forced: shouldForceUpstream });
  } else if (
    refreshUserStatus &&
    lsRuntimeEndpoint?.addr !== 'test.invalid' &&
    (!runtimeQuotaSummarySnapshot.observedAtMs ||
      nowMs - runtimeQuotaSummarySnapshot.observedAtMs >= quotaTtlMs)
  ) {
    try {
      const qData = await callLsRpc(
        'RetrieveUserQuotaSummary',
        { forceRefresh: shouldForceUpstream },
        shouldForceUpstream ? 6000 : 3500
      );
      if (qData) {
        observeCurrentAccountQuotaSummary(qData, nowMs, { forced: shouldForceUpstream });
      }
    } catch {
      // Fall back to GetUserStatus 5H snapshot if summary RPC unavailable
    }
  }

  if (!runtimeAccountSnapshot.emailRaw) {
    return {
      ok: true,
      available: false,
      account: null,
      geminiQuota: null,
      consumption: null,
      modelBreakdown: [],
    };
  }

  const activeCacheStore = cacheStore || getEndpointCacheStore(null);
  const resolver =
    typeof resolveStepModel === 'function'
      ? resolveStepModel
      : lastResolverFn || createStepModelResolver();

  observeCurrentAccountSteps(activeCacheStore, resolver, { force: true });

  const { state } = loadDiskState({ force: true });
  const accountId = computeAccountId(state.ledgerSalt, runtimeAccountSnapshot.emailRaw);
  const acctRecord = state.accounts[accountId] || {
    emailMasked: runtimeAccountSnapshot.emailMasked,
    tierShort: runtimeAccountSnapshot.tierShort,
    tierName: runtimeAccountSnapshot.tierName,
    baselinesByWindow: {},
  };

  const { filteredEntries, ownedStepsFlat } = buildFilteredUsageEntriesForAccount(
    activeCacheStore,
    accountId,
    state.stepOwners,
    activeCascadeId
  );

  // 1. Selected range consumption & model breakdown filtered to current account
  const agg = aggregateSelectedWindowUsage({
    filterOpts: { range, startMs, endMs },
    activeCascadeId,
    resolveStepModel: resolver,
    modelInputs: null,
    precollectedEntries: filteredEntries,
    endpoint: null,
  });

  // 2. Collect ONLY Gemini steps owned by current account for 5H & Weekly cycle calculations
  const geminiSteps = [];
  for (const st of ownedStepsFlat) {
    const tMs = Number(st.createdAtMs || 0);
    if (tMs <= 0) continue;
    const mInfo = resolver(st);
    const poolKey = classifyAccountPoolKey(
      mInfo?.modelId || st.responseModel || st.modelKey || '',
      mInfo?.label || st.modelDisplayName || '',
      mInfo?.family || ''
    );
    if (poolKey !== 'gemini') continue;
    const inTok = Math.max(0, Math.floor(Number(st.inputTokens || 0)));
    const cacheTok = Math.max(0, Math.floor(Number(st.cacheReadTokens || 0)));
    const outTok = Math.max(0, Math.floor(Number(st.outputTokens || 0)));
    const effectivePricing = resolveStepPricing(st, mInfo?.pricing);
    const rawCost = computeStepCost(st, effectivePricing);
    const durSec = Number(st.totalDurationSec || 0);
    const durationMs =
      Number.isFinite(durSec) && durSec > 0
        ? Math.min(Math.round(durSec * 1000), MAX_STEP_DURATION_MS)
        : 0;
    geminiSteps.push({
      tMs,
      endMs: tMs + durationMs,
      tokens: inTok + cacheTok + outTok,
      costUsd: Number.isFinite(rawCost) && rawCost > 0 ? rawCost : 0,
    });
  }

  const prevBaselines = acctRecord.baselinesByWindow || {};
  const fiveHourBucket =
    runtimeQuotaSummarySnapshot.fiveHour || runtimeAccountSnapshot.gemini5hFallback || null;
  const weeklyBucket = runtimeQuotaSummarySnapshot.weekly || null;

  let fhResult = computeGeminiCycleEstimate({
    windowKey: '5h',
    bucket: fiveHourBucket,
    cycleDurationMs: FIVE_HOURS_MS,
    minSaneUsd: MIN_SANE_5H_USD,
    maxSaneUsd: MAX_SANE_5H_USD,
    geminiSteps,
    prevBaseline: prevBaselines['5h'],
    nowMs,
  });

  let wkResult = computeGeminiCycleEstimate({
    windowKey: 'weekly',
    bucket: weeklyBucket,
    cycleDurationMs: SEVEN_DAYS_MS,
    minSaneUsd: MIN_SANE_WEEK_USD,
    maxSaneUsd: MAX_SANE_WEEK_USD,
    geminiSteps,
    prevBaseline: prevBaselines.weekly,
    nowMs,
  });

  // 3. If current signed-in account matches the bound carpool team, fetch team-wide cycle spend
  // & synchronized reset anchors so estimated total reflects the whole carpool while cycleUsedUsd
  // still shows this account's own spend!
  let teamQuotaMeta = null;
  const teamWindowsReq = [];
  if (fiveHourBucket) {
    teamWindowsReq.push({
      windowKey: '5h',
      remainingFraction: fiveHourBucket.remainingFraction,
      resetTimeMs: fiveHourBucket.resetTimeMs,
      cycleDurationMs: FIVE_HOURS_MS,
      clientMidCycleResetAtMs: fhResult.estimate?.midCycleResetAtMs || 0,
    });
  }
  if (weeklyBucket) {
    teamWindowsReq.push({
      windowKey: 'weekly',
      remainingFraction: weeklyBucket.remainingFraction,
      resetTimeMs: weeklyBucket.resetTimeMs,
      cycleDurationMs: SEVEN_DAYS_MS,
      clientMidCycleResetAtMs: wkResult.estimate?.midCycleResetAtMs || 0,
    });
  }

  if (teamWindowsReq.length > 0) {
    let teamRes = null;
    if (teamQuotaEstimateOverride && typeof teamQuotaEstimateOverride === 'object') {
      teamRes = teamQuotaEstimateOverride;
    } else if (lsRuntimeEndpoint?.addr !== 'test.invalid' && !customScopeStateFile) {
      teamRes = await fetchCloudTeamQuotaEstimate({
        emailRaw: runtimeAccountSnapshot.emailRaw,
        windows: teamWindowsReq,
        force: Boolean(forceRefreshQuota),
      }).catch(() => null);
    }

    if (teamRes?.ok && teamRes.windows && typeof teamRes.windows === 'object') {
      teamQuotaMeta = {
        teamScoped: true,
        teamId: String(teamRes.teamId || ''),
        teamName: String(teamRes.teamName || ''),
      };
      if (teamRes.windows['5h']) {
        fhResult = applyTeamQuotaOverlay({
          result: fhResult,
          teamWindow: teamRes.windows['5h'],
          teamName: teamRes.teamName,
          bucket: fiveHourBucket,
          cycleDurationMs: FIVE_HOURS_MS,
          minSaneUsd: MIN_SANE_5H_USD,
          maxSaneUsd: MAX_SANE_5H_USD,
          geminiSteps,
          nowMs,
        });
      }
      if (teamRes.windows.weekly) {
        wkResult = applyTeamQuotaOverlay({
          result: wkResult,
          teamWindow: teamRes.windows.weekly,
          teamName: teamRes.teamName,
          bucket: weeklyBucket,
          cycleDurationMs: SEVEN_DAYS_MS,
          minSaneUsd: MIN_SANE_WEEK_USD,
          maxSaneUsd: MAX_SANE_WEEK_USD,
          geminiSteps,
          nowMs,
        });
      }
    }
  }

  if (
    (fhResult.baselineChanged || wkResult.baselineChanged) &&
    (lsRuntimeEndpoint?.addr !== 'test.invalid' || customScopeStateFile)
  ) {
    persistDiskStateMerged((disk) => {
      const a = disk.accounts[accountId];
      if (a) {
        a.baselinesByWindow = {
          ...(a.baselinesByWindow || {}),
          ...(fhResult.nextBaseline ? { '5h': fhResult.nextBaseline } : {}),
          ...(wkResult.nextBaseline ? { weekly: wkResult.nextBaseline } : {}),
        };
        a.lastSeenMs = nowMs;
      }
      return disk;
    });
  }

  return {
    ok: true,
    available: true,
    account: {
      accountId,
      emailMasked: runtimeAccountSnapshot.emailMasked,
      accountLabel: runtimeAccountSnapshot.accountLabel || runtimeAccountSnapshot.emailMasked,
      tierShort: runtimeAccountSnapshot.tierShort,
      tierName: runtimeAccountSnapshot.tierName,
      observedAtMs: runtimeAccountSnapshot.observedAtMs,
      ownedStepCount: ownedStepsFlat.length,
    },
    geminiQuota: {
      teamScoped: Boolean(teamQuotaMeta?.teamScoped),
      teamName: teamQuotaMeta?.teamName || '',
      fiveHour: fhResult.estimate,
      weekly: wkResult.estimate,
    },
    consumption: {
      selectedRange: {
        key: agg.selectedWindow.key,
        label: agg.selectedWindow.label,
        startMs: agg.trendStartMs,
        endMs: agg.trendEndMs,
      },
      session: agg.finalizedSelectedSession,
      account: agg.finalizedSelectedAccount,
      trendSeries: agg.trendSeries,
      sourcesBreakdown: agg.sourcesBreakdown,
      topConversations: agg.topConversations || [],
      topWorkspaces: agg.topWorkspaces || [],
    },
    modelBreakdown: agg.modelBreakdown || [],
  };
}

/**
 * 轻量只读同步：在打开「车队」标签页查看本周期时，用 LS 本地缓存（forceRefresh: false，不增加 Google 风控请求）
 * 将当前登录账号的 5H / 周额度快照同步至云端 `team_quota_windows`，确保红线百分比实时准确。
 */
const BACKGROUND_FORCE_QUOTA_INTERVAL_MS = 15 * 60_000;

export async function syncTeamQuotaSnapshotReadOnly({ force = false, background = false, nowMs = Date.now() } = {}) {
  if (lsRuntimeEndpoint?.addr === 'test.invalid' || customScopeStateFile) {
    return { ok: false, skipped: true };
  }
  if (force || !runtimeAccountSnapshot.emailRaw || nowMs - runtimeAccountSnapshot.observedAtMs >= 15_000) {
    try {
      const data = await callLsRpc('GetUserStatus', {}, 2500);
      if (data?.userStatus) observeCurrentAccountUserStatus(data.userStatus);
    } catch {
      // ignore
    }
  }
  if (!runtimeAccountSnapshot.emailRaw) {
    return { ok: false, skipped: true };
  }
  const cached5hResetMs = Number(runtimeQuotaSummarySnapshot.fiveHour?.resetTimeMs || 0);
  const cachedWkResetMs = Number(runtimeQuotaSummarySnapshot.weekly?.resetTimeMs || 0);
  const lastForceAtMs =
    runtimeQuotaSummarySnapshot.lastForceRefreshAtMs || runtimeQuotaSummarySnapshot.observedAtMs || 0;
  const resetJustPassed =
    (cached5hResetMs > 0 && nowMs >= cached5hResetMs + RESET_EXPIRY_GRACE_MS && lastForceAtMs < cached5hResetMs) ||
    (cachedWkResetMs > 0 && nowMs >= cachedWkResetMs + RESET_EXPIRY_GRACE_MS && lastForceAtMs < cachedWkResetMs);
  const bgForceDue =
    background &&
    (!lastForceAtMs || nowMs - lastForceAtMs >= BACKGROUND_FORCE_QUOTA_INTERVAL_MS);
  const shouldForce = resetJustPassed || bgForceDue;
  if (
    force ||
    shouldForce ||
    !runtimeQuotaSummarySnapshot.observedAtMs ||
    nowMs - runtimeQuotaSummarySnapshot.observedAtMs >= QUOTA_LOCAL_CACHE_TTL_MS
  ) {
    try {
      const qData = await callLsRpc(
        'RetrieveUserQuotaSummary',
        { forceRefresh: shouldForce },
        shouldForce ? 5000 : 2500
      );
      if (qData) {
        observeCurrentAccountQuotaSummary(qData, nowMs, { forced: shouldForce });
      }
    } catch {
      // ignore
    }
  }
  const windows = [];
  const fiveHourBucket =
    runtimeQuotaSummarySnapshot.fiveHour || runtimeAccountSnapshot.gemini5hFallback || null;
  const weeklyBucket = runtimeQuotaSummarySnapshot.weekly || null;
  if (fiveHourBucket) {
    windows.push({
      windowKey: '5h',
      remainingFraction: fiveHourBucket.remainingFraction,
      resetTimeMs: fiveHourBucket.resetTimeMs,
      cycleDurationMs: FIVE_HOURS_MS,
    });
  }
  if (weeklyBucket) {
    windows.push({
      windowKey: 'weekly',
      remainingFraction: weeklyBucket.remainingFraction,
      resetTimeMs: weeklyBucket.resetTimeMs,
      cycleDurationMs: SEVEN_DAYS_MS,
    });
  }
  if (windows.length === 0) return { ok: false, skipped: true };
  return fetchCloudTeamQuotaEstimate({
    emailRaw: runtimeAccountSnapshot.emailRaw,
    windows,
    force: Boolean(force || shouldForce),
  }).catch(() => ({ ok: false }));
}

registerBackgroundQuotaSyncHandler(syncTeamQuotaSnapshotReadOnly);
