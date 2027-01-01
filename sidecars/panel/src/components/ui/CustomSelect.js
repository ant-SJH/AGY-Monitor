/**
 * @fileoverview Bespoke CustomSelect dropdown component replacing native <select> / <option>.
 * Supports both single-select and multi-select (`multiple: true`) modes, with incremental
 * option patching while open without losing focus or closing the menu.
 */

import { defineComponent } from '../../core/component.js';
import {
  bindAnchoredPopupPositioning,
  h,
  isEventInside,
  patchAttr,
  patchClasses,
  patchKeyedList,
  patchText,
  positionAnchoredPopup,
} from '../../core/domPatch.js';
import { isEnglishLocale, t } from '../../i18n/index.js';
import { createSvgIcon, patchSvgIcon } from '../../icons/SvgIcon.js';
import { createSearchInput } from './SearchInput.js';

function normalizeMultiSelection(rawValue, options = [], allValue = '') {
  const arr = Array.isArray(rawValue)
    ? rawValue
    : rawValue !== undefined && rawValue !== null && rawValue !== ''
      ? [rawValue]
      : [];
  const clean = [];
  const seen = new Set();
  for (const item of arr) {
    const str = String(item ?? '');
    if (!str || seen.has(str)) continue;
    seen.add(str);
    clean.push(str);
  }
  if (allValue && (clean.length === 0 || clean.includes(allValue))) {
    return [allValue];
  }
  if (options.length > 0) {
    const validSet = new Set(options.map((o) => String(o.value)));
    const filtered = clean.filter((v) => validSet.has(v));
    if (filtered.length > 0) return filtered;
    return allValue ? [allValue] : [];
  }
  return clean;
}

function sameStringArray(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function filterSelectOptionsByQuery(options = [], rawQuery = '') {
  const q = String(rawQuery || '').trim().toLowerCase();
  if (!q) return options;
  const terms = q.split(/\s+/).filter(Boolean);
  if (terms.length === 0) return options;
  const out = [];
  for (let i = 0; i < options.length; i++) {
    const opt = options[i];
    if (!opt) continue;
    const haystack =
      `${opt.label || ''} ${opt.subLabel || ''} ${opt.meta || ''} ${opt.searchText || ''} ${opt.title || ''} ${opt.value || ''}`.toLowerCase();
    let matched = true;
    for (let k = 0; k < terms.length; k++) {
      if (!haystack.includes(terms[k])) {
        matched = false;
        break;
      }
    }
    if (matched) out.push(opt);
  }
  return out;
}

const handledKeydownEvents = new WeakSet();
const activeOpenSelectInstances = new Set();

function resolveSelectRootNode(node) {
  let root = typeof node?.getRootNode === 'function' ? node.getRootNode() : null;
  if (!root || root === node) {
    let cur = node;
    while (cur?.parentNode) cur = cur.parentNode;
    root = cur;
  }
  return root || null;
}

export const CustomSelect = defineComponent({
  name: 'CustomSelect',
  setup({ getProps, setProps, emit, onCleanup }) {
    let isOpen = false;
    let focusedIndex = -1;
    let focusedValue = null;
    let lastOpenMenuLayoutSig = '';
    let searchQuery = '';

    const initialIcon = getProps().icon;
    const leadIcon = createSvgIcon(initialIcon || 'bolt', { size: 13 });
    patchAttr(leadIcon, 'hidden', !initialIcon);
    const triggerLabel = h('span', { className: 'select-label' });
    const getChevronIconName = (open) =>
      getProps().chevronStyle === 'dual'
        ? 'chevrons-up-down'
        : open
          ? 'chevron-up'
          : 'chevron-down';
    const chevronIcon = createSvgIcon(getChevronIconName(false), { size: 13 });

    const triggerBtn = h(
      'button',
      {
        type: 'button',
        className: 'select-trigger',
        role: 'combobox',
        'aria-expanded': 'false',
        'aria-haspopup': 'listbox',
        onClick: (e) => {
          e.stopPropagation();
          toggleOpen(!isOpen);
        },
        onKeydown: handleKeydown,
      },
      [leadIcon, triggerLabel, chevronIcon]
    );

    const searchBox = createSearchInput({
      wrapClassName: 'select-search-wrap',
      iconClassName: 'select-search-icon',
      inputClassName: 'select-search-input',
      clearClassName: 'select-search-clear',
      placeholder: getProps().searchPlaceholder || t('select.searchPlaceholder'),
      clearAriaLabel: t('select.clearSearch'),
      hidden: true,
      stopClickPropagation: true,
      closeIconSize: 10,
      onInput: (val) => {
        searchQuery = val;
        focusedIndex = 0;
        focusedValue = null;
        renderMenuOptions();
      },
      onClear: () => {
        clearSearchQuery(true);
      },
      onKeydown: handleKeydown,
    });
    const searchWrap = searchBox.el;
    const searchInput = searchBox.inputEl;
    const searchClearBtn = searchBox.clearBtnEl;

    const optionsListEl = h('div', { className: 'select-options-list' });
    const emptyHintEl = h('div', {
      className: 'select-empty text-muted',
      hidden: true,
      text: t('select.noMatches'),
    });

    const menuEl = h(
      'div',
      {
        className: 'select-menu',
        role: 'listbox',
        hidden: true,
        onKeydown: handleKeydown,
      },
      [searchWrap, optionsListEl, emptyHintEl]
    );

    const initialClass = [
      'custom-select',
      getProps().multiple ? 'is-multi' : '',
      getProps().className,
    ]
      .filter(Boolean)
      .join(' ');
    const rootEl = h('div', { className: initialClass }, [triggerBtn, menuEl]);

    let activePortalLayer = null;
    let portalSlotEl = null;
    const portalEntry = {
      close: () => {
        if (isOpen) toggleOpen(false);
      },
      reposition: () => {
        if (isOpen) positionMenu({ closeIfOutOfBounds: true });
      },
    };

    function isHiddenInSubtree(node) {
      let cur = node;
      while (cur) {
        if (cur.nodeType === 1 && cur.hasAttribute?.('hidden')) {
          return true;
        }
        cur = cur.parentNode || null;
      }
      return false;
    }

    const selectInstanceEntry = {
      rootEl,
      close: () => {
        if (isOpen) toggleOpen(false);
      },
    };

    function findPortalLayer() {
      const root = resolveSelectRootNode(rootEl);
      if (!root || typeof root.querySelector !== 'function') return null;
      const layer = root.querySelector('.wm-select-portal-layer');
      return layer && layer !== rootEl ? layer : null;
    }

    function syncPortalSlotClasses() {
      if (!portalSlotEl) return;
      const { multiple, className } = getProps();
      portalSlotEl.className = [
        'wm-select-portal-slot',
        multiple ? 'is-multi' : '',
        className || '',
        isOpen ? 'is-open' : '',
      ]
        .filter(Boolean)
        .join(' ');
    }

    function mountMenuToPortal() {
      const layer = findPortalLayer();
      if (!layer) return false;
      if (!portalSlotEl) {
        portalSlotEl = h('div', { className: 'wm-select-portal-slot' });
      }
      syncPortalSlotClasses();
      if (menuEl.parentNode !== portalSlotEl) {
        portalSlotEl.appendChild(menuEl);
      }
      if (portalSlotEl.parentNode !== layer) {
        layer.appendChild(portalSlotEl);
      }
      patchClasses(menuEl, { 'is-portal': true });
      if (activePortalLayer && activePortalLayer !== layer) {
        activePortalLayer.__unregisterPortaledSelect?.(portalEntry);
      }
      activePortalLayer = layer;
      layer.__registerPortaledSelect?.(portalEntry);
      return true;
    }

    function unmountMenuFromPortal() {
      if (activePortalLayer) {
        activePortalLayer.__unregisterPortaledSelect?.(portalEntry);
        activePortalLayer = null;
      }
      if (portalSlotEl && portalSlotEl.parentNode) {
        portalSlotEl.parentNode.removeChild(portalSlotEl);
      }
      patchClasses(menuEl, { 'is-portal': false, 'is-above': false });
      if (menuEl.style) {
        menuEl.style.left = '';
        menuEl.style.right = '';
        menuEl.style.top = '';
        menuEl.style.bottom = '';
        menuEl.style.width = '';
        menuEl.style.minWidth = '';
        menuEl.style.maxWidth = '';
        menuEl.style.maxHeight = '';
      }
      if (menuEl.parentNode !== rootEl) {
        rootEl.appendChild(menuEl);
      }
    }

    function isSearchActiveForOptions(options) {
      const { searchable = false, searchThreshold = 6 } = getProps();
      return Boolean(searchable) && options.length >= Math.max(1, Number(searchThreshold) || 6);
    }

    function getVisibleOptions() {
      const opts = getProps().options || [];
      if (!isSearchActiveForOptions(opts) || !searchQuery.trim()) return opts;
      return filterSelectOptionsByQuery(opts, searchQuery);
    }

    function clearSearchQuery(refocus = false) {
      if (!searchQuery && !searchInput.value) return;
      searchQuery = '';
      searchInput.value = '';
      focusedIndex = 0;
      focusedValue = null;
      renderMenuOptions();
      if (refocus && typeof searchInput.focus === 'function') {
        searchInput.focus();
      }
    }

    function getSelectedSet() {
      const { multiple, modelValue, options = [], allValue = '' } = getProps();
      if (!multiple) {
        return new Set(modelValue !== undefined && modelValue !== null ? [modelValue] : []);
      }
      return new Set(normalizeMultiSelection(modelValue, options, allValue));
    }

    function positionMenu({ closeIfOutOfBounds = false } = {}) {
      if (!isOpen) return;
      if (closeIfOutOfBounds && isHiddenInSubtree(rootEl)) {
        toggleOpen(false);
        return;
      }
      positionAnchoredPopup(rootEl, triggerBtn, menuEl, {
        margin: activePortalLayer ? 8 : 6,
        gap: 4,
        maxHeight: isSearchActiveForOptions(getProps().options || []) ? 268 : 220,
        minFlipSpace: 140,
        portalSlotEl: activePortalLayer ? portalSlotEl : null,
        onOutOfBounds: closeIfOutOfBounds ? () => toggleOpen(false) : null,
      });
    }

    let disposeReposition = null;
    function setRepositionListeners(active) {
      if (active) {
        if (disposeReposition) return;
        disposeReposition = bindAnchoredPopupPositioning(rootEl, () => {
          if (isOpen) positionMenu({ closeIfOutOfBounds: true });
        }, {
          ignoreScrollTargets: [menuEl, optionsListEl],
        });
      } else if (disposeReposition) {
        disposeReposition();
        disposeReposition = null;
      }
    }

    function buildMenuLayoutSig(options = [], labelText = '') {
      const searchShown = isSearchActiveForOptions(options) ? 1 : 0;
      let sig = `${labelText}|${searchShown}|${searchQuery}|${options.length}`;
      for (let i = 0; i < options.length; i++) {
        const o = options[i];
        sig += `|${o?.value ?? ''}:${o?.label ?? ''}:${o?.subLabel ?? ''}:${o?.meta ?? ''}`;
      }
      return sig;
    }

    function toggleOpen(nextOpen, { focusSearch = false } = {}) {
      isOpen = Boolean(nextOpen);
      if (isOpen) {
        const myRoot = resolveSelectRootNode(rootEl);
        for (const other of [...activeOpenSelectInstances]) {
          if (other === selectInstanceEntry) continue;
          if (!myRoot || resolveSelectRootNode(other.rootEl) === myRoot) {
            other.close();
          }
        }
        activeOpenSelectInstances.add(selectInstanceEntry);
        searchQuery = '';
        searchInput.value = '';
        const opts = getProps().options || [];
        const selSet = getSelectedSet();
        focusedIndex = Math.max(
          0,
          opts.findIndex((o) => selSet.has(o.value))
        );
        focusedValue = opts[focusedIndex]?.value ?? null;
        renderMenuOptions();
        mountMenuToPortal();
        lastOpenMenuLayoutSig = buildMenuLayoutSig(opts, triggerLabel.textContent || '');
      } else {
        activeOpenSelectInstances.delete(selectInstanceEntry);
        searchQuery = '';
        searchInput.value = '';
        focusedValue = null;
        lastOpenMenuLayoutSig = '';
        unmountMenuFromPortal();
      }
      patchClasses(rootEl, { 'is-open': isOpen });
      patchAttr(triggerBtn, 'aria-expanded', isOpen ? 'true' : 'false');
      patchAttr(menuEl, 'hidden', !isOpen);
      patchSvgIcon(chevronIcon, getChevronIconName(isOpen));
      setRepositionListeners(isOpen);
      if (isOpen) {
        positionMenu();
        if (focusSearch && isSearchActiveForOptions(getProps().options || [])) {
          queueMicrotask(() => {
            if (isOpen && typeof searchInput.focus === 'function') {
              searchInput.focus();
            }
          });
        }
      }
    }

    function chooseOption(option) {
      if (!option) return;
      if (option.disabled && !getSelectedSet().has(option.value)) return;
      const { multiple, options = [], allValue = '', collapseAll = false } = getProps();
      if (!multiple) {
        const prevVal = getProps().modelValue;
        const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
        const focusInsideMenu = Boolean(
          activeEl && typeof menuEl.contains === 'function' && menuEl.contains(activeEl)
        );
        const wasPortaled = Boolean(portalSlotEl);
        toggleOpen(false);
        if ((focusInsideMenu || wasPortaled) && typeof triggerBtn.focus === 'function') {
          triggerBtn.focus();
        }
        if (option.value !== prevVal) {
          setProps({ modelValue: option.value });
          emit('update:modelValue', option.value);
        }
        return;
      }

      const prevList = normalizeMultiSelection(getProps().modelValue, options, allValue);
      const val = String(option.value);
      let nextList;
      if (allValue && val === allValue) {
        nextList = [allValue];
      } else {
        const base = prevList.filter((v) => v !== allValue);
        if (base.includes(val)) {
          const rest = base.filter((v) => v !== val);
          nextList = rest.length > 0 ? rest : allValue ? [allValue] : [val];
        } else {
          const addedSet = new Set([...base, val]);
          const ordered = options
            .filter((o) => String(o.value) !== allValue && addedSet.has(String(o.value)))
            .map((o) => String(o.value));
          nextList = ordered.length > 0 ? ordered : [...base, val];
          if (collapseAll && allValue) {
            const nonAllTotal = options.filter((o) => String(o.value) !== allValue).length;
            if (nonAllTotal > 0 && nextList.length >= nonAllTotal) {
              nextList = [allValue];
            }
          }
        }
      }

      if (!sameStringArray(prevList, nextList)) {
        setProps({ modelValue: nextList });
        emit('update:modelValue', nextList);
      } else {
        renderMenuOptions();
      }
    }

    function getFocusableMenuItems() {
      const items = [];
      if (!searchWrap.hasAttribute('hidden')) {
        items.push(searchInput);
        if (!searchClearBtn.hasAttribute('hidden')) {
          items.push(searchClearBtn);
        }
      }
      const optionNodes = optionsListEl.children || [];
      for (let i = 0; i < optionNodes.length; i++) {
        const node = optionNodes[i];
        if (!node || node.hasAttribute?.('hidden') || node.hasAttribute?.('disabled')) continue;
        items.push(node);
      }
      return items;
    }

    function syncFocusedIndex(visibleOpts) {
      if (isOpen && focusedValue != null) {
        const matchedIdx = visibleOpts.findIndex((o) => o.value === focusedValue);
        if (matchedIdx >= 0) {
          focusedIndex = matchedIdx;
        } else {
          focusedIndex =
            visibleOpts.length > 0
              ? Math.min(Math.max(focusedIndex, 0), visibleOpts.length - 1)
              : -1;
          focusedValue = focusedIndex >= 0 ? visibleOpts[focusedIndex]?.value ?? null : null;
        }
      } else if (focusedIndex >= visibleOpts.length) {
        focusedIndex = visibleOpts.length > 0 ? 0 : -1;
        focusedValue = focusedIndex >= 0 ? visibleOpts[focusedIndex]?.value ?? null : null;
      } else if (isOpen && focusedIndex >= 0 && focusedValue == null) {
        focusedValue = visibleOpts[focusedIndex]?.value ?? null;
      }
      return focusedIndex;
    }

    function handleKeydown(e) {
      if (e && typeof e === 'object') {
        if (handledKeydownEvents.has(e)) return;
        handledKeydownEvents.add(e);
      }
      const fromTrigger = e?.target === triggerBtn || !e?.target;
      const fromSearchInput = e?.target === searchInput;
      const optionNodes = optionsListEl.children || [];
      const focusedOptionIdx =
        e?.target && typeof Array.prototype.indexOf === 'function'
          ? Array.prototype.indexOf.call(optionNodes, e.target)
          : -1;
      const visibleOpts = getVisibleOptions();
      syncFocusedIndex(visibleOpts);

      if (e.key === 'Tab' && isOpen && activePortalLayer) {
        const focusables = getFocusableMenuItems();
        if (fromTrigger && !e.shiftKey && focusables.length > 0) {
          e.preventDefault();
          focusables[0].focus?.();
          return;
        }
        if (focusables.length > 0 && e?.target === focusables[0] && e.shiftKey) {
          e.preventDefault();
          triggerBtn.focus?.();
          return;
        }
        if (focusables.length > 0 && e?.target === focusables[focusables.length - 1] && !e.shiftKey) {
          toggleOpen(false);
          triggerBtn.focus?.();
          return;
        }
      }

      if (e.key === 'ArrowDown') {
        if (!visibleOpts.length && isOpen) return;
        e.preventDefault();
        if (!isOpen) {
          toggleOpen(true);
        } else if (visibleOpts.length > 0) {
          const baseIdx = focusedOptionIdx >= 0 ? focusedOptionIdx : focusedIndex;
          focusedIndex = (baseIdx + 1) % visibleOpts.length;
          focusedValue = visibleOpts[focusedIndex]?.value ?? null;
          renderMenuOptions();
          const nextEl = optionsListEl.children[focusedIndex];
          nextEl?.scrollIntoView?.({ block: 'nearest' });
          if (focusedOptionIdx >= 0) nextEl?.focus?.();
        }
      } else if (e.key === 'ArrowUp') {
        if (!visibleOpts.length && isOpen) return;
        e.preventDefault();
        if (!isOpen) {
          toggleOpen(true);
        } else if (visibleOpts.length > 0) {
          const baseIdx = focusedOptionIdx >= 0 ? focusedOptionIdx : focusedIndex;
          focusedIndex = (baseIdx - 1 + visibleOpts.length) % visibleOpts.length;
          focusedValue = visibleOpts[focusedIndex]?.value ?? null;
          renderMenuOptions();
          const nextEl = optionsListEl.children[focusedIndex];
          nextEl?.scrollIntoView?.({ block: 'nearest' });
          if (focusedOptionIdx >= 0) nextEl?.focus?.();
        }
      } else if (
        (fromTrigger || fromSearchInput) &&
        (e.key === 'Enter' || (!fromSearchInput && e.key === ' ' && isOpen && getProps().multiple)) &&
        isOpen
      ) {
        if (!visibleOpts.length) return;
        e.preventDefault();
        const target = visibleOpts[focusedIndex] || visibleOpts[0];
        if (target) chooseOption(target);
      } else if (e.key === 'Escape' && isOpen) {
        e.preventDefault();
        if (fromSearchInput && searchQuery) {
          clearSearchQuery(true);
        } else {
          const fromInsideMenu = Boolean(
            e?.target && typeof menuEl.contains === 'function' && menuEl.contains(e.target)
          );
          toggleOpen(false);
          if ((fromSearchInput || fromInsideMenu) && typeof triggerBtn.focus === 'function') {
            triggerBtn.focus();
          }
        }
      }
    }

    function renderMenuOptions() {
      const { options = [], multiple = false, searchPlaceholder } = getProps();
      const showSearch = isSearchActiveForOptions(options);
      const visibleOpts = getVisibleOptions();
      syncFocusedIndex(visibleOpts);
      patchAttr(searchWrap, 'hidden', !showSearch);
      patchClasses(menuEl, { 'has-search': showSearch });
      if (showSearch) {
        patchAttr(searchInput, 'placeholder', searchPlaceholder || t('select.searchPlaceholder'));
        patchAttr(searchClearBtn, 'hidden', !searchQuery);
        patchAttr(searchClearBtn, 'aria-label', t('select.clearSearch'));
      }
      patchText(emptyHintEl, t('select.noMatches'));
      patchAttr(emptyHintEl, 'hidden', !showSearch || visibleOpts.length > 0);
      const selSet = getSelectedSet();
      patchAttr(menuEl, 'aria-multiselectable', multiple ? 'true' : null);
      patchKeyedList(optionsListEl, visibleOpts, {
        keyFn: (opt) => opt.value,
        sigFn: (opt, idx) =>
          `${multiple}::${opt.value}::${opt.label}::${opt.subLabel || ''}::${opt.meta || ''}::${Boolean(opt.dimMeta)}::${Boolean(opt.dividerAfter)}::${opt.title || ''}::${Boolean(opt.disabled)}::${selSet.has(opt.value)}::${idx === focusedIndex}`,
        createRow: (opt) => {
          const checkboxIcon = createSvgIcon('check', { size: 10 });
          const checkboxBox = h('span', { className: 'select-checkbox', hidden: true }, [
            checkboxIcon,
          ]);
          const textSpan = h('span', { className: 'select-option-text' });
          const subSpan = h('span', { className: 'text-muted select-option-sub', hidden: true });
          const bodyWrap = h('span', { className: 'select-option-body' }, [textSpan, subSpan]);
          const metaSpan = h('span', { className: 'text-muted select-option-meta' });
          const checkIcon = createSvgIcon('check', { size: 12, className: 'select-option-check' });
          const btn = h(
            'button',
            {
              type: 'button',
              role: 'option',
              className: 'select-option',
              onClick: (e) => {
                e.stopPropagation();
                const latestOpt =
                  (getProps().options || []).find((o) => o.value === opt.value) || opt;
                chooseOption(latestOpt);
              },
            },
            [checkboxBox, bodyWrap, metaSpan, checkIcon]
          );
          return {
            el: btn,
            refs: { checkboxBox, checkboxIcon, textSpan, subSpan, metaSpan, checkIcon },
          };
        },
        updateRow: (refs, opt, idx, el) => {
          const isMulti = Boolean(getProps().multiple);
          const selected = selSet.has(opt.value);
          const focused = idx === focusedIndex;
          const isDisabled = Boolean(opt.disabled && !selected);
          patchAttr(refs.checkboxBox, 'hidden', !isMulti);
          patchClasses(refs.checkboxBox, { 'is-checked': selected });
          patchAttr(refs.checkboxIcon, 'hidden', !selected);
          patchText(refs.textSpan, opt.label);
          patchText(refs.subSpan, opt.subLabel || '');
          patchAttr(refs.subSpan, 'hidden', !opt.subLabel);
          patchText(refs.metaSpan, opt.meta || '');
          patchAttr(refs.metaSpan, 'hidden', !opt.meta);
          patchClasses(refs.metaSpan, { 'is-dim': Boolean(opt.dimMeta) });
          patchAttr(refs.checkIcon, 'hidden', isMulti || !selected);
          patchClasses(el, {
            'is-selected': selected,
            'is-focused': focused,
            'is-disabled': isDisabled,
            'has-sub': Boolean(opt.subLabel),
            'has-divider-after': Boolean(opt.dividerAfter),
          });
          patchAttr(el, 'title', opt.title || null);
          patchAttr(el, 'disabled', isDisabled);
          patchAttr(el, 'aria-disabled', isDisabled ? 'true' : null);
          patchAttr(el, 'aria-selected', selected ? 'true' : 'false');
          patchAttr(el, 'data-value', opt.value);
        },
      });
    }

    function syncTriggerAndMenu() {
      const {
        options = [],
        modelValue,
        placeholder = t('fmt.selectPlaceholder'),
        icon,
        multiple = false,
        allValue = '',
        multiUnit = isEnglishLocale() ? 'items' : '项',
      } = getProps();
      patchClasses(rootEl, { 'is-multi': Boolean(multiple) });
      syncPortalSlotClasses();
      patchSvgIcon(chevronIcon, getChevronIconName(isOpen));
      patchAttr(leadIcon, 'hidden', !icon);
      if (icon) {
        patchSvgIcon(leadIcon, icon);
      }

      let labelText = placeholder;
      let titleText = placeholder;

      if (multiple) {
        const vals = normalizeMultiSelection(modelValue, options, allValue);
        if ((allValue && vals.includes(allValue)) || vals.length === 0) {
          const allOpt = options.find((o) => String(o.value) === allValue);
          labelText = allOpt ? allOpt.label : placeholder;
          titleText = labelText;
        } else if (vals.length === 1) {
          const singleOpt = options.find((o) => String(o.value) === vals[0]);
          labelText = singleOpt ? singleOpt.label : vals[0];
          titleText = labelText;
        } else {
          const names = vals.map((v) => options.find((o) => String(o.value) === v)?.label || v);
          labelText = t('fmt.selectedCount', { count: vals.length, unit: multiUnit });
          titleText = t('fmt.selectedListTitle', {
            count: vals.length,
            names: names.join(isEnglishLocale() ? ', ' : '、'),
          });
        }
      } else {
        const matchedOpt = options.find((o) => o.value === modelValue);
        const selectedOpt = matchedOpt || (!modelValue ? options[0] : undefined);
        const fallbackText = modelValue
          ? `${placeholder} (${String(modelValue).slice(0, 8)})`
          : placeholder;
        labelText = selectedOpt ? selectedOpt.shortLabel || selectedOpt.label : fallbackText;
        titleText = selectedOpt ? selectedOpt.title || selectedOpt.label : fallbackText;
      }

      patchText(triggerLabel, labelText);
      patchAttr(triggerBtn, 'title', titleText);
      if (isOpen) {
        renderMenuOptions();
        const nextLayoutSig = buildMenuLayoutSig(options, labelText);
        if (nextLayoutSig !== lastOpenMenuLayoutSig) {
          lastOpenMenuLayoutSig = nextLayoutSig;
          positionMenu();
        }
      }
    }

    const handleDocClick = (e) => {
      if (isOpen && !isEventInside(e, rootEl) && !isEventInside(e, menuEl)) {
        toggleOpen(false);
      }
    };

    if (typeof document !== 'undefined' && document.addEventListener) {
      document.addEventListener('click', handleDocClick, true);
      onCleanup(() => {
        activeOpenSelectInstances.delete(selectInstanceEntry);
        unmountMenuFromPortal();
        setRepositionListeners(false);
        document.removeEventListener('click', handleDocClick, true);
      });
    } else {
      onCleanup(() => {
        activeOpenSelectInstances.delete(selectInstanceEntry);
        unmountMenuFromPortal();
        setRepositionListeners(false);
      });
    }

    syncTriggerAndMenu();

    return {
      el: rootEl,
      refs: { triggerBtn, triggerLabel, menuEl, searchInput, optionsListEl },
      onPropsChange: syncTriggerAndMenu,
      methods: {
        close: () => toggleOpen(false),
        open: () => toggleOpen(true),
        openAndFocusSearch: () => toggleOpen(true, { focusSearch: true }),
      },
    };
  },
});
