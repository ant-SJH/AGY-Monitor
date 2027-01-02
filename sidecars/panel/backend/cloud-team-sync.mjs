/**
 * @fileoverview AGY Monitor 家庭组车队云端同步与绑定邮箱校验引擎 (`cloud-team-sync.mjs`)。
 *
 * 职责：
 * 1. 解析管理员生成的带 Token 邀请链接（`https://.../join?token=agym_...`）并持久化本地绑定状态；
 * 2. 零新增宿主 RPC：被动复用现有 `GetUserStatus` 响应中的邮箱并在本地做加盐 SHA-256 哈希比对，
 *    仅标记并上传与绑定邮箱一致的新增已完成 Step（绝不落盘明文邮箱，绝不上传其他账号消耗）；
 * 3. 每 5 分钟定时执行幂等增量上报与在线心跳，支持跨进程文件锁防重与断网自动补传；
 * 4. 为插件前端弹窗「车队」Tab 提供后端代理查询，规避宿主 Webview / Shadow DOM 的 CORS/CSP 限制。
 */

import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { DATA_DIR, PLUGIN_ROOT, loadJson } from './config.mjs';
import { writeJsonAtomicSync } from './fs-atomic.mjs';
import { createStepModelResolver } from './model-pricing.mjs';
import { getEndpointCacheStore } from './endpoint-registry.mjs';

const DEFAULT_SYNC_INTERVAL_SEC = 300; // 5 minutes
const MAX_BATCH_SIZE = 250;
const RETENTION_MS = 45 * 86_400_000;
const LOCK_STALE_MS = 120_000;
const OBSERVE_THROTTLE_MS = 3_000;
const STATE_SAVE_DEBOUNCE_MS = 1_500;
const TEAM_STATS_CACHE_TTL_MS = 4_000;

export const CLOUD_TEAM_STATE_FILE = join(DATA_DIR, 'cloud_team_state.json');
export const CLOUD_TEAM_LOCK_FILE = join(DATA_DIR, 'cloud_team_sync.lock');

let customStateFilePath = '';
let customLockFilePath = '';
let cachedState = null;
let cachedStateMtimeMs = -1;
let lastObservedEmailRaw = '';
let lastObserveScanMs = 0;
let saveDebounceTimer = null;
let syncInFlight = null;
let pendingRecordsByKey = new Map();
let teamStatsCache = { key: '', fetchedAtMs: 0, payload: null };
let teamQuotaEstimateCache = { key: '', fetchedAtMs: 0, payload: null };
let cachedWinProxy = { checkedAtMs: 0, url: '', fallbackUrl: '' };
let stickyFallbackProxy = { url: '', untilMs: 0 };
let lastStepModelResolver = null;

function isLoopbackHost(host) {
  const h = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

async function resolveOutboundProxyUrl(targetUrlStr) {
  let parsedTarget;
  try {
    parsedTarget = new URL(targetUrlStr);
  } catch {
    return '';
  }
  if (isLoopbackHost(parsedTarget.hostname)) return '';

  const noProxy = String(process.env.NO_PROXY || process.env.no_proxy || '');
  if (noProxy) {
    const hostLower = parsedTarget.hostname.toLowerCase();
    for (const part of noProxy.split(',')) {
      const rule = part.trim().toLowerCase();
      if (!rule) continue;
      if (rule === '*' || hostLower === rule || hostLower.endsWith(`.${rule.replace(/^\./, '')}`)) {
        return '';
      }
    }
  }

  const envProxy = (
    parsedTarget.protocol === 'https:'
      ? process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy
      : process.env.HTTP_PROXY || process.env.http_proxy
  ) || '';
  if (envProxy.trim()) {
    const raw = envProxy.trim();
    return /^[a-z]+:\/\//i.test(raw) ? raw : `http://${raw}`;
  }

  if (process.platform === 'win32') {
    const now = Date.now();
    if (now - cachedWinProxy.checkedAtMs < 60_000) {
      return cachedWinProxy.url;
    }
    let detected = '';
    let fallbackDetected = '';
    try {
      const { execFile } = await import('node:child_process');
      const out = await new Promise((resolve) => {
        execFile(
          'reg',
          ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
          { windowsHide: true, timeout: 2500 },
          (err, stdout) => resolve(err ? '' : String(stdout || ''))
        );
      });
      const enabledMatch = out.match(/ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i);
      const serverMatch = out.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i);
      if (serverMatch) {
        let srv = serverMatch[1].trim();
        if (srv.includes('=')) {
          const segs = Object.fromEntries(
            srv.split(';').map((s) => s.split('=')).filter((p) => p.length === 2)
          );
          srv = (segs.https || segs.http || '').trim();
        }
        if (srv && !/^socks/i.test(srv)) {
          const normalized = /^[a-z]+:\/\//i.test(srv) ? srv : `http://${srv}`;
          if (enabledMatch && parseInt(enabledMatch[1], 16) === 1) {
            detected = normalized;
          } else {
            fallbackDetected = normalized;
          }
        }
      }
    } catch {
      detected = '';
      fallbackDetected = '';
    }
    cachedWinProxy = { checkedAtMs: now, url: detected, fallbackUrl: fallbackDetected };
    return detected;
  }

  if (process.platform === 'darwin') {
    const now = Date.now();
    if (now - cachedWinProxy.checkedAtMs < 60_000) {
      return cachedWinProxy.url;
    }
    let detected = '';
    let fallbackDetected = '';
    try {
      const { execFile } = await import('node:child_process');
      const out = await new Promise((resolve) => {
        execFile('scutil', ['--proxy'], { timeout: 2500 }, (err, stdout) =>
          resolve(err ? '' : String(stdout || ''))
        );
      });
      detected = parseMacScutilProxyOutput(out);
      if (!detected) {
        fallbackDetected = parseMacScutilProxyOutput(out, { allowDisabled: true });
      }
    } catch {
      detected = '';
      fallbackDetected = '';
    }
    cachedWinProxy = { checkedAtMs: now, url: detected, fallbackUrl: fallbackDetected };
    return detected;
  }
  return '';
}

export function parseMacScutilProxyOutput(rawText, { allowDisabled = false } = {}) {
  const text = String(rawText || '');
  if (!text) return '';
  const readKey = (k) => {
    const m = text.match(new RegExp(`(?:^|\\r?\\n)\\s*${k}\\s*:\\s*([^\\r\\n]+)`));
    return m ? m[1].trim() : '';
  };
  if (allowDisabled || readKey('HTTPSEnable') === '1') {
    const host = readKey('HTTPSProxy');
    const port = readKey('HTTPSPort');
    if (host && port) {
      return `http://${host}:${port}`;
    }
  }
  if (allowDisabled || readKey('HTTPEnable') === '1') {
    const host = readKey('HTTPProxy');
    const port = readKey('HTTPPort');
    if (host && port) {
      return `http://${host}:${port}`;
    }
  }
  return '';
}

function buildProxyResponse(status, resHeaders, rawBuf) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: resHeaders || {},
    arrayBuffer: async () =>
      rawBuf.buffer.slice(rawBuf.byteOffset, rawBuf.byteOffset + rawBuf.byteLength),
    text: async () => rawBuf.toString('utf8'),
    json: async () => JSON.parse(rawBuf.toString('utf8') || '{}'),
  };
}

function maybeFollowProxyRedirect(targetUrl, status, resHeaders, method, opts, redirectDepth) {
  const isRedirect =
    status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
  const location = resHeaders?.location ? String(resHeaders.location).trim() : '';
  if (!isRedirect || !location || opts.redirect === 'error' || opts.redirect === 'manual' || redirectDepth >= 5) {
    return null;
  }
  const nextUrl = new URL(location, targetUrl.toString()).toString();
  const nextMethod = status === 301 || status === 302 || status === 303 ? 'GET' : method;
  const nextHeaders = { ...(opts.headers || {}) };
  if (nextMethod === 'GET') {
    delete nextHeaders['Content-Length'];
    delete nextHeaders['content-length'];
    delete nextHeaders['Content-Type'];
    delete nextHeaders['content-type'];
  }
  if (new URL(nextUrl).origin !== targetUrl.origin) {
    delete nextHeaders.Authorization;
    delete nextHeaders.authorization;
  }
  const nextOpts = {
    ...opts,
    method: nextMethod,
    headers: nextHeaders,
    body: nextMethod === 'GET' ? undefined : opts.body,
  };
  return proxyAwareFetch(nextUrl, nextOpts, redirectDepth + 1);
}

async function fetchViaHttpProxy(targetUrlStr, proxyUrlStr, opts = {}, redirectDepth = 0) {
  const target = new URL(targetUrlStr);
  const proxy = new URL(proxyUrlStr);
  if (proxy.protocol !== 'http:') {
    return fetch(targetUrlStr, opts);
  }
  const [{ request: httpRequest }, { request: httpsRequest }] = await Promise.all([
    import('node:http'),
    import('node:https'),
  ]);
  const method = String(opts.method || 'GET').toUpperCase();
  const headers = { ...(opts.headers || {}) };
  if (!headers['User-Agent'] && !headers['user-agent']) {
    headers['User-Agent'] = 'agy-monitor';
  }
  const bodyBuf = opts.body !== undefined && opts.body !== null ? Buffer.from(String(opts.body), 'utf8') : null;
  if (bodyBuf && !headers['Content-Length'] && !headers['content-length']) {
    headers['Content-Length'] = String(bodyBuf.length);
  }
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 15_000;
  const proxyPort = Number(proxy.port || 80);
  const proxyAuth =
    proxy.username || proxy.password
      ? `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}`
      : '';

  if (target.protocol === 'http:') {
    return new Promise((resolve, reject) => {
      const req = httpRequest(
        {
          hostname: proxy.hostname,
          port: proxyPort,
          method,
          path: target.toString(),
          headers: {
            Host: target.host,
            ...headers,
            ...(proxyAuth ? { 'Proxy-Authorization': proxyAuth } : {}),
          },
          timeout: timeoutMs,
        },
        (res) => {
          const status = Number(res.statusCode || 0);
          const redirected = maybeFollowProxyRedirect(target, status, res.headers, method, opts, redirectDepth);
          if (redirected) {
            res.resume();
            resolve(redirected);
            return;
          }
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            resolve(buildProxyResponse(status, res.headers, Buffer.concat(chunks)));
          });
          res.on('error', reject);
        }
      );
      req.on('timeout', () => req.destroy(new Error('Proxy request timeout')));
      req.on('error', reject);
      if (bodyBuf) req.write(bodyBuf);
      req.end();
    });
  }

  // HTTPS via HTTP CONNECT tunnel
  const targetPort = Number(target.port || 443);
  const socket = await new Promise((resolve, reject) => {
    const connectReq = httpRequest({
      hostname: proxy.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: `${target.hostname}:${targetPort}`,
      headers: {
        Host: `${target.hostname}:${targetPort}`,
        ...(proxyAuth ? { 'Proxy-Authorization': proxyAuth } : {}),
      },
      timeout: timeoutMs,
    });
    connectReq.on('connect', (res, sock) => {
      if (res.statusCode === 200) {
        resolve(sock);
      } else {
        sock.destroy();
        reject(new Error(`Proxy CONNECT failed (${res.statusCode})`));
      }
    });
    connectReq.on('timeout', () => connectReq.destroy(new Error('Proxy CONNECT timeout')));
    connectReq.on('error', reject);
    connectReq.end();
  });

  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        hostname: target.hostname,
        port: targetPort,
        servername: target.hostname,
        method,
        path: `${target.pathname}${target.search}`,
        headers: { Host: target.host, Connection: 'close', ...headers },
        socket,
        agent: false,
        timeout: timeoutMs,
      },
      (res) => {
        const status = Number(res.statusCode || 0);
        const redirected = maybeFollowProxyRedirect(target, status, res.headers, method, opts, redirectDepth);
        if (redirected) {
          res.resume();
          resolve(redirected);
          return;
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve(buildProxyResponse(status, res.headers, Buffer.concat(chunks)));
        });
        res.on('error', reject);
      }
    );
    req.on('timeout', () => req.destroy(new Error('HTTPS request timeout')));
    req.on('error', reject);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

export async function proxyAwareFetch(urlStr, opts = {}, redirectDepth = 0) {
  if (process?.env?.ANTIGRAVITY_LS_ADDRESS === 'test.invalid') {
    return fetch(urlStr, opts);
  }
  const proxyUrl = await resolveOutboundProxyUrl(urlStr);
  if (proxyUrl) {
    try {
      return await fetchViaHttpProxy(urlStr, proxyUrl, opts, redirectDepth);
    } catch {
      // Fallback to direct fetch if proxy fails
    }
  } else if (stickyFallbackProxy.url && Date.now() < stickyFallbackProxy.untilMs) {
    try {
      return await fetchViaHttpProxy(urlStr, stickyFallbackProxy.url, { ...opts, signal: undefined }, redirectDepth);
    } catch {
      stickyFallbackProxy = { url: '', untilMs: 0 };
    }
  }
  try {
    return await fetch(urlStr, opts);
  } catch (directErr) {
    const fallbackUrl = !proxyUrl ? cachedWinProxy.fallbackUrl : '';
    if (fallbackUrl) {
      try {
        const res = await fetchViaHttpProxy(
          urlStr,
          fallbackUrl,
          { ...opts, signal: undefined },
          redirectDepth
        );
        stickyFallbackProxy = { url: fallbackUrl, untilMs: Date.now() + 10 * 60_000 };
        return res;
      } catch {
        // Keep original direct error
      }
    }
    throw directErr;
  }
}

function getStateFilePath() {
  return customStateFilePath || CLOUD_TEAM_STATE_FILE;
}

function getLockFilePath() {
  return customLockFilePath || CLOUD_TEAM_LOCK_FILE;
}

export function setCloudTeamStoragePathsForTest(stateFile, lockFile) {
  customStateFilePath = stateFile || '';
  customLockFilePath = lockFile || '';
  cachedState = null;
  cachedStateMtimeMs = -1;
  lastObservedEmailRaw = '';
  lastObserveScanMs = 0;
  pendingRecordsByKey = new Map();
  teamStatsCache = { key: '', fetchedAtMs: 0, payload: null };
  teamQuotaEstimateCache = { key: '', fetchedAtMs: 0, payload: null };
  lastStepModelResolver = null;
  if (saveDebounceTimer) {
    clearTimeout(saveDebounceTimer);
    saveDebounceTimer = null;
  }
}

function readPluginVersionSafe() {
  try {
    const pkg = loadJson(join(PLUGIN_ROOT, 'plugin.json'), null);
    return String(pkg?.version || '1.2.7-team');
  } catch {
    return '1.2.7-team';
  }
}

export function sha256HexSync(input) {
  return createHash('sha256').update(String(input || ''), 'utf8').digest('hex');
}

export function normalizeEmailLocal(raw) {
  return String(raw || '').trim().toLowerCase();
}

export function computeLocalEmailHash(email, salt) {
  const clean = normalizeEmailLocal(email);
  if (!clean || !salt) return '';
  return sha256HexSync(`${salt}:${clean}`);
}

export function parseInviteLink(rawInput) {
  const trimmed = String(rawInput || '').trim();
  if (!trimmed) {
    return { ok: false, error: '请粘贴车队管理员发送的邀请链接' };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: '邀请链接格式无效，请输入完整的 http:// 或 https:// 链接' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: '邀请链接必须以 http:// 或 https:// 开头' };
  }
  let token = (parsed.searchParams.get('token') || parsed.searchParams.get('t') || '').trim();
  if (!token && parsed.hash) {
    const hashParams = new URLSearchParams(parsed.hash.replace(/^#/, ''));
    token = (hashParams.get('token') || hashParams.get('t') || hashParams.get('invite') || '').trim();
  }
  if (!token || token.length < 12) {
    return { ok: false, error: '邀请链接中未检测到有效的专属 Token' };
  }
  return {
    ok: true,
    serverUrl: parsed.origin,
    token,
  };
}

function createEmptyState() {
  let hostLabel = 'desktop';
  try {
    hostLabel = String(hostname() || 'desktop').slice(0, 60);
  } catch {
    hostLabel = 'desktop';
  }
  return {
    version: 1,
    deviceId: `dev_${randomBytes(12).toString('hex')}`,
    deviceLabel: hostLabel,
    enabled: true,
    binding: null,
    lastHeartbeatAtMs: 0,
    lastSyncAtMs: 0,
    lastSyncError: '',
    lastUploadedCount: 0,
    totalUploadedCount: 0,
    runtimeEmailMatched: -1,
    stepStamps: {},
    uploadedSteps: {},
  };
}

function sanitizeStateObject(raw) {
  const base = createEmptyState();
  if (!raw || typeof raw !== 'object') return base;
  const st = {
    ...base,
    deviceId: typeof raw.deviceId === 'string' && raw.deviceId.trim() ? raw.deviceId.trim() : base.deviceId,
    deviceLabel: typeof raw.deviceLabel === 'string' && raw.deviceLabel.trim() ? raw.deviceLabel.trim() : base.deviceLabel,
    enabled: raw.enabled !== false,
    binding: raw.binding && typeof raw.binding === 'object' && raw.binding.serverUrl && raw.binding.token
      ? {
          serverUrl: String(raw.binding.serverUrl).replace(/\/+$/, ''),
          token: String(raw.binding.token),
          teamId: String(raw.binding.teamId || ''),
          teamName: String(raw.binding.teamName || ''),
          billingResetDay: Math.min(28, Math.max(1, Math.floor(Number(raw.binding.billingResetDay || 1)))),
          memberId: String(raw.binding.memberId || ''),
          nickname: String(raw.binding.nickname || ''),
          emailMasked: String(raw.binding.emailMasked || ''),
          emailHash: String(raw.binding.emailHash || ''),
          emailHashSalt: String(raw.binding.emailHashSalt || ''),
          bindingVersion: Number(raw.binding.bindingVersion || 1),
          syncFromMs: Number(raw.binding.syncFromMs || 0),
          boundAtMs: Number(raw.binding.boundAtMs || 0),
          intervalSec: Math.max(60, Math.min(3600, Math.floor(Number(raw.binding.intervalSec || DEFAULT_SYNC_INTERVAL_SEC)))),
        }
      : null,
    lastHeartbeatAtMs: Number(raw.lastHeartbeatAtMs || 0),
    lastSyncAtMs: Number(raw.lastSyncAtMs || 0),
    lastSyncError: String(raw.lastSyncError || ''),
    lastUploadedCount: Number(raw.lastUploadedCount || 0),
    totalUploadedCount: Number(raw.totalUploadedCount || 0),
    runtimeEmailMatched:
      raw.runtimeEmailMatched === 1 || raw.runtimeEmailMatched === 0 ? raw.runtimeEmailMatched : -1,
    stepStamps: raw.stepStamps && typeof raw.stepStamps === 'object' ? { ...raw.stepStamps } : {},
    uploadedSteps: raw.uploadedSteps && typeof raw.uploadedSteps === 'object' ? { ...raw.uploadedSteps } : {},
  };
  return st;
}

function loadStateFromDisk({ force = false } = {}) {
  const filePath = getStateFilePath();
  let diskMtime = -1;
  try {
    if (existsSync(filePath)) {
      diskMtime = Number(statSync(filePath).mtimeMs || 0);
    }
  } catch {
    diskMtime = -1;
  }
  if (!force && cachedState && diskMtime === cachedStateMtimeMs) {
    return cachedState;
  }
  let raw = null;
  if (diskMtime >= 0) {
    try {
      raw = JSON.parse(readFileSync(filePath, 'utf8'));
    } catch {
      raw = null;
    }
  }
  const loaded = sanitizeStateObject(raw);
  cachedState = loaded;
  cachedStateMtimeMs = diskMtime;
  return loaded;
}

function pruneStateMaps(state, nowMs = Date.now()) {
  const cutoff = nowMs - RETENTION_MS;
  for (const [k, v] of Object.entries(state.stepStamps || {})) {
    const ts = Number(v?.t || 0);
    if (ts > 0 && ts < cutoff) {
      delete state.stepStamps[k];
      delete state.uploadedSteps[k];
    }
  }
}

function persistStateMerged(mutator) {
  const filePath = getStateFilePath();
  mkdirSync(dirname(filePath), { recursive: true });
  // Re-read latest disk state to merge cross-process stamps & uploaded keys safely
  const fresh = loadStateFromDisk({ force: true });
  const prevInMem = cachedState;
  if (prevInMem && prevInMem !== fresh && fresh.binding && prevInMem.binding && fresh.binding.memberId === prevInMem.binding.memberId) {
    for (const [k, v] of Object.entries(prevInMem.stepStamps || {})) {
      if (!fresh.stepStamps[k]) fresh.stepStamps[k] = v;
    }
    for (const [k, v] of Object.entries(prevInMem.uploadedSteps || {})) {
      if (!fresh.uploadedSteps[k]) fresh.uploadedSteps[k] = v;
    }
  }
  const next = typeof mutator === 'function' ? mutator(fresh) || fresh : fresh;
  pruneStateMaps(next);
  writeJsonAtomicSync(filePath, next);
  cachedState = next;
  try {
    cachedStateMtimeMs = Number(statSync(filePath).mtimeMs || Date.now());
  } catch {
    cachedStateMtimeMs = Date.now();
  }
  return next;
}

function scheduleDebouncedStatePersist() {
  if (saveDebounceTimer) return;
  saveDebounceTimer = setTimeout(() => {
    saveDebounceTimer = null;
    try {
      const mem = cachedState;
      if (!mem) return;
      persistStateMerged((disk) => {
        if (!disk.binding || !mem.binding || disk.binding.memberId !== mem.binding.memberId) {
          return disk;
        }
        for (const [k, v] of Object.entries(mem.stepStamps || {})) {
          if (!disk.stepStamps[k]) disk.stepStamps[k] = v;
        }
        if (mem.runtimeEmailMatched === 1 || mem.runtimeEmailMatched === 0) {
          disk.runtimeEmailMatched = mem.runtimeEmailMatched;
        }
        return disk;
      });
    } catch {
      // Ignore transient disk write failures
    }
  }, STATE_SAVE_DEBOUNCE_MS);
  saveDebounceTimer.unref?.();
}

function evaluateEmailMatch(binding, rawEmail) {
  if (!binding || !binding.emailHash || !binding.emailHashSalt) return -1;
  const clean = normalizeEmailLocal(rawEmail);
  if (!clean) return -1;
  const actualHash = computeLocalEmailHash(clean, binding.emailHashSalt);
  return actualHash === binding.emailHash ? 1 : 0;
}

/**
 * 被动接收来自现有 `GetUserStatus` 响应的当前登录邮箱（仅驻留内存，绝不落盘明文、绝不写入前端遥测）。
 *
 * @param {string | null | undefined} rawEmail
 */
export function observeRuntimeAccountEmail(rawEmail) {
  const clean = normalizeEmailLocal(rawEmail);
  if (!clean) return;
  lastObservedEmailRaw = clean;
  const st = loadStateFromDisk();
  if (!st.binding) return;
  const matched = evaluateEmailMatch(st.binding, clean);
  if (matched !== st.runtimeEmailMatched) {
    st.runtimeEmailMatched = matched;
    scheduleDebouncedStatePersist();
  }
}

function slugifyModelLabel(label) {
  return String(label || '')
    .toLowerCase()
    .replace(/[()]/g, ' ')
    .trim()
    .replace(/[^a-z0-9.]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function isOpaqueModelPlaceholder(id) {
  const s = String(id || '').trim().toLowerCase();
  return !s || s === 'unknown' || /^model[-_]placeholder[-_]/i.test(s);
}

export function shouldUploadStepRecord(prevFingerprint, nextFingerprint) {
  if (!prevFingerprint) return true;
  if (prevFingerprint === nextFingerprint) return false;
  const prevStr = String(prevFingerprint);
  const nextStr = String(nextFingerprint);
  const prevSep = prevStr.indexOf('|');
  const nextSep = nextStr.indexOf('|');
  if (prevSep <= 0 || nextSep <= 0) return true;
  const prevModel = prevStr.slice(0, prevSep);
  const nextModel = nextStr.slice(0, nextSep);
  const prevRest = prevStr.slice(prevSep + 1);
  const nextRest = nextStr.slice(nextSep + 1);
  if (prevRest !== nextRest) return true;
  return isOpaqueModelPlaceholder(prevModel) && !isOpaqueModelPlaceholder(nextModel);
}

export function resolveCanonicalUploadModelId(mInfo, step) {
  const infoModelId = String(mInfo?.modelId || '').trim().toLowerCase();
  const respModel = String(step?.responseModel || '').trim().toLowerCase();
  const labelSlug = slugifyModelLabel(mInfo?.label || step?.modelDisplayName || '');
  const shortName = String(mInfo?.shortName || '').trim().toLowerCase();

  // 1. Real resolved modelId (non-placeholder)
  if (!isOpaqueModelPlaceholder(infoModelId)) {
    return infoModelId;
  }
  // 2. Real upstream responseModel (avoid opaque bare 'gemini-pro-orchestrator' if label knows the exact variant)
  if (
    !isOpaqueModelPlaceholder(respModel) &&
    !(respModel === 'gemini-pro-orchestrator' && labelSlug && labelSlug.includes('orchestrator'))
  ) {
    return respModel;
  }
  // 3. Canonical slug from resolved display label (e.g. "Gemini 4 Neon (High)" -> "gemini-4-neon-high")
  if (labelSlug && !isOpaqueModelPlaceholder(labelSlug)) {
    return labelSlug;
  }
  // 4. Short name fallback (e.g. "neon-4-high")
  if (shortName && !isOpaqueModelPlaceholder(shortName)) {
    return shortName;
  }
  // 5. Last resort: raw placeholder
  return String(mInfo?.rawModel || step?.modelKey || respModel || '').trim().toLowerCase();
}

function buildStepUploadRecord(cascadeHash, step, appSource, resolveStepModel) {
  const stepIndex = Number(step?.stepIndex);
  const createdAtMs = Math.floor(Number(step?.createdAtMs || 0));
  if (!Number.isInteger(stepIndex) || stepIndex < 0 || !Number.isFinite(createdAtMs) || createdAtMs <= 0) {
    return null;
  }
  const mInfo = typeof resolveStepModel === 'function' ? resolveStepModel(step) : null;
  const modelId = resolveCanonicalUploadModelId(mInfo, step);
  if (!modelId) return null;

  const inputTokens = Math.max(0, Math.floor(Number(step?.inputTokens || 0)));
  const cacheReadTokens = Math.max(0, Math.floor(Number(step?.cacheReadTokens || 0)));
  const outputTokens = Math.max(0, Math.floor(Number(step?.outputTokens || 0)));
  const thinkingTokens = Math.max(0, Math.floor(Number(step?.thinkingTokens || 0)));
  const isImageGen = Boolean(step?.isImageGenStep);

  const fingerprint = `${modelId}|${inputTokens}|${cacheReadTokens}|${outputTokens}|${thinkingTokens}|${isImageGen ? 1 : 0}`;
  return {
    key: `${cascadeHash}:${stepIndex}`,
    fingerprint,
    payload: {
      cascadeHash,
      stepIndex,
      createdAtMs,
      modelId,
      rawModelKey: String(step?.modelKey || '').trim(),
      isImageGen,
      inputTokens,
      cacheReadTokens,
      outputTokens,
      thinkingTokens,
      appSource: String(appSource || 'desktop'),
    },
  };
}

/**
 * 扫描本地轨迹缓存，对新完成的 Step 按当前内存邮箱匹配结果一次性固化打标，并更新待上传队列。
 *
 * @param {object} cacheStore
 * @param {(step: object) => any} [resolveStepModel]
 * @param {{ force?: boolean }} [opts]
 */
export function observeLocalLedgerSnapshot(cacheStore, resolveStepModel = null, { force = false } = {}) {
  const st = loadStateFromDisk({ force });
  if (!st.binding || !st.enabled) {
    pendingRecordsByKey.clear();
    return 0;
  }
  const nowMs = Date.now();
  if (!force && nowMs - lastObserveScanMs < OBSERVE_THROTTLE_MS) {
    return pendingRecordsByKey.size;
  }
  lastObserveScanMs = nowMs;

  const matchStatus = lastObservedEmailRaw
    ? evaluateEmailMatch(st.binding, lastObservedEmailRaw)
    : st.runtimeEmailMatched;
  if (lastObservedEmailRaw && matchStatus !== st.runtimeEmailMatched) {
    st.runtimeEmailMatched = matchStatus;
  }

  const effectiveSyncFromMs = Math.max(0, Number(st.binding.syncFromMs || 0));
  if (typeof resolveStepModel === 'function') {
    lastStepModelResolver = resolveStepModel;
  }
  const resolver =
    typeof resolveStepModel === 'function'
      ? resolveStepModel
      : lastStepModelResolver || createStepModelResolver();
  const nextPending = new Map();
  let dirty = false;

  const entries =
    cacheStore && typeof cacheStore.listCachedTrajectoryEntries === 'function'
      ? cacheStore.listCachedTrajectoryEntries()
      : [];

  for (const [rawCascadeId, entry] of entries) {
    if (!rawCascadeId || !entry || !Array.isArray(entry.steps) || entry.steps.length === 0) continue;
    const cascadeHash = sha256HexSync(String(rawCascadeId).trim().toLowerCase()).slice(0, 32);
    const appSource = String(entry.appSource || 'desktop');

    for (const step of entry.steps) {
      if (!step || !step.isComplete) continue;
      const createdAtMs = Math.floor(Number(step.createdAtMs || 0));
      if (!createdAtMs || createdAtMs < effectiveSyncFromMs) continue;
      const stepIndex = Number(step.stepIndex);
      if (!Number.isInteger(stepIndex) || stepIndex < 0) continue;

      const key = `${cascadeHash}:${stepIndex}`;
      let stamp = st.stepStamps[key];
      if (!stamp) {
        if (matchStatus === 1) {
          stamp = { s: 'm', t: createdAtMs };
          st.stepStamps[key] = stamp;
          dirty = true;
        } else if (matchStatus === 0) {
          stamp = { s: 'u', t: createdAtMs };
          st.stepStamps[key] = stamp;
          dirty = true;
        } else {
          // Unknown email (LS offline) -> wait until verified
          continue;
        }
      }
      if (stamp.s !== 'm') continue;

      const rec = buildStepUploadRecord(cascadeHash, step, appSource, resolver);
      if (!rec) continue;
      if (shouldUploadStepRecord(st.uploadedSteps[key], rec.fingerprint)) {
        nextPending.set(key, rec);
      }
    }
  }

  pendingRecordsByKey = nextPending;
  if (dirty) {
    try {
      const memStamps = { ...st.stepStamps };
      const memMatched = st.runtimeEmailMatched;
      const memMemberId = st.binding.memberId;
      persistStateMerged((disk) => {
        if (!disk.binding || disk.binding.memberId !== memMemberId) return disk;
        for (const [k, v] of Object.entries(memStamps)) {
          if (!disk.stepStamps[k]) disk.stepStamps[k] = v;
        }
        if (memMatched === 1 || memMatched === 0) {
          disk.runtimeEmailMatched = memMatched;
        }
        return disk;
      });
    } catch {
      scheduleDebouncedStatePersist();
    }
  }
  return pendingRecordsByKey.size;
}

export function getCloudTeamPublicStatus() {
  const st = loadStateFromDisk();
  if (!st.binding) {
    return {
      bound: false,
      enabled: false,
      serverOrigin: '',
      teamId: '',
      teamName: '',
      billingResetDay: 1,
      nickname: '',
      emailMasked: '',
      emailMatched: -1,
      intervalSec: DEFAULT_SYNC_INTERVAL_SEC,
      lastHeartbeatAtMs: 0,
      lastSyncAtMs: 0,
      lastSyncError: '',
      lastUploadedCount: 0,
      totalUploadedCount: 0,
      pendingCount: 0,
      deviceLabel: st.deviceLabel,
    };
  }
  const emailMatched = lastObservedEmailRaw
    ? evaluateEmailMatch(st.binding, lastObservedEmailRaw)
    : st.runtimeEmailMatched;
  return {
    bound: true,
    enabled: st.enabled !== false,
    serverOrigin: st.binding.serverUrl,
    teamId: st.binding.teamId,
    teamName: st.binding.teamName,
    billingResetDay: st.binding.billingResetDay,
    nickname: st.binding.nickname,
    emailMasked: st.binding.emailMasked,
    emailMatched,
    intervalSec: st.binding.intervalSec || DEFAULT_SYNC_INTERVAL_SEC,
    lastHeartbeatAtMs: st.lastHeartbeatAtMs || 0,
    lastSyncAtMs: st.lastSyncAtMs || 0,
    lastSyncError: st.lastSyncError || '',
    lastUploadedCount: st.lastUploadedCount || 0,
    totalUploadedCount: st.totalUploadedCount || 0,
    pendingCount: pendingRecordsByKey.size,
    deviceLabel: st.deviceLabel,
  };
}

function tryAcquireCrossProcessLock(intervalMs) {
  const lockPath = getLockFilePath();
  const nowMs = Date.now();
  try {
    if (existsSync(lockPath)) {
      const existing = JSON.parse(readFileSync(lockPath, 'utf8'));
      const lockPid = Number(existing?.pid || 0);
      const lockedAt = Number(existing?.lockedAtMs || 0);
      const nextDueAt = Number(existing?.nextDueAtMs || 0);
      if (lockPid && lockPid !== process.pid) {
        if (nowMs - lockedAt < LOCK_STALE_MS && existing?.inFlight) {
          return false;
        }
        if (nextDueAt > nowMs) {
          return false;
        }
      }
    }
  } catch {
    // Corrupted lock -> overwrite
  }
  try {
    mkdirSync(dirname(lockPath), { recursive: true });
    writeJsonAtomicSync(lockPath, {
      pid: process.pid,
      inFlight: true,
      lockedAtMs: nowMs,
      nextDueAtMs: nowMs + Math.max(60_000, intervalMs - 15_000),
    });
    return true;
  } catch {
    return true;
  }
}

function releaseCrossProcessLock(intervalMs) {
  const lockPath = getLockFilePath();
  const nowMs = Date.now();
  try {
    writeJsonAtomicSync(lockPath, {
      pid: process.pid,
      inFlight: false,
      lockedAtMs: nowMs,
      nextDueAtMs: nowMs + Math.max(60_000, intervalMs - 15_000),
    });
  } catch {
    // Ignore lock release failure
  }
}

export async function bindCloudTeamByInviteLink(inviteLink, { fetchFn = proxyAwareFetch, deviceLabel = '' } = {}) {
  const parsed = parseInviteLink(inviteLink);
  if (!parsed.ok) {
    return { ok: false, error: parsed.error };
  }

  let res;
  let data;
  try {
    res = await fetchFn(`${parsed.serverUrl}/api/client/bootstrap`, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${parsed.token}`,
      },
      signal: AbortSignal.timeout(12_000),
    });
    data = await res.json().catch(() => null);
  } catch (err) {
    return { ok: false, error: `无法连接云端服务器：${err?.message || '网络异常'}` };
  }

  if (!res.ok || !data?.ok || !data.team || !data.member) {
    return {
      ok: false,
      error: data?.error || `绑定失败 (HTTP ${res.status})`,
    };
  }

  const nowMs = Date.now();
  const serverSyncFromMs = Math.max(0, Number(data.member.syncFromMs || 0));
  const effectiveSyncFromMs = Math.max(serverSyncFromMs, nowMs);

  const nextBinding = {
    serverUrl: parsed.serverUrl,
    token: parsed.token,
    teamId: String(data.team.id || ''),
    teamName: String(data.team.name || ''),
    billingResetDay: Math.min(28, Math.max(1, Math.floor(Number(data.team.billingResetDay || 1)))),
    memberId: String(data.member.id || ''),
    nickname: String(data.member.nickname || ''),
    emailMasked: String(data.member.emailMasked || ''),
    emailHash: String(data.member.emailHash || ''),
    emailHashSalt: String(data.member.emailHashSalt || ''),
    bindingVersion: Number(data.member.bindingVersion || 1),
    syncFromMs: effectiveSyncFromMs,
    boundAtMs: nowMs,
    intervalSec: Math.max(
      60,
      Math.min(3600, Math.floor(Number(data.syncConfig?.intervalSec || DEFAULT_SYNC_INTERVAL_SEC)))
    ),
  };

  const initialMatched = evaluateEmailMatch(nextBinding, lastObservedEmailRaw);

  persistStateMerged((st) => {
    st.binding = nextBinding;
    st.enabled = true;
    if (deviceLabel && String(deviceLabel).trim()) {
      st.deviceLabel = String(deviceLabel).trim().slice(0, 60);
    }
    st.runtimeEmailMatched = initialMatched;
    st.lastSyncError = '';
    st.lastUploadedCount = 0;
    st.totalUploadedCount = 0;
    st.stepStamps = {};
    st.uploadedSteps = {};
    return st;
  });

  pendingRecordsByKey.clear();
  teamStatsCache = { key: '', fetchedAtMs: 0, payload: null };

  // Send immediate heartbeat so admin sees the new device online immediately
  await syncCloudTeamNow({ force: true, fetchFn }).catch(() => {});

  return {
    ok: true,
    status: getCloudTeamPublicStatus(),
  };
}

export function unbindCloudTeam() {
  persistStateMerged((st) => {
    st.binding = null;
    st.enabled = false;
    st.lastHeartbeatAtMs = 0;
    st.lastSyncAtMs = 0;
    st.lastSyncError = '';
    st.lastUploadedCount = 0;
    st.totalUploadedCount = 0;
    st.runtimeEmailMatched = -1;
    st.stepStamps = {};
    st.uploadedSteps = {};
    return st;
  });
  pendingRecordsByKey.clear();
  teamStatsCache = { key: '', fetchedAtMs: 0, payload: null };
  return { ok: true, status: getCloudTeamPublicStatus() };
}

export function updateCloudTeamOptions({ enabled, deviceLabel } = {}) {
  persistStateMerged((st) => {
    if (typeof enabled === 'boolean') st.enabled = enabled;
    if (typeof deviceLabel === 'string' && deviceLabel.trim()) {
      st.deviceLabel = deviceLabel.trim().slice(0, 60);
    }
    return st;
  });
  return { ok: true, status: getCloudTeamPublicStatus() };
}

export async function syncCloudTeamNow({
  force = false,
  backfillToday = false,
  triggerRefreshFn = null,
  cacheStore = null,
  resolveStepModel = null,
  fetchFn = proxyAwareFetch,
} = {}) {
  if (syncInFlight) {
    if (!force) return syncInFlight;
    try {
      await syncInFlight;
    } catch {
      // Proceed to fresh forced sync pass
    }
  }

  const task = (async () => {
    const initialState = loadStateFromDisk({ force: true });
    if (!initialState.binding || !initialState.enabled) {
      return { ok: false, skipped: true, reason: 'unbound_or_disabled', status: getCloudTeamPublicStatus() };
    }

    const intervalMs = (initialState.binding.intervalSec || DEFAULT_SYNC_INTERVAL_SEC) * 1000;
    if (!force && !tryAcquireCrossProcessLock(intervalMs)) {
      return { ok: true, skipped: true, reason: 'locked_by_peer', status: getCloudTeamPublicStatus() };
    }

    try {
      if (typeof triggerRefreshFn === 'function') {
        try {
          await triggerRefreshFn();
        } catch {
          // Continue even if local refresh fails (still send heartbeat / retry queued steps)
        }
      }

      if (backfillToday) {
        const curSt = loadStateFromDisk({ force: true });
        const matchedNow = lastObservedEmailRaw
          ? evaluateEmailMatch(curSt.binding, lastObservedEmailRaw)
          : curSt.runtimeEmailMatched;
        if (matchedNow !== 1) {
          return {
            ok: false,
            error: '当前登录账号与绑定邮箱不一致或尚未检测到登录账号，无法补传今日用量',
            status: getCloudTeamPublicStatus(),
          };
        }
        const nowLocal = new Date();
        const startOfTodayMs = new Date(
          nowLocal.getFullYear(),
          nowLocal.getMonth(),
          nowLocal.getDate(),
          0,
          0,
          0,
          0
        ).getTime();
        persistStateMerged((disk) => {
          if (!disk.binding) return disk;
          disk.binding.syncFromMs = Math.min(Number(disk.binding.syncFromMs || startOfTodayMs), startOfTodayMs);
          return disk;
        });
      }

      const activeCacheStore = cacheStore || getEndpointCacheStore(null);
      observeLocalLedgerSnapshot(activeCacheStore, resolveStepModel, { force: true });

      const st = loadStateFromDisk({ force: true });
      if (!st.binding) {
        return { ok: false, skipped: true, reason: 'unbound', status: getCloudTeamPublicStatus() };
      }

      const pendingList = Array.from(pendingRecordsByKey.values());
      const emailMatched = lastObservedEmailRaw
        ? evaluateEmailMatch(st.binding, lastObservedEmailRaw)
        : st.runtimeEmailMatched;
      const pluginVersion = readPluginVersionSafe();

      const chunks = [];
      if (pendingList.length === 0) {
        chunks.push([]);
      } else {
        for (let i = 0; i < pendingList.length; i += MAX_BATCH_SIZE) {
          chunks.push(pendingList.slice(i, i + MAX_BATCH_SIZE));
        }
      }

      let uploadedTotalThisRun = 0;
      let latestServerBinding = null;
      const confirmedRecords = [];

      for (const chunk of chunks) {
        const res = await fetchFn(`${st.binding.serverUrl}/api/client/ingest`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            Authorization: `Bearer ${st.binding.token}`,
          },
          body: JSON.stringify({
            deviceId: st.deviceId,
            deviceLabel: st.deviceLabel,
            pluginVersion,
            emailMatched,
            steps: chunk.map((r) => r.payload),
          }),
          signal: AbortSignal.timeout(15_000),
        });
        const data = await res.json().catch(() => null);
        if (!res.ok || !data?.ok) {
          const errMsg =
            res.status === 401
              ? '专属 Token 已失效或成员已被禁用，请联系管理员重新获取链接'
              : data?.error || `上传失败 (HTTP ${res.status})`;
          persistStateMerged((disk) => {
            disk.lastSyncError = errMsg;
            return disk;
          });
          return { ok: false, error: errMsg, status: getCloudTeamPublicStatus() };
        }
        uploadedTotalThisRun += Number(data.inserted || 0) + Number(data.updated || 0);
        for (const r of chunk) {
          confirmedRecords.push(r);
        }
        if (data.binding && typeof data.binding === 'object') {
          latestServerBinding = data.binding;
        }
      }

      const nowMs = Date.now();
      persistStateMerged((disk) => {
        if (!disk.binding) return disk;
        for (const rec of confirmedRecords) {
          disk.uploadedSteps[rec.key] = rec.fingerprint;
          pendingRecordsByKey.delete(rec.key);
        }
        disk.lastHeartbeatAtMs = nowMs;
        if (confirmedRecords.length > 0) {
          disk.lastSyncAtMs = nowMs;
          disk.lastUploadedCount = uploadedTotalThisRun;
          disk.totalUploadedCount = Number(disk.totalUploadedCount || 0) + uploadedTotalThisRun;
        } else if (!disk.lastSyncAtMs) {
          disk.lastSyncAtMs = nowMs;
        }
        disk.lastSyncError = '';

        // Apply hot binding updates (e.g. admin edited member email or nickname in cloud)
        if (latestServerBinding) {
          const emailHashChanged =
            latestServerBinding.emailHash && latestServerBinding.emailHash !== disk.binding.emailHash;
          disk.binding.teamName = String(latestServerBinding.teamName || disk.binding.teamName);
          disk.binding.nickname = String(latestServerBinding.nickname || disk.binding.nickname);
          disk.binding.emailMasked = String(latestServerBinding.emailMasked || disk.binding.emailMasked);
          if (latestServerBinding.emailHash) disk.binding.emailHash = String(latestServerBinding.emailHash);
          if (latestServerBinding.emailHashSalt) {
            disk.binding.emailHashSalt = String(latestServerBinding.emailHashSalt);
          }
          if (Number.isFinite(Number(latestServerBinding.bindingVersion))) {
            disk.binding.bindingVersion = Number(latestServerBinding.bindingVersion);
          }
          if (emailHashChanged) {
            disk.runtimeEmailMatched = evaluateEmailMatch(disk.binding, lastObservedEmailRaw);
          }
        }
        return disk;
      });

      teamStatsCache = { key: '', fetchedAtMs: 0, payload: null };

      // Keep cloud team_quota_windows (5h & weekly) fresh during background 5-minute syncs
      // so Google quota resets are detected and archived automatically even without opening the panel.
      if (
        emailMatched === 1 &&
        fetchFn === proxyAwareFetch &&
        typeof backgroundQuotaSyncHandler === 'function'
      ) {
        await backgroundQuotaSyncHandler({ force: Boolean(force), background: !force }).catch(() => {});
      }

      return {
        ok: true,
        uploaded: uploadedTotalThisRun,
        sentSteps: confirmedRecords.length,
        status: getCloudTeamPublicStatus(),
      };
    } catch (err) {
      const errMsg = `网络同步异常：${err?.message || '连接超时'}`;
      persistStateMerged((disk) => {
        disk.lastSyncError = errMsg;
        return disk;
      });
      return { ok: false, error: errMsg, status: getCloudTeamPublicStatus() };
    } finally {
      if (!force) {
        releaseCrossProcessLock(intervalMs);
      }
    }
  })();

  syncInFlight = task;
  try {
    return await task;
  } finally {
    if (syncInFlight === task) syncInFlight = null;
  }
}

export async function fetchCloudTeamStats({ range = 'month', tzOffsetMin = 480, force = false, fetchFn = proxyAwareFetch } = {}) {
  const st = loadStateFromDisk();
  if (!st.binding) {
    return { ok: false, unbound: true, error: '尚未绑定车队邀请链接' };
  }
  const safeRange = ['today', '7d', '30d', 'month', 'cycle', 'all'].includes(String(range))
    ? String(range)
    : 'month';
  const safeTz = Number.isFinite(Number(tzOffsetMin)) ? Math.floor(Number(tzOffsetMin)) : 480;
  const cacheKey = `${st.binding.serverUrl}|${st.binding.memberId}|${safeRange}|${safeTz}`;
  const nowMs = Date.now();
  if (!force && teamStatsCache.payload && teamStatsCache.key === cacheKey && nowMs - teamStatsCache.fetchedAtMs < TEAM_STATS_CACHE_TTL_MS) {
    return { ok: true, ...teamStatsCache.payload, syncStatus: getCloudTeamPublicStatus() };
  }

  try {
    const qs = new URLSearchParams({ range: safeRange, tzOffsetMin: String(safeTz) });
    const res = await fetchFn(`${st.binding.serverUrl}/api/client/team-stats?${qs}`, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${st.binding.token}`,
      },
      signal: AbortSignal.timeout(12_000),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.ok) {
      return {
        ok: false,
        error:
          res.status === 401
            ? '专属 Token 已失效或成员已被禁用，请联系管理员'
            : data?.error || `获取车队统计失败 (HTTP ${res.status})`,
        syncStatus: getCloudTeamPublicStatus(),
      };
    }
    teamStatsCache = { key: cacheKey, fetchedAtMs: nowMs, payload: data };
    return {
      ok: true,
      ...data,
      syncStatus: getCloudTeamPublicStatus(),
    };
  } catch (err) {
    return {
      ok: false,
      error: `无法连接云端：${err?.message || '请求超时'}`,
      syncStatus: getCloudTeamPublicStatus(),
    };
  }
}

/**
 * 若当前登录邮箱与已绑定的拼车车队邮箱哈希一致，向云端 `/api/client/quota-estimate` 查询
 * 本周期车队联合 Gemini 消耗与共享重置锚点；否则返回 `{ matched: false }`。
 */
export async function fetchCloudTeamQuotaEstimate({
  emailRaw = '',
  windows = [],
  force = false,
  fetchFn = proxyAwareFetch,
} = {}) {
  const st = loadStateFromDisk();
  if (!st.binding || !emailRaw) {
    return { ok: false, matched: false };
  }
  if (evaluateEmailMatch(st.binding, emailRaw) !== 1) {
    return { ok: false, matched: false };
  }
  const safeWindows = Array.isArray(windows)
    ? windows
        .filter((w) => w && (w.windowKey === '5h' || w.windowKey === 'weekly') && Number.isFinite(w.remainingFraction))
        .map((w) => ({
          windowKey: w.windowKey,
          remainingFraction: Number(w.remainingFraction),
          resetTimeMs: Number(w.resetTimeMs || 0),
          cycleDurationMs: Number(w.cycleDurationMs || (w.windowKey === '5h' ? 5 * 3_600_000 : 7 * 86_400_000)),
          clientMidCycleResetAtMs: Number(w.clientMidCycleResetAtMs || 0) || 0,
        }))
    : [];
  if (safeWindows.length === 0) {
    return { ok: false, matched: true };
  }

  const keySig = safeWindows
    .map(
      (w) =>
        `${w.windowKey}:${Math.round(w.remainingFraction * 1000)}:${Math.round(w.resetTimeMs / 60_000)}:${w.clientMidCycleResetAtMs}`
    )
    .join('|');
  const cacheKey = `${st.binding.serverUrl}|${st.binding.memberId}|${keySig}`;
  const nowMs = Date.now();
  if (
    !force &&
    teamQuotaEstimateCache.payload &&
    teamQuotaEstimateCache.key === cacheKey &&
    nowMs - teamQuotaEstimateCache.fetchedAtMs < 20_000
  ) {
    return { ok: true, matched: true, ...teamQuotaEstimateCache.payload };
  }

  try {
    const res = await fetchFn(`${st.binding.serverUrl}/api/client/quota-estimate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${st.binding.token}`,
      },
      body: JSON.stringify({ windows: safeWindows }),
      signal: AbortSignal.timeout(8_000),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.ok) {
      return { ok: false, matched: true, error: data?.error || `HTTP ${res.status}` };
    }
    teamQuotaEstimateCache = { key: cacheKey, fetchedAtMs: nowMs, payload: data };
    return { ok: true, matched: true, ...data };
  } catch (err) {
    if (teamQuotaEstimateCache.payload && teamQuotaEstimateCache.key.startsWith(`${st.binding.serverUrl}|${st.binding.memberId}|`)) {
      return { ok: true, matched: true, stale: true, ...teamQuotaEstimateCache.payload };
    }
    return { ok: false, matched: true, error: err?.message || 'network_error' };
  }
}

let backgroundQuotaSyncHandler = null;

export function registerBackgroundQuotaSyncHandler(fn) {
  backgroundQuotaSyncHandler = typeof fn === 'function' ? fn : null;
}

/**
 * 启动后台每 5 分钟云端上报调度器（挂载在常驻 `bridge-daemon.mjs`）。
 */
export function startCloudTeamSyncScheduler({ triggerRefreshFn = null } = {}) {
  let stopped = false;

  const tick = async () => {
    if (stopped) return;
    const st = loadStateFromDisk();
    if (!st.binding || !st.enabled) return;
    const intervalMs = (st.binding.intervalSec || DEFAULT_SYNC_INTERVAL_SEC) * 1000;
    const elapsed = Date.now() - Number(st.lastHeartbeatAtMs || 0);
    if (elapsed >= intervalMs) {
      await syncCloudTeamNow({ force: false, triggerRefreshFn }).catch(() => {});
    }
  };

  const bootTimer = setTimeout(() => {
    void tick();
  }, 15_000);
  bootTimer.unref?.();

  const pollTimer = setInterval(() => {
    void tick();
  }, 60_000);
  pollTimer.unref?.();

  return {
    stop() {
      stopped = true;
      clearTimeout(bootTimer);
      clearInterval(pollTimer);
      if (saveDebounceTimer) {
        clearTimeout(saveDebounceTimer);
        saveDebounceTimer = null;
      }
    },
  };
}
