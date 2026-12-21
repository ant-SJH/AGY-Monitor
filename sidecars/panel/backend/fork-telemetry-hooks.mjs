/**
 * @fileoverview Fork 独立遥测旁路钩子（车队账本与当前账号分账观测）。
 * 外置为独立模块以最小化对上游 telemetry-builder.mjs 的侵入行数。
 */

import {
  getCloudTeamPublicStatus,
  observeLocalLedgerSnapshot,
  observeRuntimeAccountEmail,
} from './cloud-team-sync.mjs';
import {
  observeCurrentAccountSteps,
  observeCurrentAccountUserStatus,
} from './member-scope-estimator.mjs';

export function onForkUserStatusObserved(isRemote, userStatus) {
  if (isRemote || !userStatus?.email) return;
  try {
    observeRuntimeAccountEmail(userStatus.email);
  } catch {
    // 忽略旁路邮箱哈希比对异常
  }
  try {
    observeCurrentAccountUserStatus(userStatus);
  } catch {
    // 忽略旁路当前账号配额观测异常
  }
}

export function onForkStepsObserved(isRemote, cacheStore, resolveStepModel) {
  if (isRemote) return;
  try {
    observeLocalLedgerSnapshot(cacheStore, resolveStepModel);
  } catch {
    // 忽略旁路车队账本扫描异常
  }
  try {
    observeCurrentAccountSteps(cacheStore, resolveStepModel);
  } catch {
    // 忽略旁路当前账号分账扫描异常
  }
}

export function getForkTelemetryFields() {
  return {
    cloudTeam: getCloudTeamPublicStatus(),
  };
}
