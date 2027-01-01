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
    { value: 'cycle', label: t('team.range.cycle') },
    { value: 'today', label: t('team.range.today') },
    { value: '7d', label: t('team.range.7d') },
    { value: 'month', label: t('team.range.month') },
    { value: 'all', label: t('team.range.all') },
  ];
}

function fmtPctCompact(v) {
  const n = Number(v || 0);
  if (!Number.isFinite(n) || n <= 0) return '0';
  return String(Number(n.toFixed(1)));
}

function fmtResetCountdownCompact(resetMs) {
  if (!resetMs || resetMs <= Date.now()) return '';
  const totalMin = Math.max(1, Math.floor((resetMs - Date.now()) / 60_000));
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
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
    let selectedRange = 'cycle';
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

    const cycleStripEl = h('div', { className: 'team-cycle-strip', hidden: true });
    const summaryCard = h('section', { className: 'panel' }, [
      h('div', { className: 'panel-header' }, [
        h('div', { className: 'panel-title' }, [createSvgIcon('users', { size: 14 }), teamTitleEl]),
        h('div', { className: 'team-head-meta' }, [statusPillEl, syncNowBtn]),
      ]),
      h('div', { className: 'team-range-bar' }, [rangeControl.el]),
      cycleStripEl,
    ]);

    const redlineAlertEl = h('section', { className: 'team-redline-alert', hidden: true });

    const kpiCostVal = h('div', { className: 'team-kpi-value text-mono', text: '$0.00' });
    const kpiCostSub = h('div', { className: 'team-kpi-sub text-mono', text: '' });
    const kpiCostLabel = h('div', { className: 'team-kpi-label', text: t('team.kpi.totalCost') });

    const kpiTokVal = h('div', { className: 'team-kpi-value text-mono', text: '0' });
    const kpiTokSub = h('div', { className: 'team-kpi-sub text-mono', text: '' });
    const kpiTokLabel = h('div', { className: 'team-kpi-label', text: t('team.kpi.totalTokens') });

    const kpiMyVal = h('div', { className: 'team-kpi-value is-accent text-mono', text: '0%' });
    const kpiMySub = h('div', { className: 'team-kpi-sub text-mono', text: '' });
    const kpiMyLabel = h('div', { className: 'team-kpi-label', text: t('team.kpi.myShare') });
    const kpiMyTileEl = h('div', { className: 'team-kpi-tile' }, [kpiMyLabel, kpiMyVal, kpiMySub]);

    const kpiGridEl = h('div', { className: 'team-kpi-grid' }, [
      h('div', { className: 'team-kpi-tile' }, [kpiCostLabel, kpiCostVal, kpiCostSub]),
      h('div', { className: 'team-kpi-tile' }, [kpiTokLabel, kpiTokVal, kpiTokSub]),
      kpiMyTileEl,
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
      redlineAlertEl,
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
        patchAttr(cycleStripEl, 'hidden', true);
        patchAttr(redlineAlertEl, 'hidden', true);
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
        patchAttr(cycleStripEl, 'hidden', true);
        patchAttr(redlineAlertEl, 'hidden', true);
        patchAttr(membersCard, 'hidden', true);
        patchAttr(multCard, 'hidden', true);
        patchAttr(stateNoticeEl, 'hidden', false);
        stateNoticeEl.innerHTML = '';
        stateNoticeEl.appendChild(h('div', { className: 'team-empty-box', text: latestError }));
        refreshScroll();
        return;
      }

      if (!latestStats) {
        patchAttr(cycleStripEl, 'hidden', true);
        patchAttr(redlineAlertEl, 'hidden', true);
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
      const isCycleMode = selectedRange === 'cycle' && latestStats.range?.key === 'cycle';
      const qc = isCycleMode ? latestStats.quotaCycle || null : null;
      const overList =
        isCycleMode && Array.isArray(qc?.overRedlineMembers) ? qc.overRedlineMembers : [];

      // Cycle metadata strip (7-day Gemini cycle & weekly quota readout)
      if (isCycleMode && qc) {
        cycleStripEl.innerHTML = '';
        const leftNodes = [
          h('span', { className: 'team-cycle-tag', text: t('team.cycle.geminiOnly') }),
          h('span', {
            className: 'team-cycle-used text-mono',
            text:
              qc.weeklyQuotaAvailable && qc.teamWeeklyUsedPct !== null
                ? t('team.cycle.teamWeeklyUsed', { pct: Number(qc.teamWeeklyUsedPct).toFixed(1) })
                : t('team.cycle.teamWeeklyPending'),
          }),
        ];
        const rightParts = [];
        if (qc.resetTimeMs > Date.now()) {
          rightParts.push(
            t('team.cycle.resetIn', { time: fmtResetCountdownCompact(qc.resetTimeMs) })
          );
        } else if (qc.cycleExpired) {
          rightParts.push(t('team.cycle.expired'));
        }
        if (qc.manualResetAtMs > 0) {
          rightParts.push(t('team.cycle.manualReset'));
        } else if (qc.midCycleResetAtMs > 0) {
          rightParts.push(t('team.cycle.midReset'));
        }
        cycleStripEl.appendChild(h('div', { className: 'team-cycle-left' }, leftNodes));
        if (rightParts.length > 0) {
          cycleStripEl.appendChild(
            h('span', { className: 'team-cycle-right text-mono', text: rightParts.join(' · ') })
          );
        }
        patchAttr(cycleStripEl, 'hidden', false);
      } else {
        patchAttr(cycleStripEl, 'hidden', true);
      }

      // Prominent redline alert banner when any member exceeds configured weekly quota share
      if (overList.length > 0) {
        redlineAlertEl.innerHTML = '';
        redlineAlertEl.appendChild(
          h('div', { className: 'team-redline-alert-head' }, [
            createSvgIcon('warning', { size: 14 }),
            h('span', { text: t('team.redline.alertTitle') }),
          ])
        );
        for (const o of overList) {
          redlineAlertEl.appendChild(
            h('div', {
              className: 'team-redline-alert-line text-mono',
              text: t('team.redline.alertLine', {
                name: o.nickname,
                used: Number(o.weeklyQuotaUsedPct).toFixed(1),
                limit: fmtPctCompact(o.quotaSharePct),
                over: Number(o.overRedlinePct).toFixed(1),
              }),
            })
          );
        }
        patchAttr(redlineAlertEl, 'hidden', false);
      } else {
        patchAttr(redlineAlertEl, 'hidden', true);
      }

      patchText(kpiCostVal, fmtUsdCompact(totals.weightedCostUsd));
      patchText(kpiCostSub, `1x ${fmtUsdCompact(totals.baseCostUsd)}`);
      patchText(kpiTokVal, formatCompactTokens(totals.totalTokens || 0));
      patchText(kpiTokSub, t('team.callsCount', { n: Number(totals.calls || 0) }));

      const useWeeklySelfKpi =
        isCycleMode && selfMember && selfMember.weeklyQuotaUsedPct !== null && selfMember.weeklyQuotaUsedPct !== undefined;
      if (useWeeklySelfKpi) {
        const selfOver = selfMember.redlineStatus === 'over';
        const selfNear = selfMember.redlineStatus === 'near';
        patchText(kpiMyLabel, t('team.kpi.myWeeklyQuota'));
        patchText(kpiMyVal, `${Number(selfMember.weeklyQuotaUsedPct).toFixed(1)}%`);
        if (selfOver) {
          patchText(
            kpiMySub,
            t('team.redline.overBadge', { over: Number(selfMember.overRedlinePct || 0).toFixed(1) })
          );
        } else if (Number(selfMember.quotaSharePct || 0) > 0) {
          patchText(
            kpiMySub,
            `${t('team.redline.limitMeta', { limit: fmtPctCompact(selfMember.quotaSharePct) })} · ${t('team.redline.teamShareMeta', { pct: Number(selfMember.sharePct || 0).toFixed(0) })}`
          );
        } else {
          patchText(
            kpiMySub,
            t('team.redline.teamShareMeta', { pct: Number(selfMember.sharePct || 0).toFixed(1) })
          );
        }
        patchClasses(kpiMyTileEl, { 'is-danger': selfOver, 'is-warn': selfNear });
        patchClasses(kpiMyVal, { 'is-accent': !selfOver && !selfNear, 'is-danger': selfOver, 'is-warn': selfNear });
      } else {
        patchText(kpiMyLabel, t('team.kpi.myShare'));
        patchText(kpiMyVal, selfMember ? `${Number(selfMember.sharePct || 0).toFixed(1)}%` : '—');
        patchText(kpiMySub, selfMember ? fmtUsdCompact(selfMember.weightedCostUsd) : '');
        patchClasses(kpiMyTileEl, { 'is-danger': false, 'is-warn': false });
        patchClasses(kpiMyVal, { 'is-accent': true, 'is-danger': false, 'is-warn': false });
      }

      const onlineCount = members.filter((m) => m.online).length;
      patchText(membersMetaEl, t('team.onlineMeta', { online: onlineCount, total: members.length }));

      // Stacked share bar
      shareTrackEl.innerHTML = '';
      members.forEach((m, idx) => {
        const pct = Number(m.sharePct || 0);
        if (pct <= 0) return;
        const isOverSeg = isCycleMode && m.redlineStatus === 'over';
        const color = isOverSeg ? 'var(--metric-danger)' : TEAM_MEMBER_COLORS[idx % TEAM_MEMBER_COLORS.length];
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
          const hasWeeklyPct =
            isCycleMode && m.weeklyQuotaUsedPct !== null && m.weeklyQuotaUsedPct !== undefined;
          const wkPct = hasWeeklyPct ? Number(m.weeklyQuotaUsedPct) : 0;
          const limitPct = Number(m.quotaSharePct || 0);
          const isOver = hasWeeklyPct && m.redlineStatus === 'over';
          const isNear = hasWeeklyPct && m.redlineStatus === 'near';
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

          const barFillPct = hasWeeklyPct ? Math.min(100, Math.max(0, wkPct)) : Math.min(100, pct);
          const barFillColor = isOver
            ? 'var(--metric-danger)'
            : isNear
              ? 'var(--metric-warn)'
              : color;
          const barChildren = [
            h('div', {
              className: 'team-member-bar-fill',
              style: `width:${barFillPct}%;background:${barFillColor};`,
            }),
          ];
          if (hasWeeklyPct && limitPct > 0) {
            barChildren.push(
              h('span', {
                className: 'team-member-bar-redline',
                style: `left:${Math.min(100, limitPct)}%;`,
                title: t('team.redline.limitMeta', { limit: fmtPctCompact(limitPct) }),
              })
            );
          }

          const rightPctText = hasWeeklyPct ? `${wkPct.toFixed(1)}%` : `${pct.toFixed(1)}%`;
          const rightPctClass = `team-member-pct${isOver ? ' is-danger' : isNear ? ' is-warn' : ''}`;
          const rightPctTitle =
            hasWeeklyPct && limitPct > 0
              ? t('team.redline.weeklyShareTitle', {
                  used: wkPct.toFixed(1),
                  limit: fmtPctCompact(limitPct),
                })
              : '';

          let metaRightText =
            m.estimatedSplitUsd > 0
              ? `${t('team.estSplit')}: ${fmtUsdCompact(m.estimatedSplitUsd)}`
              : `1x ${fmtUsdCompact(m.baseCostUsd)}`;
          if (hasWeeklyPct) {
            metaRightText =
              limitPct > 0
                ? `${t('team.redline.limitMeta', { limit: fmtPctCompact(limitPct) })} · ${t('team.redline.teamShareMeta', { pct: pct.toFixed(1) })}`
                : t('team.redline.teamShareMeta', { pct: pct.toFixed(1) });
          }

          const children = [
            h('div', { className: 'team-member-top' }, [
              h('div', { className: 'team-member-left' }, [
                h('span', {
                  className: 'team-member-swatch',
                  style: `background:${isOver ? 'var(--metric-danger)' : color};`,
                }),
                h('span', { className: 'team-member-name', text: m.nickname }),
                m.isSelf ? h('span', { className: 'team-self-tag', text: t('team.selfTag') }) : null,
                isOver
                  ? h('span', {
                      className: 'team-redline-badge is-over text-mono',
                      text: t('team.redline.overBadge', {
                        over: Number(m.overRedlinePct || 0).toFixed(1),
                      }),
                    })
                  : isNear
                    ? h('span', {
                        className: 'team-redline-badge is-near',
                        text: t('team.redline.nearBadge'),
                      })
                    : null,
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
                h('span', {
                  className: rightPctClass,
                  text: rightPctText,
                  ...(rightPctTitle ? { title: rightPctTitle } : {}),
                }),
              ]),
            ]),
            h('div', { className: `team-member-bar${hasWeeklyPct && limitPct > 0 ? ' has-redline' : ''}` }, barChildren),
            h('div', { className: 'team-member-meta text-mono' }, [
              h('span', {
                className: 'team-member-meta-left',
                text: metaLeftParts.join(' · '),
              }),
              h('span', {
                text: metaRightText,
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
                className: `team-member-card${m.isSelf ? ' is-self' : ''}${isOnline ? ' is-online' : ' is-offline'}${isOver ? ' is-over-redline' : isNear ? ' is-near-redline' : ''}`,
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
