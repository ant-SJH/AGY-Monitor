export const WINDOW_BRIDGE_KEY = '__AGUsageMonitorBridge';
export const WINDOW_BRIDGE_ROUTE_KEY = 'hostRouteCascadeId';
export const WINDOW_BRIDGE_ENDPOINT_KEY = 'endpointId';
export const WINDOW_BRIDGE_ENDPOINT_HEADER = 'X-Usage-Monitor-Endpoint';
export const LOCAL_ENDPOINT_ID = 'local';
export const WINDOW_OVERLAY_KEY = '__AGUsageMonitorOverlay';

export const WINDOW_OVERLAY_METHODS = Object.freeze({
  ensureAlive: 'ensureAlive',
  getDockKind: 'getDockKind',
  getMountMode: 'getMountMode',
  updateBridge: 'updateBridge',
  applyMountMode: 'applyMountMode',
  syncHostRoute: 'syncHostRoute',
  deliverRpc: 'deliverRpc',
  dispose: 'dispose',
});

export const BRIDGE_API_ROUTE_DEFS = Object.freeze([
  Object.freeze({ path: '/api/telemetry', method: 'GET', action: 'telemetry' }),
  Object.freeze({ path: '/api/settings', method: 'POST', action: 'settings' }),
  Object.freeze({ path: '/api/settings/reset', method: 'POST', action: 'settings_reset' }),
  Object.freeze({ path: '/api/cache/rebuild', method: 'POST', action: 'cache_rebuild' }),
  Object.freeze({ path: '/api/cloud-sync', method: 'POST', action: 'cloud_sync' }),
  Object.freeze({ path: '/api/plugin-update', method: 'POST', action: 'plugin_update' }),
  Object.freeze({ path: '/api/bridge/relaunch', method: 'POST', action: 'bridge_relaunch' }),
  Object.freeze({ path: '/api/export-file', method: 'POST', action: 'export_file' }),
  Object.freeze({ path: '/api/reveal-file', method: 'POST', action: 'reveal_file' }),
  Object.freeze({ path: '/api/cloud-team/status', method: 'GET', action: 'cloud_team_status' }),
  Object.freeze({ path: '/api/cloud-team/bind', method: 'POST', action: 'cloud_team_bind' }),
  Object.freeze({ path: '/api/cloud-team/unbind', method: 'POST', action: 'cloud_team_unbind' }),
  Object.freeze({ path: '/api/cloud-team/options', method: 'POST', action: 'cloud_team_options' }),
  Object.freeze({ path: '/api/cloud-team/sync', method: 'POST', action: 'cloud_team_sync' }),
  Object.freeze({ path: '/api/cloud-team/stats', method: 'POST', action: 'cloud_team_stats' }),
  Object.freeze({ path: '/api/account-scope/summary', method: 'POST', action: 'account_scope_summary' }),
  Object.freeze({ path: '/api/account-scope/config', method: 'POST', action: 'account_scope_config' }),
]);

export const BRIDGE_API_PATHS = Object.freeze(BRIDGE_API_ROUTE_DEFS.map((r) => r.path));

export function readInjectedWindowBridge() {
  return typeof window === 'undefined' ? undefined : window[WINDOW_BRIDGE_KEY];
}
