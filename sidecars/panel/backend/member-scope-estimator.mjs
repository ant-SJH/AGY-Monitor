/**
 * @fileoverview 当前登录账号独立用量分账与本次 5H / 周额度推算引擎 (`current-account-scope.mjs`)。
 *
 * 职责与边界：
 * 1. 零新增宿主 RPC：被动复用现有 `GetUserStatus` 响应中的当前登录账号邮箱、套餐档位及模型池配额状态；
 * 2. 零明文邮箱落盘、零通用遥测泄漏：本地加盐 SHA-256 固化 Step 归属至独立文件 `current_account_scope.json`，
 *    不污染 `/api/telemetry` 通用载荷，不修改上游 SQLite Schema；
 * 3. 本次 5H 实时推算（模式 B）：结合 `resetTime` 精确锁定当前 5H 窗口，通过窗口内剩余比例变化 (`Δremaining`)
 *    与当前账号真实消耗 (`Δcost`) 实时反推本次 5H 等效美元容量与剩余可用估值；
 * 4. 本周用量与周额度预估：统计当前账号自然周（周一 00:00 至今）真实消耗，支持按 5H 推算自动估算或手动调整周参考上限。
 */

import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DATA_DIR, lsRuntimeEndpoint } from './config.mjs';
import { writeJsonAtomicSync } from './fs-atomic.mjs';
import { getEndpointCacheStore } from './endpoint-registry.mjs';
import { callLsRpc } from './ls-rpc.mjs';
import { computeStepCost, createStepModelResolver } from './model-pricing.mjs';
import { aggregateSelectedWindowUsage } from './usage-aggregator.mjs';

const ACCOUNT_SCOPE_STATE_FILE = join(DATA_DIR, 'current_account_scope.json');
const CLOUD_TEAM_STATE_PATH = join(DATA_DIR, 'cloud_team_state.json');

const FIVE_HOURS_MS = 5 * 3_600_000;
const WEEKLY_RESET_THRESHOLD_MS = 5.5 * 3_600_000;
const STEP_OWNER_RETENTION_MS = 45 * 86_400_000;
const OBSERVE_STEPS_THROTTLE_MS = 2_500;
const MIN_FRACTION_DELTA_FOR_EST = 0.005;
const MIN_SANE_5H_USD = 0.5;
const MAX_SANE_5H_USD = 10_000;
const DEFAULT_WEEKLY_MULTIPLIER = 7;

let customScopeStateFile = '';
let cachedDiskState = null;
let cachedDiskMtimeMs = -1;
let lastObserveStepsMs = 0;

/** @type {{ emailRaw: string, emailMasked: string, tierId: string, tierName: string, tierShort: string, observedAtMs: number, pools: Array<{ poolKey: string, label: string, remainingFraction: number, resetTimeMs: number, modelCount: number }> }} */
let runtimeAccountSnapshot = {
  emailRaw: '',
  emailMasked: '',
  tierId: '',
  tierName: '',
  tierShort: '',
  observedAtMs: 0,
  pools: [],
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
    tierId: '',
    tierName: '',
    tierShort: '',
    observedAtMs: 0,
    pools: [],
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

function resolveTierShort(tierId, tierName) {
  const combined = `${String(tierId || '')} ${String(tierName || '')}`.toLowerCase();
  if (combined.includes('ultra')) return 'Ultra';
  if (combined.includes('pro')) return 'Pro';
  if (combined.includes('team') || combined.includes('enterprise')) return 'Team';
  if (combined.includes('free')) return 'Free';
  return '';
}

function defaultWeeklyBudgetForTier(tierShort) {
  if (tierShort === 'Ultra') return 600;
  if (tierShort === 'Pro') return 120;
  if (tierShort === 'Team') return 200;
  return 30;
}

export function classifyAccountPoolKey(rawModelId, rawLabel = '', rawFamily = '') {
  const text = `${String(rawModelId || '')} ${String(rawLabel || '')} ${String(rawFamily || '')}`.toLowerCase();
  if (/claude|opus|sonnet|haiku|fable/.test(text)) return 'claude';
  if (/gemini|neon|carbon|argon|hydrogen|helix|orchestrator/.test(text)) return 'gemini';
  return 'other';
}

function getPoolDisplayLabel(poolKey) {
  if (poolKey === 'gemini') return 'Gemini';
  if (poolKey === 'claude') return 'Claude';
  return 'Other';
}

function createEmptyDiskState() {
  return {
    version: 1,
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
    version: 1,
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
        // Steps proven to belong to the bound team email do NOT belong to a different email
        if (v.s === 'm') unmatched.add(k);
      }
    }
  } catch {
    // Ignore team state read errors
  }
  return { matched, unmatched };
}

function extractPoolsFromUserStatus(userStatus) {
  const configs = userStatus?.cascadeModelConfigData?.clientModelConfigs;
  if (!Array.isArray(configs) || configs.length === 0) return [];
  const byPool = new Map();
  for (const cfg of configs) {
    if (!cfg || typeof cfg !== 'object') continue;
    const qi = cfg.quotaInfo;
    if (!qi || typeof qi !== 'object') continue;
    const resetMs = qi.resetTime ? Date.parse(String(qi.resetTime)) : NaN;
    const hasFrac = qi.remainingFraction !== undefined && qi.remainingFraction !== null && Number.isFinite(Number(qi.remainingFraction));
    if (!hasFrac && !Number.isFinite(resetMs)) continue;
    const frac = hasFrac ? Math.max(0, Math.min(1, Number(qi.remainingFraction))) : 0;
    const poolKey = classifyAccountPoolKey(
      cfg.modelId || cfg.modelOrAlias?.model || '',
      cfg.label || ''
    );
    const prev = byPool.get(poolKey);
    if (!prev) {
      byPool.set(poolKey, {
        poolKey,
        label: getPoolDisplayLabel(poolKey),
        remainingFraction: frac,
        resetTimeMs: Number.isFinite(resetMs) ? resetMs : 0,
        modelCount: 1,
      });
    } else {
      prev.modelCount += 1;
      if (frac < prev.remainingFraction) {
        prev.remainingFraction = frac;
        if (Number.isFinite(resetMs) && resetMs > 0) prev.resetTimeMs = resetMs;
      } else if (prev.resetTimeMs <= 0 && Number.isFinite(resetMs) && resetMs > 0) {
        prev.resetTimeMs = resetMs;
      }
    }
  }
  const order = { gemini: 0, claude: 1, other: 2 };
  return Array.from(byPool.values()).sort(
    (a, b) => (order[a.poolKey] ?? 9) - (order[b.poolKey] ?? 9)
  );
}

/**
 * 被动接收现有 `GetUserStatus` 响应，更新内存账号画像与配额池快照，并在账号切换时刷新隔离水位。
 *
 * @param {object|null} userStatus
 */
export function observeCurrentAccountUserStatus(userStatus) {
  if (!userStatus || typeof userStatus !== 'object') return;
  const emailRaw = normalizeEmailForAccount(userStatus.email);
  if (!emailRaw || !emailRaw.includes('@')) return;

  const nowMs = Date.now();
  const tierId = String(userStatus.userTier?.id || '').trim();
  const tierName = String(userStatus.userTier?.name || userStatus.planStatus?.planInfo?.planName || '').trim();
  const tierShort = resolveTierShort(tierId, tierName);
  const pools = extractPoolsFromUserStatus(userStatus);

  runtimeAccountSnapshot = {
    emailRaw,
    emailMasked: maskAccountEmail(emailRaw),
    tierId,
    tierName,
    tierShort,
    observedAtMs: nowMs,
    pools,
  };

  if (lsRuntimeEndpoint?.addr === 'test.invalid' && !customScopeStateFile) {
    return;
  }

  const { state, existed } = loadDiskState();
  const accountId = computeAccountId(state.ledgerSalt, emailRaw);
  const existingAcct = state.accounts[accountId];
  const isSwitch = Boolean(state.lastActiveAccountId && state.lastActiveAccountId !== accountId);

  if (!existed || !existingAcct || isSwitch || existingAcct.tierShort !== tierShort) {
    // First-ever install: allow attributing steps in the current active 5H window (up to 5h back)
    let initialGuardMs = nowMs - 60_000;
    if (!existed && pools.length > 0) {
      let earliestWinStart = nowMs - FIVE_HOURS_MS;
      for (const p of pools) {
        if (p.resetTimeMs > nowMs && p.resetTimeMs - nowMs <= WEEKLY_RESET_THRESHOLD_MS) {
          earliestWinStart = Math.min(earliestWinStart, p.resetTimeMs - FIVE_HOURS_MS);
        }
      }
      initialGuardMs = Math.max(nowMs - FIVE_HOURS_MS, earliestWinStart);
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
        customWeeklyBudgetUsd: Number(prevAcct.customWeeklyBudgetUsd || 0) || 0,
        lastEst5hByPool:
          prevAcct.lastEst5hByPool && typeof prevAcct.lastEst5hByPool === 'object'
            ? { ...prevAcct.lastEst5hByPool }
            : {},
        baselinesByPool:
          prevAcct.baselinesByPool && typeof prevAcct.baselinesByPool === 'object'
            ? { ...prevAcct.baselinesByPool }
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
 *
 * @param {object} cacheStore
 * @param {(step: object) => any} [resolveStepModel]
 * @param {{ force?: boolean }} [opts]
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
      if (!st || !st.isComplete) continue;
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

function getStartOfLocalWeekMs(nowMs = Date.now()) {
  const d = new Date(nowMs);
  const day = d.getDay(); // 0=Sun, 1=Mon
  const diffToMon = day === 0 ? -6 : 1 - day;
  d.setDate(d.getDate() + diffToMon);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function getNextMondayMs(nowMs = Date.now()) {
  return getStartOfLocalWeekMs(nowMs) + 7 * 86_400_000;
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

function clampSane5hUsd(v) {
  if (!Number.isFinite(v) || v < MIN_SANE_5H_USD || v > MAX_SANE_5H_USD) return null;
  return roundMoney(v);
}

/**
 * 构建当前登录账号的过滤消费统计、本次 5H 实时推算与本周额度预估。
 */
export async function getCurrentAccountScopeSummary({
  range = 'today',
  startMs = 0,
  endMs = 0,
  activeCascadeId = '',
  cacheStore = null,
  resolveStepModel = null,
  refreshUserStatus = true,
  nowMs = Date.now(),
} = {}) {
  // Refresh passive GetUserStatus if stale (>20s) in live runtime so 5H fraction is always fresh
  if (
    refreshUserStatus &&
    lsRuntimeEndpoint?.addr !== 'test.invalid' &&
    (!runtimeAccountSnapshot.emailRaw || nowMs - runtimeAccountSnapshot.observedAtMs > 20_000)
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

  if (!runtimeAccountSnapshot.emailRaw) {
    return {
      ok: true,
      available: false,
      account: null,
      fiveHour: null,
      weekly: null,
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
    customWeeklyBudgetUsd: 0,
    lastEst5hByPool: {},
    baselinesByPool: {},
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
    modelInputs: null, // Bypass global snapshot cache to avoid polluting all-local cache
    precollectedEntries: filteredEntries,
    endpoint: null,
  });

  // 2. Compute per-pool 5H spend & weekly spend for current account
  const weekStartMs = getStartOfLocalWeekMs(nowMs);
  const nextWeekResetMs = getNextMondayMs(nowMs);
  const pools = runtimeAccountSnapshot.pools || [];

  const poolWindowRanges = new Map();
  for (const p of pools) {
    const msUntilReset = p.resetTimeMs > nowMs ? p.resetTimeMs - nowMs : 0;
    const isWeeklyLimited = msUntilReset > WEEKLY_RESET_THRESHOLD_MS;
    const winStartMs =
      !isWeeklyLimited && p.resetTimeMs > nowMs ? p.resetTimeMs - FIVE_HOURS_MS : nowMs - FIVE_HOURS_MS;
    poolWindowRanges.set(p.poolKey, { winStartMs, isWeeklyLimited, msUntilReset });
  }

  const poolSpend5h = new Map();
  let total5hUsedUsd = 0;
  let total5hUsedTokens = 0;
  let total5hCalls = 0;
  let weekUsedUsd = 0;
  let weekUsedTokens = 0;
  let weekCalls = 0;

  for (const st of ownedStepsFlat) {
    const tMs = Number(st.createdAtMs || 0);
    if (tMs <= 0) continue;
    const mInfo = resolver(st);
    const inTok = Math.max(0, Math.floor(Number(st.inputTokens || 0)));
    const cacheTok = Math.max(0, Math.floor(Number(st.cacheReadTokens || 0)));
    const outTok = Math.max(0, Math.floor(Number(st.outputTokens || 0)));
    const stepTok = inTok + cacheTok + outTok;
    const rawCost = computeStepCost(st, mInfo?.pricing);
    const stepCost = Number.isFinite(rawCost) && rawCost > 0 ? rawCost : 0;

    if (tMs >= weekStartMs && tMs <= nowMs + 60_000) {
      weekUsedUsd += stepCost;
      weekUsedTokens += stepTok;
      weekCalls += 1;
    }

    const poolKey = classifyAccountPoolKey(
      mInfo?.modelId || st.responseModel || st.modelKey || '',
      mInfo?.label || st.modelDisplayName || '',
      mInfo?.family || ''
    );
    const pWin = poolWindowRanges.get(poolKey);
    const winStart = pWin ? pWin.winStartMs : nowMs - FIVE_HOURS_MS;
    if (tMs >= winStart && tMs <= nowMs + 60_000) {
      const cur = poolSpend5h.get(poolKey) || { usd: 0, tokens: 0, calls: 0 };
      cur.usd += stepCost;
      cur.tokens += stepTok;
      cur.calls += 1;
      poolSpend5h.set(poolKey, cur);
      total5hUsedUsd += stepCost;
      total5hUsedTokens += stepTok;
      total5hCalls += 1;
    }
  }

  // 3. Mode B 5H estimation per pool (delta-first, then window, then cached)
  const nextBaselines = { ...(acctRecord.baselinesByPool || {}) };
  const nextLastEst5h = { ...(acctRecord.lastEst5hByPool || {}) };
  let stateChanged = false;

  const poolEstimates = pools.map((p) => {
    const { winStartMs, isWeeklyLimited, msUntilReset } = poolWindowRanges.get(p.poolKey);
    const spend = poolSpend5h.get(p.poolKey) || { usd: 0, tokens: 0, calls: 0 };
    const usedFraction = Math.max(0, Math.min(1, 1 - p.remainingFraction));
    const resetBucketMs = p.resetTimeMs > 0 ? Math.round(p.resetTimeMs / 60_000) * 60_000 : 0;

    let baseline = nextBaselines[p.poolKey] || null;
    if (
      !baseline ||
      Math.abs(Number(baseline.resetBucketMs || 0) - resetBucketMs) > 5 * 60_000 ||
      p.remainingFraction > Number(baseline.baseRemainingFraction || 0) + 0.02
    ) {
      baseline = {
        resetBucketMs,
        baseRemainingFraction: p.remainingFraction,
        baseUsedUsd: roundMoney(spend.usd),
        baseUsedTokens: spend.tokens,
        observedAtMs: nowMs,
      };
      nextBaselines[p.poolKey] = baseline;
      stateChanged = true;
    }

    const deltaFraction = Math.max(0, Number(baseline.baseRemainingFraction || 0) - p.remainingFraction);
    const deltaUsd = Math.max(0, spend.usd - Number(baseline.baseUsedUsd || 0));
    const deltaTokens = Math.max(0, spend.tokens - Number(baseline.baseUsedTokens || 0));

    let estTotalUsd = null;
    let estTotalTokens = null;
    let estimateSource = 'pending';

    if (!isWeeklyLimited && deltaFraction >= MIN_FRACTION_DELTA_FOR_EST && deltaUsd > 0) {
      const candidate = clampSane5hUsd(deltaUsd / deltaFraction);
      if (candidate !== null) {
        estTotalUsd = candidate;
        estTotalTokens = Math.round(deltaTokens / deltaFraction);
        estimateSource = 'delta';
      }
    }
    if (
      estTotalUsd === null &&
      !isWeeklyLimited &&
      usedFraction >= MIN_FRACTION_DELTA_FOR_EST &&
      spend.usd > 0
    ) {
      const candidate = clampSane5hUsd(spend.usd / usedFraction);
      if (candidate !== null) {
        estTotalUsd = candidate;
        estTotalTokens = Math.round(spend.tokens / usedFraction);
        estimateSource = 'window';
      }
    }
    if (estTotalUsd !== null) {
      const prevCached = nextLastEst5h[p.poolKey];
      if (!prevCached || Math.abs(Number(prevCached.usd || 0) - estTotalUsd) > 0.05) {
        nextLastEst5h[p.poolKey] = {
          usd: estTotalUsd,
          tokens: estTotalTokens || 0,
          updatedAtMs: nowMs,
        };
        stateChanged = true;
      }
    } else if (nextLastEst5h[p.poolKey]?.usd > 0) {
      estTotalUsd = roundMoney(Number(nextLastEst5h[p.poolKey].usd));
      estTotalTokens = Number(nextLastEst5h[p.poolKey].tokens || 0) || null;
      estimateSource = 'cached';
    }

    const estRemainingUsd =
      estTotalUsd !== null ? roundMoney(estTotalUsd * p.remainingFraction) : null;

    return {
      poolKey: p.poolKey,
      label: p.label,
      remainingFraction: p.remainingFraction,
      remainingPct: Math.round(p.remainingFraction * 1000) / 10,
      usedPct: Math.round(usedFraction * 1000) / 10,
      resetTimeMs: p.resetTimeMs,
      msUntilReset,
      windowStartMs: winStartMs,
      isWeeklyLimited,
      windowUsedUsd: roundMoney(spend.usd),
      windowUsedTokens: spend.tokens,
      windowCalls: spend.calls,
      est5hTotalUsd: estTotalUsd,
      est5hRemainingUsd: estRemainingUsd,
      est5hTotalTokens: estTotalTokens,
      estimateSource,
    };
  });

  if (stateChanged && (lsRuntimeEndpoint?.addr !== 'test.invalid' || customScopeStateFile)) {
    persistDiskStateMerged((disk) => {
      const a = disk.accounts[accountId];
      if (a) {
        a.baselinesByPool = nextBaselines;
        a.lastEst5hByPool = nextLastEst5h;
        a.lastSeenMs = nowMs;
      }
      return disk;
    });
  }

  // 4. Weekly quota estimate
  const customWeeklyUsd = Number(acctRecord.customWeeklyBudgetUsd || 0);
  const primaryPoolForWeek =
    poolEstimates.find((p) => p.poolKey === 'gemini' && p.est5hTotalUsd > 0) ||
    poolEstimates.find((p) => p.est5hTotalUsd > 0) ||
    null;

  let estWeekTotalUsd = 0;
  let weeklySource = 'tier_default';
  if (customWeeklyUsd > 0) {
    estWeekTotalUsd = roundMoney(customWeeklyUsd);
    weeklySource = 'manual';
  } else if (primaryPoolForWeek && primaryPoolForWeek.est5hTotalUsd > 0) {
    estWeekTotalUsd = roundMoney(primaryPoolForWeek.est5hTotalUsd * DEFAULT_WEEKLY_MULTIPLIER);
    weeklySource = 'derived_5h';
  } else {
    estWeekTotalUsd = defaultWeeklyBudgetForTier(runtimeAccountSnapshot.tierShort);
    weeklySource = 'tier_default';
  }

  const weekUsedPct =
    estWeekTotalUsd > 0 ? Math.min(100, Math.round((weekUsedUsd / estWeekTotalUsd) * 1000) / 10) : 0;
  const weekRemainingUsd = roundMoney(Math.max(0, estWeekTotalUsd - weekUsedUsd));
  const daysElapsedInWeek = Math.max(1, (nowMs - weekStartMs) / 86_400_000);
  const dailyAvgUsd = roundMoney(weekUsedUsd / daysElapsedInWeek);
  const estDaysLeft =
    dailyAvgUsd > 0.01 ? Math.round((weekRemainingUsd / dailyAvgUsd) * 10) / 10 : null;

  return {
    ok: true,
    available: true,
    account: {
      accountId,
      emailMasked: runtimeAccountSnapshot.emailMasked,
      tierShort: runtimeAccountSnapshot.tierShort,
      tierName: runtimeAccountSnapshot.tierName,
      observedAtMs: runtimeAccountSnapshot.observedAtMs,
      ownedStepCount: ownedStepsFlat.length,
    },
    fiveHour: {
      windowUsedUsd: roundMoney(total5hUsedUsd),
      windowUsedTokens: total5hUsedTokens,
      windowCalls: total5hCalls,
      pools: poolEstimates,
    },
    weekly: {
      weekStartMs,
      nextWeekResetMs,
      msUntilWeekReset: Math.max(0, nextWeekResetMs - nowMs),
      usedUsd: roundMoney(weekUsedUsd),
      usedTokens: weekUsedTokens,
      calls: weekCalls,
      estTotalUsd: estWeekTotalUsd,
      remainingUsd: weekRemainingUsd,
      usedPct: weekUsedPct,
      dailyAvgUsd,
      estDaysLeft,
      source: weeklySource,
      customWeeklyBudgetUsd: customWeeklyUsd > 0 ? customWeeklyUsd : 0,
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
 * 更新当前账号的周参考预算（传入 0 或空则恢复自动按 5H 推算）。
 */
export function updateCurrentAccountScopeConfig({ customWeeklyBudgetUsd } = {}) {
  if (!runtimeAccountSnapshot.emailRaw) {
    return { ok: false, error: '尚未检测到当前登录账号' };
  }
  const num = Number(customWeeklyBudgetUsd);
  const sanitized = Number.isFinite(num) && num > 0 ? Math.min(100_000, roundMoney(num)) : 0;

  persistDiskStateMerged((disk) => {
    const aid = computeAccountId(disk.ledgerSalt, runtimeAccountSnapshot.emailRaw);
    if (!disk.accounts[aid]) {
      disk.accounts[aid] = {
        emailMasked: runtimeAccountSnapshot.emailMasked,
        tierShort: runtimeAccountSnapshot.tierShort,
        tierName: runtimeAccountSnapshot.tierName,
        firstSeenMs: Date.now(),
        lastSeenMs: Date.now(),
        customWeeklyBudgetUsd: sanitized,
        lastEst5hByPool: {},
        baselinesByPool: {},
      };
    } else {
      disk.accounts[aid].customWeeklyBudgetUsd = sanitized;
    }
    return disk;
  });

  return { ok: true, customWeeklyBudgetUsd: sanitized };
}
