/**
 * @fileoverview Fork 独立前端 API 客户端动作（车队云端统计 + 当前账号额度预估）。
 * 外置为独立文件以保持上游 telemetryStore.js 零侵入修改。
 */

import { callSidecarApi } from '../core/httpClient.js';
import { fetchTelemetry } from './telemetryStore.js';

const manualRefreshListeners = new Set();

export function onForkManualRefresh(listener) {
  if (typeof listener !== 'function') return () => {};
  manualRefreshListeners.add(listener);
  return () => manualRefreshListeners.delete(listener);
}

export function notifyForkManualRefresh() {
  for (const fn of [...manualRefreshListeners]) {
    try {
      fn();
    } catch {
      // Ignore listener failure
    }
  }
}

export async function bindCloudTeam(inviteLink) {
  const res = await callSidecarApi('/api/cloud-team/bind', {
    method: 'POST',
    body: { inviteLink },
  });
  await fetchTelemetry({ force: true });
  return res;
}

export async function unbindCloudTeamClient() {
  const res = await callSidecarApi('/api/cloud-team/unbind', {
    method: 'POST',
    body: {},
  });
  await fetchTelemetry({ force: true });
  return res;
}

export async function setCloudTeamEnabledClient(enabled) {
  const res = await callSidecarApi('/api/cloud-team/options', {
    method: 'POST',
    body: { enabled: Boolean(enabled) },
  });
  await fetchTelemetry({ force: true });
  return res;
}

export async function syncCloudTeamNowClient({ backfillToday = false } = {}) {
  const res = await callSidecarApi('/api/cloud-team/sync', {
    method: 'POST',
    body: { backfillToday: Boolean(backfillToday) },
  });
  await fetchTelemetry({ force: false });
  return res;
}

export async function fetchCloudTeamStatsClient({ range = 'month', force = false } = {}) {
  const tzOffsetMin = -new Date().getTimezoneOffset();
  return callSidecarApi('/api/cloud-team/stats', {
    method: 'POST',
    body: { range, tzOffsetMin, force: Boolean(force) },
  });
}

export async function fetchAccountScopeSummaryClient({
  range = 'today',
  startMs = 0,
  endMs = 0,
  activeCascadeId = '',
  refreshUserStatus = true,
  forceRefreshQuota = false,
} = {}) {
  return callSidecarApi('/api/account-scope/summary', {
    method: 'POST',
    body: {
      range,
      startMs: Number(startMs || 0) || 0,
      endMs: Number(endMs || 0) || 0,
      activeCascadeId: String(activeCascadeId || ''),
      refreshUserStatus: refreshUserStatus !== false,
      forceRefreshQuota: Boolean(forceRefreshQuota),
    },
  });
}
