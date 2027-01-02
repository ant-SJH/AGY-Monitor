/**
 * @fileoverview Fork 独立后端 API 路由分发器（车队云端同步 + 当前账号额度预估）。
 * 外置为独立模块以最小化对上游 api-actions.mjs 的侵入行数。
 */

import {
  bindCloudTeamByInviteLink,
  fetchCloudTeamStats,
  getCloudTeamPublicStatus,
  syncCloudTeamNow,
  unbindCloudTeam,
  updateCloudTeamOptions,
} from './cloud-team-sync.mjs';
import {
  getCurrentAccountScopeSummary,
  syncTeamQuotaSnapshotReadOnly,
} from './member-scope-estimator.mjs';

function jsonNoStore(status, payload) {
  return {
    status,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify(payload),
  };
}

/**
 * 分发 Fork 扩展 API 动作；若非 Fork 动作则返回 null 交由上游处理。
 *
 * @param {string} action
 * @param {any} data
 * @param {Function} buildTelemetryPayloadFn
 * @returns {Promise<{ status: number, contentType: string, headers: Record<string, string>, body: string } | null>}
 */
export async function dispatchForkBridgeApiRequest(action, data, buildTelemetryPayloadFn) {
  switch (action) {
    case 'cloud_team_status':
      return jsonNoStore(200, { ok: true, status: getCloudTeamPublicStatus() });
    case 'cloud_team_bind': {
      const out = await bindCloudTeamByInviteLink(data?.inviteLink || data?.url || '', {
        deviceLabel: data?.deviceLabel || '',
      });
      return jsonNoStore(out.ok ? 200 : 400, out);
    }
    case 'cloud_team_unbind':
      return jsonNoStore(200, unbindCloudTeam());
    case 'cloud_team_options':
      return jsonNoStore(
        200,
        updateCloudTeamOptions({
          enabled: typeof data?.enabled === 'boolean' ? data.enabled : undefined,
          deviceLabel: typeof data?.deviceLabel === 'string' ? data.deviceLabel : undefined,
        })
      );
    case 'cloud_team_sync': {
      const out = await syncCloudTeamNow({
        force: true,
        backfillToday: Boolean(data?.backfillToday),
        triggerRefreshFn: () => buildTelemetryPayloadFn('', false, { range: 'today' }),
      });
      return jsonNoStore(out.ok ? 200 : 502, out);
    }
    case 'cloud_team_stats': {
      const requestedRange = data?.range || 'cycle';
      if (requestedRange === 'cycle') {
        await syncTeamQuotaSnapshotReadOnly({ force: Boolean(data?.force) }).catch(() => {});
      }
      const out = await fetchCloudTeamStats({
        range: requestedRange,
        tzOffsetMin: data?.tzOffsetMin,
        force: Boolean(data?.force),
      });
      return jsonNoStore(out.ok ? 200 : out.unbound ? 400 : 502, out);
    }
    case 'account_scope_summary': {
      const out = await getCurrentAccountScopeSummary({
        range: data?.range || 'today',
        startMs: Number(data?.startMs || 0) || 0,
        endMs: Number(data?.endMs || 0) || 0,
        activeCascadeId: String(data?.activeCascadeId || ''),
        refreshUserStatus: data?.refreshUserStatus !== false,
        forceRefreshQuota: Boolean(data?.forceRefreshQuota),
      });
      return jsonNoStore(out.ok ? 200 : 500, out);
    }
    default:
      return null;
  }
}
