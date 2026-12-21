/**
 * @fileoverview Fork 独立设置卡片：车队云端统计绑定与上报控制 (TeamSettingsSection.js).
 * 外置为独立组件以最小化对上游 SettingsView.js 的侵入行数。
 */

import { h, patchAttr, patchClasses, patchText } from '../core/domPatch.js';
import { createSvgIcon } from '../icons/SvgIcon.js';
import { t } from '../i18n/index.js';
import {
  bindCloudTeam,
  setCloudTeamEnabledClient,
  syncCloudTeamNowClient,
  unbindCloudTeamClient,
} from '../store/forkTelemetryActions.js';
import { showUiToast, uiStore } from '../store/uiStore.js';
import { SegmentedControl } from '../components/ui/SegmentedControl.js';

function getTeamAutoUploadOptions() {
  return [
    { value: 'on', label: t('settings.str.on') },
    { value: 'off', label: t('settings.str.off') },
  ];
}

function fmtSyncRelTime(ms) {
  if (!ms) return t('team.sync.never');
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return t('team.sync.justNow');
  if (diffSec < 3600) return t('team.sync.minAgo', { n: Math.floor(diffSec / 60) });
  if (diffSec < 86400) return t('team.sync.hrAgo', { n: Math.floor(diffSec / 3600) });
  return t('team.sync.dayAgo', { n: Math.floor(diffSec / 86400) });
}

export function createTeamSettingsSection({ refreshScroll = () => {} } = {}) {
  let latestCloudTeam = null;
  let isBindingTeam = false;
  let isSyncingTeam = false;
  let unbindConfirmArmed = false;
  let unbindConfirmTimer = null;

  const teamPanelTitleEl = h('span', { text: t('settings.team.title') });
  const teamPanelStatusEl = h('span', { className: 'panel-meta', text: '' });

  const inviteInputEl = h('input', {
    type: 'text',
    className: 'settings-team-input',
    placeholder: t('settings.team.invitePlaceholder'),
    autocomplete: 'off',
    spellcheck: false,
  });
  const teamFeedbackEl = h('div', { className: 'settings-team-hint', hidden: true });
  const bindTeamBtnText = h('span', { text: t('settings.team.bindBtn') });
  const bindTeamBtn = h(
    'button',
    {
      type: 'button',
      className: 'btn btn-primary',
      onClick: async () => {
        if (isBindingTeam) return;
        const rawLink = String(inviteInputEl.value || '').trim();
        if (!rawLink) {
          patchText(teamFeedbackEl, t('settings.team.invitePlaceholder'));
          patchClasses(teamFeedbackEl, { 'is-error': true, 'is-ok': false });
          patchAttr(teamFeedbackEl, 'hidden', false);
          return;
        }
        isBindingTeam = true;
        patchAttr(bindTeamBtn, 'disabled', true);
        patchText(bindTeamBtnText, t('settings.team.bindingBtn'));
        patchAttr(teamFeedbackEl, 'hidden', true);
        try {
          const res = await bindCloudTeam(rawLink);
          if (res?.ok) {
            inviteInputEl.value = '';
            showUiToast({
              message: t('settings.team.bindOk', { team: res.status?.teamName || '' }),
              tone: 'ok',
              durationMs: 3200,
            });
          } else {
            patchText(teamFeedbackEl, res?.error || t('team.err.syncFailed'));
            patchClasses(teamFeedbackEl, { 'is-error': true, 'is-ok': false });
            patchAttr(teamFeedbackEl, 'hidden', false);
          }
        } catch (err) {
          patchText(teamFeedbackEl, err?.message || t('team.err.syncFailed'));
          patchClasses(teamFeedbackEl, { 'is-error': true, 'is-ok': false });
          patchAttr(teamFeedbackEl, 'hidden', false);
        } finally {
          isBindingTeam = false;
          patchAttr(bindTeamBtn, 'disabled', false);
          patchText(bindTeamBtnText, t('settings.team.bindBtn'));
          refreshScroll();
        }
      },
    },
    [createSvgIcon('link', { size: 12 }), bindTeamBtnText]
  );
  const teamUnboundDescEl = h('div', {
    className: 'settings-team-hint',
    text: t('settings.team.unboundDesc'),
  });
  const teamUnboundBox = h('div', { style: 'display:flex;flex-direction:column;gap:8px;' }, [
    teamUnboundDescEl,
    h('div', { className: 'settings-team-input-row' }, [inviteInputEl, bindTeamBtn]),
    teamFeedbackEl,
  ]);

  const teamBoundSummaryEl = h('div', { className: 'settings-team-meta-row' });
  const teamEmailMatchEl = h('div', { className: 'settings-team-hint' });
  const teamSyncMetaEl = h('div', { className: 'settings-team-hint text-mono' });
  const teamErrorEl = h('div', { className: 'settings-team-hint is-error', hidden: true });
  const teamAutoUploadLabelEl = h('label', { text: t('settings.team.autoUploadLabel') });
  const teamAutoUploadSwitch = SegmentedControl({
    modelValue: 'on',
    options: getTeamAutoUploadOptions(),
    compact: true,
    ariaLabel: t('settings.team.autoUploadLabel'),
    onUpdateModelValue: async (val) => {
      try {
        await setCloudTeamEnabledClient(val === 'on');
      } catch (err) {
        showUiToast({ message: err?.message || t('team.err.syncFailed'), tone: 'warn', durationMs: 3000 });
      }
    },
  });
  const viewTeamBtnText = h('span', { text: t('settings.team.viewTeamBtn') });
  const viewTeamBtn = h(
    'button',
    {
      type: 'button',
      className: 'btn btn-primary',
      onClick: () => uiStore.setState({ activeView: 'team' }),
    },
    [createSvgIcon('users', { size: 12 }), viewTeamBtnText]
  );
  const teamSyncNowBtnText = h('span', { text: t('settings.team.syncNowBtn') });
  const teamSyncNowBtn = h(
    'button',
    {
      type: 'button',
      className: 'btn btn-secondary',
      onClick: async () => {
        if (isSyncingTeam) return;
        isSyncingTeam = true;
        patchAttr(teamSyncNowBtn, 'disabled', true);
        patchText(teamSyncNowBtnText, t('settings.team.syncingBtn'));
        try {
          const res = await syncCloudTeamNowClient();
          if (res?.ok) {
            showUiToast({
              message: t('team.toast.synced', { n: Number(res.uploaded || 0) }),
              tone: 'ok',
              durationMs: 2800,
            });
          } else if (res?.error) {
            showUiToast({ message: res.error, tone: 'warn', durationMs: 3600 });
          }
        } catch (err) {
          showUiToast({ message: err?.message || t('team.err.syncFailed'), tone: 'warn', durationMs: 3600 });
        } finally {
          isSyncingTeam = false;
          patchAttr(teamSyncNowBtn, 'disabled', false);
          patchText(teamSyncNowBtnText, t('settings.team.syncNowBtn'));
        }
      },
    },
    [createSvgIcon('refresh', { size: 12 }), teamSyncNowBtnText]
  );
  const teamBackfillBtnText = h('span', { text: t('settings.team.backfillTodayBtn') });
  const teamBackfillBtn = h(
    'button',
    {
      type: 'button',
      className: 'btn btn-secondary',
      onClick: async () => {
        if (isSyncingTeam) return;
        isSyncingTeam = true;
        patchAttr(teamSyncNowBtn, 'disabled', true);
        patchAttr(teamBackfillBtn, 'disabled', true);
        patchText(teamBackfillBtnText, t('settings.team.syncingBtn'));
        try {
          const res = await syncCloudTeamNowClient({ backfillToday: true });
          if (res?.ok) {
            showUiToast({
              message: t('team.toast.synced', { n: Number(res.uploaded || 0) }),
              tone: 'ok',
              durationMs: 3200,
            });
          } else if (res?.error) {
            showUiToast({ message: res.error, tone: 'warn', durationMs: 3800 });
          }
        } catch (err) {
          showUiToast({ message: err?.message || t('team.err.syncFailed'), tone: 'warn', durationMs: 3600 });
        } finally {
          isSyncingTeam = false;
          patchAttr(teamSyncNowBtn, 'disabled', false);
          patchAttr(teamBackfillBtn, 'disabled', false);
          patchText(teamBackfillBtnText, t('settings.team.backfillTodayBtn'));
        }
      },
    },
    [teamBackfillBtnText]
  );
  const unbindTeamBtnText = h('span', { text: t('settings.team.unbindBtn') });
  const unbindTeamBtn = h(
    'button',
    {
      type: 'button',
      className: 'btn btn-secondary',
      onClick: async () => {
        if (!unbindConfirmArmed) {
          unbindConfirmArmed = true;
          patchText(unbindTeamBtnText, t('settings.team.unbindConfirmBtn'));
          clearTimeout(unbindConfirmTimer);
          unbindConfirmTimer = setTimeout(() => {
            unbindConfirmArmed = false;
            patchText(unbindTeamBtnText, t('settings.team.unbindBtn'));
          }, 3500);
          return;
        }
        clearTimeout(unbindConfirmTimer);
        unbindConfirmArmed = false;
        patchText(unbindTeamBtnText, t('settings.team.unbindBtn'));
        await unbindCloudTeamClient();
        showUiToast({ message: t('settings.team.unbindOk'), tone: 'info', durationMs: 2600 });
      },
    },
    [unbindTeamBtnText]
  );

  const teamBoundBox = h('div', { style: 'display:flex;flex-direction:column;gap:8px;', hidden: true }, [
    teamBoundSummaryEl,
    teamEmailMatchEl,
    teamSyncMetaEl,
    teamErrorEl,
    h('div', { className: 'form-row' }, [teamAutoUploadLabelEl, teamAutoUploadSwitch.el]),
    h('div', { className: 'settings-compact-actions' }, [viewTeamBtn, teamSyncNowBtn, teamBackfillBtn, unbindTeamBtn]),
  ]);

  const el = h('section', { className: 'panel' }, [
    h('div', { className: 'panel-header' }, [
      h('div', { className: 'panel-title' }, [createSvgIcon('users', { size: 14 }), teamPanelTitleEl]),
      teamPanelStatusEl,
    ]),
    teamUnboundBox,
    teamBoundBox,
  ]);

  function render(ct) {
    latestCloudTeam = ct || null;
    const isBound = Boolean(ct?.bound);
    patchAttr(teamUnboundBox, 'hidden', isBound);
    patchAttr(teamBoundBox, 'hidden', !isBound);
    if (!isBound) {
      patchText(teamPanelStatusEl, t('team.status.unbound'));
      return;
    }
    patchText(teamPanelStatusEl, ct.teamName || '');
    patchText(
      teamBoundSummaryEl,
      t('settings.team.boundSummary', {
        team: ct.teamName || '—',
        nickname: ct.nickname || '—',
        email: ct.emailMasked || '***',
      })
    );
    if (ct.emailMatched === 1) {
      patchText(teamEmailMatchEl, t('settings.team.matchedOk'));
      patchClasses(teamEmailMatchEl, { 'is-ok': true, 'is-error': false });
    } else if (ct.emailMatched === 0) {
      patchText(teamEmailMatchEl, t('settings.team.mismatchHint'));
      patchClasses(teamEmailMatchEl, { 'is-ok': false, 'is-error': true });
    } else {
      patchText(teamEmailMatchEl, t('settings.team.matchWaiting'));
      patchClasses(teamEmailMatchEl, { 'is-ok': false, 'is-error': false });
    }
    patchText(
      teamSyncMetaEl,
      t('settings.team.syncMeta', {
        time: fmtSyncRelTime(ct.lastSyncAtMs || ct.lastHeartbeatAtMs),
        pending: Number(ct.pendingCount || 0),
        total: Number(ct.totalUploadedCount || 0),
      })
    );
    const hasErr = Boolean(ct.lastSyncError);
    patchAttr(teamErrorEl, 'hidden', !hasErr);
    if (hasErr) patchText(teamErrorEl, ct.lastSyncError);
    teamAutoUploadSwitch.setProps({
      modelValue: ct.enabled !== false ? 'on' : 'off',
      options: getTeamAutoUploadOptions(),
    });
  }

  function refreshLocale() {
    patchText(teamPanelTitleEl, t('settings.team.title'));
    patchAttr(inviteInputEl, 'placeholder', t('settings.team.invitePlaceholder'));
    patchText(teamUnboundDescEl, t('settings.team.unboundDesc'));
    patchText(teamAutoUploadLabelEl, t('settings.team.autoUploadLabel'));
    patchText(viewTeamBtnText, t('settings.team.viewTeamBtn'));
    if (!isBindingTeam) patchText(bindTeamBtnText, t('settings.team.bindBtn'));
    if (!isSyncingTeam) {
      patchText(teamSyncNowBtnText, t('settings.team.syncNowBtn'));
      patchText(teamBackfillBtnText, t('settings.team.backfillTodayBtn'));
    }
    patchText(
      unbindTeamBtnText,
      unbindConfirmArmed ? t('settings.team.unbindConfirmBtn') : t('settings.team.unbindBtn')
    );
    render(latestCloudTeam);
  }

  function destroy() {
    if (unbindConfirmTimer) clearTimeout(unbindConfirmTimer);
    teamAutoUploadSwitch.destroy();
  }

  return { el, render, refreshLocale, destroy };
}
