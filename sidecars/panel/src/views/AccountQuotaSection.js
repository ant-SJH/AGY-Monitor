/**
 * @fileoverview Fork 独立组件：用量统计账号胶囊与 Gemini 5H / 周额度预估卡片 (AccountQuotaSection.js).
 * 外置为独立模块以最小化对上游 ConsumptionView.js 的侵入行数。
 */

import { h, patchAttr, patchClasses, patchText } from '../core/domPatch.js';
import { formatUsd } from '../core/formatters.js';
import { t } from '../i18n/index.js';
import { createSvgIcon } from '../icons/SvgIcon.js';
import { matchesConsumptionRange, telemetryStore } from '../store/telemetryStore.js';
import {
  fetchAccountScopeSummaryClient,
  onForkManualRefresh,
} from '../store/forkTelemetryActions.js';

function formatDurationShortMs(ms) {
  const totalMin = Math.max(0, Math.ceil(Number(ms || 0) / 60_000));
  if (totalMin < 60) return `${totalMin}m`;
  const totalHours = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  if (totalHours < 24) return remMin > 0 ? `${totalHours}h ${remMin}m` : `${totalHours}h`;
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

function resolveQuotaToneClass(usedPct) {
  const n = Number(usedPct || 0);
  if (n >= 85) return 'is-danger';
  if (n >= 60) return 'is-warn';
  return 'is-ok';
}

function createQuotaColumn(labelKey) {
  const labelEl = h('span', { className: 'cons-quota-label', text: t(labelKey) });
  const resetEl = h('span', { className: 'cons-quota-reset text-mono', text: '' });
  const totalEl = h('strong', { className: 'cons-quota-total text-mono', text: t('cons.acctEstPending') });
  const pctEl = h('span', { className: 'cons-acct-pct-text is-ok text-mono', text: '0%' });
  const barFillEl = h('div', { className: 'cons-acct-bar-fill is-ok', style: 'width:0%;' });
  const footEl = h('div', { className: 'cons-quota-foot text-mono', text: '' });
  const el = h('div', { className: 'cons-quota-col' }, [
    h('div', { className: 'cons-quota-row-top' }, [labelEl, resetEl]),
    h('div', { className: 'cons-quota-row-hero' }, [totalEl]),
    h('div', { className: 'cons-quota-bar-row' }, [
      h('div', { className: 'cons-acct-bar' }, [barFillEl]),
      pctEl,
    ]),
    footEl,
  ]);
  return { el, labelEl, resetEl, totalEl, pctEl, barFillEl, footEl };
}

export function createAccountQuotaSection({ dateSpanBadge, onStateChanged = () => {} } = {}) {
  let accountFilterEnabled = true;
  let accountScopeData = null;
  let accountScopeReqSeq = 0;
  let lastAccountFetchKey = '';
  let lastAccountFetchAtMs = 0;
  let unsubManualRefresh = null;

  const accountDotEl = h('span', { className: 'cons-account-dot', 'aria-hidden': 'true' });
  const accountEmailEl = h('span', { className: 'cons-account-email text-mono', text: '' });
  const accountTierEl = h('span', { className: 'cons-account-tier', hidden: true, text: '' });
  const accountCloseIcon = h('span', { className: 'cons-account-x', 'aria-hidden': 'true' }, [
    createSvgIcon('close', { size: 10 }),
  ]);
  const pillEl = h(
    'button',
    {
      type: 'button',
      className: 'cons-account-pill is-active',
      hidden: true,
      'aria-pressed': 'true',
      onClick: () => {
        accountFilterEnabled = !accountFilterEnabled;
        syncAccountScopePill();
        if (accountFilterEnabled) {
          void load({ force: false });
        }
        onStateChanged();
      },
    },
    [accountDotEl, accountEmailEl, accountTierEl, accountCloseIcon]
  );

  const acctQuotaTitleEl = h('span', { text: t('cons.acctQuotaTitle') });
  const acctQuotaTierBadgeEl = h('span', { className: 'cons-quota-tier-badge', hidden: true, text: '' });
  const quota5hCol = createQuotaColumn('cons.acct5hTitle');
  const quotaWeekCol = createQuotaColumn('cons.acctWeekTitle');

  const panelEl = h('section', { className: 'panel cons-acct-quota-panel', hidden: true }, [
    h('div', { className: 'panel-header cons-quota-head' }, [
      h('span', { className: 'panel-title cons-quota-head-title' }, [
        createSvgIcon('clock', { size: 13 }),
        acctQuotaTitleEl,
      ]),
      acctQuotaTierBadgeEl,
    ]),
    h('div', { className: 'cons-quota-matrix' }, [quota5hCol.el, quotaWeekCol.el]),
  ]);

  function syncAccountScopePill() {
    const acctInfo = accountScopeData?.account;
    const displayLabel = acctInfo?.accountLabel || acctInfo?.emailMasked || '';
    const avail = Boolean(accountScopeData?.available && displayLabel);
    patchAttr(pillEl, 'hidden', !avail);
    if (dateSpanBadge) {
      patchAttr(dateSpanBadge, 'hidden', avail);
    }
    if (!avail) return;
    patchText(accountEmailEl, displayLabel);
    const hasTier = Boolean(acctInfo.tierShort);
    patchAttr(accountTierEl, 'hidden', !hasTier);
    if (hasTier) patchText(accountTierEl, acctInfo.tierShort);
    patchClasses(pillEl, { 'is-active': accountFilterEnabled });
    patchAttr(pillEl, 'aria-pressed', accountFilterEnabled ? 'true' : 'false');
    patchAttr(
      pillEl,
      'title',
      accountFilterEnabled ? t('cons.acctPillActiveTip') : t('cons.acctPillInactiveTip')
    );
  }

  function renderQuotaColumn(col, est) {
    if (!est || !est.available) {
      patchText(col.resetEl, '');
      patchText(col.totalEl, '--');
      patchText(col.pctEl, '--');
      patchClasses(col.pctEl, { 'is-ok': true, 'is-warn': false, 'is-danger': false });
      col.barFillEl.style.width = '0%';
      patchClasses(col.barFillEl, { 'is-ok': true, 'is-warn': false, 'is-danger': false });
      patchText(col.footEl, t('cons.acctNoData'));
      patchAttr(col.el, 'title', null);
      return;
    }

    const usedPct = Math.max(0, Math.min(100, Number(est.usedPct || 0)));
    const tone = resolveQuotaToneClass(usedPct);

    patchText(
      col.resetEl,
      est.msUntilReset > 0
        ? t('cons.acctResetIn', { time: formatDurationShortMs(est.msUntilReset) })
        : ''
    );

    patchText(
      col.totalEl,
      est.estTotalUsd !== null && est.estTotalUsd !== undefined
        ? formatUsd(est.estTotalUsd)
        : t('cons.acctEstPending')
    );

    patchText(col.pctEl, `${usedPct.toFixed(1)}%`);
    patchClasses(col.pctEl, {
      'is-ok': tone === 'is-ok',
      'is-warn': tone === 'is-warn',
      'is-danger': tone === 'is-danger',
    });
    col.barFillEl.style.width = `${usedPct}%`;
    patchClasses(col.barFillEl, {
      'is-ok': tone === 'is-ok',
      'is-warn': tone === 'is-warn',
      'is-danger': tone === 'is-danger',
    });

    patchText(
      col.footEl,
      est.cycleCalls > 0
        ? t('cons.acctCycleUsed', { used: formatUsd(est.cycleUsedUsd || 0) })
        : t('cons.acctCycleIdle')
    );

    const tip =
      est.estimateSource === 'team_window'
        ? t('cons.acctSrcTeamWindow', {
            teamUsd: formatUsd(est.teamCycleUsedUsd || 0),
            selfUsd: formatUsd(est.cycleUsedUsd || 0),
            pct: usedPct.toFixed(1),
          })
        : est.estimateSource === 'delta'
          ? t('cons.acctSrcDelta', {
              usd: formatUsd(est.deltaUsd || 0),
              pct: Number(est.deltaPct || 0).toFixed(1),
            })
          : est.estimateSource === 'window'
            ? t('cons.acctSrcWindow', {
                usd: formatUsd(est.cycleUsedUsd || 0),
                pct: usedPct.toFixed(1),
              })
            : null;
    patchAttr(col.el, 'title', tip);
  }

  function renderAccountQuotaPanel() {
    const gq = accountScopeData?.geminiQuota;
    const showCard = Boolean(
      accountFilterEnabled && accountScopeData?.available && (gq?.fiveHour || gq?.weekly)
    );
    patchAttr(panelEl, 'hidden', !showCard);
    if (!showCard) return;

    const tierRaw = accountScopeData.account?.tierName || accountScopeData.account?.tierShort || '';
    const badgeText = gq?.teamScoped
      ? t('cons.acctTeamQuotaBadge', {
          team: gq.teamName || t('nav.team'),
        })
      : tierRaw;
    patchAttr(acctQuotaTierBadgeEl, 'hidden', !badgeText);
    if (badgeText) patchText(acctQuotaTierBadgeEl, badgeText);

    renderQuotaColumn(quota5hCol, gq?.fiveHour || null);
    renderQuotaColumn(quotaWeekCol, gq?.weekly || null);
  }

  function syncUi() {
    syncAccountScopePill();
    renderAccountQuotaPanel();
  }

  function refreshLocale() {
    patchText(acctQuotaTitleEl, t('cons.acctQuotaTitle'));
    patchText(quota5hCol.labelEl, t('cons.acct5hTitle'));
    patchText(quotaWeekCol.labelEl, t('cons.acctWeekTitle'));
    syncUi();
  }

  async function load({ force = false, forceRefreshQuota = false, refreshUserStatus = true } = {}) {
    const st = telemetryStore.getState();
    const range = st.selectedTimeRange || 'today';
    const startMs = range === 'custom' ? Number(st.customStartMs || 0) : 0;
    const endMs = range === 'custom' ? Number(st.customEndMs || 0) : 0;
    const rev = Number(st.telemetry?.consumption?.revision || 0);
    const fetchKey = `${range}:${startMs}:${endMs}:${rev}`;
    const nowMs = Date.now();
    if (
      !force &&
      !forceRefreshQuota &&
      fetchKey === lastAccountFetchKey &&
      nowMs - lastAccountFetchAtMs < 2000
    ) {
      return;
    }
    lastAccountFetchKey = fetchKey;
    lastAccountFetchAtMs = nowMs;
    const seq = ++accountScopeReqSeq;
    try {
      const res = await fetchAccountScopeSummaryClient({
        range,
        startMs,
        endMs,
        activeCascadeId: st.telemetry?.activeConversation?.cascadeId || '',
        refreshUserStatus,
        forceRefreshQuota: Boolean(forceRefreshQuota),
      });
      if (seq !== accountScopeReqSeq) return;
      if (res && res.ok) {
        accountScopeData = res;
        syncAccountScopePill();
        onStateChanged();
      }
    } catch {
      // Silently degrade to all-local stats when endpoint is unavailable (e.g. unit tests)
    }
  }

  function setPollingActive(active) {
    if (active) {
      if (!unsubManualRefresh) {
        unsubManualRefresh = onForkManualRefresh(() => {
          void load({ force: true, forceRefreshQuota: true });
        });
      }
    } else if (unsubManualRefresh) {
      unsubManualRefresh();
      unsubManualRefresh = null;
    }
  }

  function destroy() {
    setPollingActive(false);
  }

  function resolveExportTelemetry(telemetry, selectedTimeRange, customStartMs, customEndMs) {
    if (
      accountFilterEnabled &&
      accountScopeData?.available &&
      accountScopeData.consumption &&
      matchesConsumptionRange(
        accountScopeData.consumption.selectedRange,
        selectedTimeRange,
        customStartMs,
        customEndMs
      )
    ) {
      return {
        ...telemetry,
        consumption: accountScopeData.consumption,
        modelBreakdown: accountScopeData.modelBreakdown || [],
      };
    }
    return null;
  }

  function resolveEffectiveSlice(slice) {
    const useAccountFiltered = Boolean(
      accountFilterEnabled &&
        accountScopeData?.available &&
        accountScopeData?.consumption &&
        matchesConsumptionRange(
          accountScopeData.consumption.selectedRange,
          slice.range,
          slice.customStartMs,
          slice.customEndMs
        )
    );
    return {
      useAccountFiltered,
      cons: useAccountFiltered ? accountScopeData.consumption : slice.consumption || {},
      effectiveModels: useAccountFiltered
        ? accountScopeData.modelBreakdown || []
        : slice.modelBreakdown,
      stateTuple: [accountFilterEnabled, accountScopeData],
    };
  }

  return {
    pillEl,
    panelEl,
    syncUi,
    refreshLocale,
    load,
    setPollingActive,
    destroy,
    resolveExportTelemetry,
    resolveEffectiveSlice,
  };
}
