/**
 * @fileoverview Team Usage View (车队统计标签页).
 * Displays member weighted costs, percentage share bar, online heartbeat,
 * per-member expandable model group breakdown, and active dynamic multipliers
 * inside the AGY Monitor popover, floating window, and sidebar.
 */

import { defineComponent } from '../core/component.js';
import { h, patchAttr, patchClasses, patchText } from '../core/domPatch.js';
import { formatCompactTokens } from '../../shared/telemetry-display-rules.mjs';
import { createSvgIcon } from '../icons/SvgIcon.js';
import { i18nStore, t } from '../i18n/index.js';
import { telemetryStore } from '../store/telemetryStore.js';
import {
  fetchCloudTeamStatsClient,
  syncCloudTeamNowClient,
} from '../store/forkTelemetryActions.js';
import { getVisibleMonitorView, showUiToast, uiStore } from '../store/uiStore.js';
import { CustomScrollbar } from '../components/ui/CustomScrollbar.js';
import { SegmentedControl } from '../components/ui/SegmentedControl.js';

const TEAM_MEMBER_COLORS = Object.freeze([
  'hsl(217 86% 56%)',
  'hsl(152 68% 42%)',
  'hsl(35 92% 50%)',
  'hsl(265 76% 60%)',
  'hsl(332 76% 56%)',
  'hsl(192 84% 46%)',
  'hsl(16 86% 56%)',
  'hsl(84 64% 44%)',
]);

function getTeamRangeOptions() {
  return [
    { value: 'today', label: t('team.range.today') },
    { value: '7d', label: t('team.range.7d') },
    { value: 'month', label: t('team.range.month') },
    { value: 'cycle', label: t('team.range.cycle') },
    { value: 'all', label: t('team.range.all') },
  ];
}

function fmtUsdCompact(v) {
  const n = Number(v || 0);
  if (!Number.isFinite(n) || n <= 0) return '$0.00';
  if (n >= 100) return `$${n.toFixed(1)}`;
  if (n >= 1) return `$${n.toFixed(2)}`;
  if (n >= 0.01) return `$${n.toFixed(3)}`;
  return `$${n.toFixed(4)}`;
}

function fmtRelativeShort(ms) {
  if (!ms) return t('team.sync.never');
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return t('team.sync.justNow');
  if (diffSec < 3600) return t('team.sync.minAgo', { n: Math.floor(diffSec / 60) });
  if (diffSec < 86400) return t('team.sync.hrAgo', { n: Math.floor(diffSec / 3600) });
  return t('team.sync.dayAgo', { n: Math.floor(diffSec / 86400) });
}

export const TeamView = defineComponent({
  name: 'TeamView',
  setup({ onCleanup }) {
    let viewScrollbar = null;
    let selectedRange = 'month';
    let isLoading = false;
    let isSyncing = false;
    let latestStats = null;
    let latestError = '';
    const expandedMemberIds = new Set();
    let reqSeq = 0;

    const refreshScroll = () => {
      viewScrollbar?.refresh?.();
    };

    const teamTitleEl = h('span', { text: t('team.title') });
    const statusDotEl = h('span', { className: 'team-status-dot' });
    const statusTextEl = h('span', { text: '' });
    const statusPillEl = h('span', { className: 'team-status-pill' }, [statusDotEl, statusTextEl]);

    const syncNowBtn = h(
      'button',
      {
        type: 'button',
        className: 'icon-btn',
        title: t('team.syncNow'),
        'aria-label': t('team.syncNow'),
        onClick: async () => {
          if (isSyncing) return;
          isSyncing = true;
          patchClasses(syncNowBtn, { 'is-spinning': true });
          try {
            const res = await syncCloudTeamNowClient();
            if (res?.ok) {
              showUiToast({
                message: t('team.toast.synced', { n: Number(res.uploaded || 0) }),
                tone: 'ok',
                durationMs: 2600,
              });
            } else if (res?.error) {
              showUiToast({ message: res.error, tone: 'warn', durationMs: 3600 });
            }
          } catch (err) {
            showUiToast({ message: err?.message || t('team.err.syncFailed'), tone: 'warn', durationMs: 3600 });
          } finally {
            isSyncing = false;
            patchClasses(syncNowBtn, { 'is-spinning': false });
            await loadTeamStats({ force: true });
          }
        },
      },
      [createSvgIcon('refresh', { size: 13 })]
    );

    const rangeControl = SegmentedControl({
      modelValue: selectedRange,
      options: getTeamRangeOptions(),
      compact: true,
      ariaLabel: t('team.range.aria'),
      onUpdateModelValue: (val) => {
        if (!val || val === selectedRange) return;
        selectedRange = val;
        rangeControl.setProps({ modelValue: selectedRange, options: getTeamRangeOptions() });
        void loadTeamStats({ force: false });
      },
    });

    const summaryCard = h('section', { className: 'panel' }, [
      h('div', { className: 'panel-header' }, [
        h('div', { className: 'panel-title' }, [createSvgIcon('users', { size: 14 }), teamTitleEl]),
        h('div', { className: 'team-head-meta' }, [statusPillEl, syncNowBtn]),
      ]),
      h('div', { className: 'team-range-bar' }, [rangeControl.el]),
    ]);

    const kpiCostVal = h('div', { className: 'team-kpi-value text-mono', text: '$0.00' });
    const kpiCostSub = h('div', { className: 'team-kpi-sub text-mono', text: '' });
    const kpiCostLabel = h('div', { className: 'team-kpi-label', text: t('team.kpi.totalCost') });

    const kpiTokVal = h('div', { className: 'team-kpi-value text-mono', text: '0' });
    const kpiTokSub = h('div', { className: 'team-kpi-sub text-mono', text: '' });
    const kpiTokLabel = h('div', { className: 'team-kpi-label', text: t('team.kpi.totalTokens') });

    const kpiMyVal = h('div', { className: 'team-kpi-value is-accent text-mono', text: '0%' });
    const kpiMySub = h('div', { className: 'team-kpi-sub text-mono', text: '' });
    const kpiMyLabel = h('div', { className: 'team-kpi-label', text: t('team.kpi.myShare') });

    const kpiGridEl = h('div', { className: 'team-kpi-grid' }, [
      h('div', { className: 'team-kpi-tile' }, [kpiCostLabel, kpiCostVal, kpiCostSub]),
      h('div', { className: 'team-kpi-tile' }, [kpiTokLabel, kpiTokVal, kpiTokSub]),
      h('div', { className: 'team-kpi-tile' }, [kpiMyLabel, kpiMyVal, kpiMySub]),
    ]);

    const shareTrackEl = h('div', { className: 'team-share-track' });
    const memberListEl = h('div', { className: 'team-member-list' });
    const membersTitleEl = h('span', { text: t('team.membersTitle') });
    const membersMetaEl = h('span', { className: 'panel-meta', text: '' });

    const membersCard = h('section', { className: 'panel' }, [
      h('div', { className: 'panel-header' }, [
        h('div', { className: 'panel-title' }, [membersTitleEl]),
        membersMetaEl,
      ]),
      kpiGridEl,
      shareTrackEl,
      memberListEl,
    ]);

    const multTitleEl = h('span', { text: t('team.multipliersTitle') });
    const multListEl = h('div', { className: 'team-mult-list' });
    const multCard = h('section', { className: 'panel', hidden: true }, [
      h('div', { className: 'panel-header' }, [h('div', { className: 'panel-title' }, [multTitleEl])]),
      multListEl,
    ]);

    const stateNoticeEl = h('section', { className: 'panel', hidden: true });
    const stackEl = h('div', { className: 'team-tab-stack' }, [
      summaryCard,
      stateNoticeEl,
      membersCard,
      multCard,
    ]);

    viewScrollbar = CustomScrollbar({
      contentEl: stackEl,
      className: 'view-pane',
    });

    const rootEl = h('div', { className: 'team-view-root' }, [viewScrollbar.el]);

    function renderSyncStatusPill() {
      const ct = telemetryStore.getState().telemetry?.cloudTeam;
      if (!ct?.bound) {
        patchText(teamTitleEl, t('team.title'));
        patchText(statusTextEl, t('team.status.unbound'));
        patchClasses(statusPillEl, { 'is-ok': false, 'is-warn': false });
        return;
      }
      patchText(teamTitleEl, ct.teamName || t('team.title'));
      if (ct.lastSyncError) {
        patchText(statusTextEl, t('team.status.error'));
        patchAttr(statusPillEl, 'title', ct.lastSyncError);
        patchClasses(statusPillEl, { 'is-ok': false, 'is-warn': true });
      } else if (ct.emailMatched === 0) {
        patchText(statusTextEl, t('team.status.emailMismatch'));
        patchAttr(statusPillEl, 'title', t('settings.team.mismatchHint'));
        patchClasses(statusPillEl, { 'is-ok': false, 'is-warn': true });
      } else if (ct.enabled === false) {
        patchText(statusTextEl, t('team.status.paused'));
        patchClasses(statusPillEl, { 'is-ok': false, 'is-warn': false });
      } else {
        patchText(statusTextEl, fmtRelativeShort(ct.lastHeartbeatAtMs || ct.lastSyncAtMs));
        patchAttr(statusPillEl, 'title', t('team.status.syncedTitle'));
        patchClasses(statusPillEl, { 'is-ok': true, 'is-warn': false });
      }
    }

    function renderBody() {
      renderSyncStatusPill();
      const ct = telemetryStore.getState().telemetry?.cloudTeam;
      if (!ct?.bound) {
        patchAttr(membersCard, 'hidden', true);
        patchAttr(multCard, 'hidden', true);
        patchAttr(stateNoticeEl, 'hidden', false);
        stateNoticeEl.innerHTML = '';
        stateNoticeEl.appendChild(
          h('div', { className: 'team-empty-box' }, [
            h('div', { text: t('team.unboundHint') }),
            h(
              'button',
              {
                type: 'button',
                className: 'btn btn-primary',
                style: 'margin-top: 10px;',
                onClick: () => uiStore.setState({ activeView: 'settings' }),
              },
              [t('team.goBindBtn')]
            ),
          ])
        );
        refreshScroll();
        return;
      }

      if (latestError && !latestStats) {
        patchAttr(membersCard, 'hidden', true);
        patchAttr(multCard, 'hidden', true);
        patchAttr(stateNoticeEl, 'hidden', false);
        stateNoticeEl.innerHTML = '';
        stateNoticeEl.appendChild(h('div', { className: 'team-empty-box', text: latestError }));
        refreshScroll();
        return;
      }

      if (!latestStats) {
        patchAttr(membersCard, 'hidden', true);
        patchAttr(multCard, 'hidden', true);
        patchAttr(stateNoticeEl, 'hidden', false);
        stateNoticeEl.innerHTML = '';
        stateNoticeEl.appendChild(
          h('div', { className: 'team-empty-box', text: isLoading ? t('team.loading') : t('team.empty') })
        );
        refreshScroll();
        return;
      }

      patchAttr(stateNoticeEl, 'hidden', true);
      patchAttr(membersCard, 'hidden', false);

      const totals = latestStats.totals || {};
      const members = Array.isArray(latestStats.members) ? latestStats.members : [];
      const selfMember = members.find((m) => m.isSelf);

      patchText(kpiCostVal, fmtUsdCompact(totals.weightedCostUsd));
      patchText(kpiCostSub, `1x ${fmtUsdCompact(totals.baseCostUsd)}`);
      patchText(kpiTokVal, formatCompactTokens(totals.totalTokens || 0));
      patchText(kpiTokSub, t('team.callsCount', { n: Number(totals.calls || 0) }));
      patchText(kpiMyVal, selfMember ? `${Number(selfMember.sharePct || 0).toFixed(1)}%` : '—');
      patchText(kpiMySub, selfMember ? fmtUsdCompact(selfMember.weightedCostUsd) : '');

      const onlineCount = members.filter((m) => m.online).length;
      patchText(membersMetaEl, t('team.onlineMeta', { online: onlineCount, total: members.length }));

      // Stacked share bar
      shareTrackEl.innerHTML = '';
      members.forEach((m, idx) => {
        const pct = Number(m.sharePct || 0);
        if (pct <= 0) return;
        const color = TEAM_MEMBER_COLORS[idx % TEAM_MEMBER_COLORS.length];
        shareTrackEl.appendChild(
          h('div', {
            className: 'team-share-seg',
            style: `width:${pct}%;background:${color};`,
            title: `${m.nickname}: ${pct.toFixed(1)}% (${fmtUsdCompact(m.weightedCostUsd)})`,
          })
        );
      });

      // Member rows
      memberListEl.innerHTML = '';
      if (members.length === 0) {
        memberListEl.appendChild(h('div', { className: 'team-empty-box', text: t('team.empty') }));
      } else {
        members.forEach((m, idx) => {
          const color = TEAM_MEMBER_COLORS[idx % TEAM_MEMBER_COLORS.length];
          const isExpanded = expandedMemberIds.has(m.memberId);
          const pct = Number(m.sharePct || 0);
          const isOnline = Boolean(m.online);
          const lastSeenLabel = m.lastHeartbeatAtMs
            ? t('team.lastSeenAgo', { time: fmtRelativeShort(m.lastHeartbeatAtMs) })
            : t('team.neverSeen');
          const presenceTitle = isOnline
            ? m.lastHeartbeatAtMs
              ? `${t('team.online')} · ${fmtRelativeShort(m.lastHeartbeatAtMs)}`
              : t('team.online')
            : `${t('team.offline')} · ${lastSeenLabel}`;
          const metaLeftParts = [
            formatCompactTokens(m.totalTokens || 0),
            t('team.callsCount', { n: Number(m.calls || 0) }),
          ];
          if (!isOnline) {
            metaLeftParts.push(lastSeenLabel);
          }
          const children = [
            h('div', { className: 'team-member-top' }, [
              h('div', { className: 'team-member-left' }, [
                h('span', { className: 'team-member-swatch', style: `background:${color};` }),
                h('span', { className: 'team-member-name', text: m.nickname }),
                m.isSelf ? h('span', { className: 'team-self-tag', text: t('team.selfTag') }) : null,
                h(
                  'span',
                  {
                    className: `team-presence-badge${isOnline ? ' is-online' : ' is-offline'}`,
                    title: presenceTitle,
                  },
                  [
                    h('span', { className: 'team-presence-dot' }),
                    h('span', { text: isOnline ? t('team.online') : t('team.offline') }),
                  ]
                ),
              ]),
              h('div', { className: 'team-member-right text-mono' }, [
                h('span', { className: 'team-member-cost', text: fmtUsdCompact(m.weightedCostUsd) }),
                h('span', { className: 'team-member-pct', text: `${pct.toFixed(1)}%` }),
              ]),
            ]),
            h('div', { className: 'team-member-bar' }, [
              h('div', {
                className: 'team-member-bar-fill',
                style: `width:${Math.min(100, pct)}%;background:${color};`,
              }),
            ]),
            h('div', { className: 'team-member-meta text-mono' }, [
              h('span', {
                className: 'team-member-meta-left',
                text: metaLeftParts.join(' · '),
              }),
              h('span', {
                text:
                  m.estimatedSplitUsd > 0
                    ? `${t('team.estSplit')}: ${fmtUsdCompact(m.estimatedSplitUsd)}`
                    : `1x ${fmtUsdCompact(m.baseCostUsd)}`,
              }),
            ]),
          ];

          if (isExpanded) {
            const models = Array.isArray(m.models) ? m.models : [];
            const detailBox = h('div', { className: 'team-member-models' });
            if (models.length === 0) {
              detailBox.appendChild(
                h('div', { className: 'team-model-line', text: t('team.noModelUsage') })
              );
            } else {
              for (const mg of models) {
                const nameNodes = [h('span', { text: mg.displayName || mg.groupKey })];
                if (Number(mg.effectiveMultiplier) !== 1) {
                  nameNodes.push(
                    h('span', {
                      className: 'team-mult-badge',
                      text: `${mg.effectiveMultiplier}x`,
                    })
                  );
                }
                detailBox.appendChild(
                  h('div', { className: 'team-model-line' }, [
                    h('span', {}, nameNodes),
                    h('span', {
                      className: 'text-mono',
                      text: `${formatCompactTokens(mg.totalTokens || 0)} · ${fmtUsdCompact(mg.weightedCostUsd)}`,
                    }),
                  ])
                );
              }
            }
            children.push(detailBox);
          }

          memberListEl.appendChild(
            h(
              'div',
              {
                className: `team-member-card${m.isSelf ? ' is-self' : ''}${isOnline ? ' is-online' : ' is-offline'}`,
                onClick: () => {
                  if (expandedMemberIds.has(m.memberId)) expandedMemberIds.delete(m.memberId);
                  else expandedMemberIds.add(m.memberId);
                  renderBody();
                },
              },
              children
            )
          );
        });
      }

      // Active dynamic multipliers
      const activeMults = (latestStats.activeMultipliers || []).filter(
        (am) => Number(am.multiplier) !== 1
      );
      if (activeMults.length > 0) {
        patchAttr(multCard, 'hidden', false);
        multListEl.innerHTML = '';
        for (const am of activeMults) {
          multListEl.appendChild(
            h('span', { className: 'team-mult-chip' }, [
              h('span', { text: am.displayName || am.groupKey }),
              h('span', { className: 'team-mult-badge', text: `${am.multiplier}x` }),
            ])
          );
        }
      } else {
        patchAttr(multCard, 'hidden', true);
      }

      refreshScroll();
    }

    async function loadTeamStats({ force = false } = {}) {
      const ct = telemetryStore.getState().telemetry?.cloudTeam;
      if (!ct?.bound) {
        latestStats = null;
        latestError = '';
        renderBody();
        return;
      }
      const seq = ++reqSeq;
      isLoading = true;
      renderBody();
      try {
        const res = await fetchCloudTeamStatsClient({ range: selectedRange, force });
        if (seq !== reqSeq) return;
        if (res?.ok) {
          latestStats = res;
          latestError = '';
        } else {
          latestError = res?.error || t('team.err.loadFailed');
        }
      } catch (err) {
        if (seq !== reqSeq) return;
        latestError = err?.message || t('team.err.loadFailed');
      } finally {
        if (seq === reqSeq) {
          isLoading = false;
          renderBody();
        }
      }
    }

    function refreshLabels() {
      patchText(kpiCostLabel, t('team.kpi.totalCost'));
      patchText(kpiTokLabel, t('team.kpi.totalTokens'));
      patchText(kpiMyLabel, t('team.kpi.myShare'));
      patchText(membersTitleEl, t('team.membersTitle'));
      patchText(multTitleEl, t('team.multipliersTitle'));
      patchAttr(syncNowBtn, 'title', t('team.syncNow'));
      patchAttr(syncNowBtn, 'aria-label', t('team.syncNow'));
      rangeControl.setProps({ modelValue: selectedRange, options: getTeamRangeOptions() });
      renderBody();
    }

    function handleTeamViewVisible() {
      const ct = telemetryStore.getState().telemetry?.cloudTeam;
      if (ct?.bound && Number(ct.pendingCount || 0) > 0 && !isSyncing) {
        isSyncing = true;
        patchClasses(syncNowBtn, { 'is-spinning': true });
        void syncCloudTeamNowClient()
          .catch(() => {})
          .finally(() => {
            isSyncing = false;
            patchClasses(syncNowBtn, { 'is-spinning': false });
            void loadTeamStats({ force: true });
          });
      } else {
        void loadTeamStats({ force: false });
      }
    }

    const unsubUi = uiStore.subscribe(
      (st) => getVisibleMonitorView(st),
      (view) => {
        if (view === 'team') {
          handleTeamViewVisible();
        }
      }
    );

    const unsubTelemetry = telemetryStore.subscribe(
      (st) => st.telemetry?.cloudTeam,
      (ct, prev) => {
        renderSyncStatusPill();
        if (Boolean(ct?.bound) !== Boolean(prev?.bound)) {
          if (ct?.bound && getVisibleMonitorView(uiStore.getState()) === 'team') {
            void loadTeamStats({ force: true });
          } else {
            latestStats = null;
            renderBody();
          }
        }
      }
    );

    const unsubI18n = i18nStore.subscribe(
      (st) => st.locale,
      () => refreshLabels()
    );

    renderBody();
    if (getVisibleMonitorView(uiStore.getState()) === 'team') {
      handleTeamViewVisible();
    }

    onCleanup(() => {
      unsubUi();
      unsubTelemetry();
      unsubI18n();
      rangeControl.destroy();
      viewScrollbar.destroy();
    });

    return {
      el: rootEl,
      refs: {
        viewScrollbar,
        loadTeamStats,
      },
    };
  },
});
