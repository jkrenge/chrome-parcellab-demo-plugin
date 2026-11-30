import { normalizeDemoConfig } from '../shared/demo';
import {
  filterRulesForUrl,
  getSavedModifications,
  resolveRuleScopeUrl,
  saveModification
} from '../shared/storage';
import { isWebUrl, normalizeScopeUrl, normalizeUrl } from '../shared/url';
import type {
  ContentRequest,
  ContentResponse,
  DemoConfig,
  ModificationAction,
  SavedModification,
  TrackAndTraceConfig
} from '../shared/types';
import { injectChatbot, removeChatbot } from './chatbot';

type HideState = {
  action: 'hide';
  element: HTMLElement;
  displayValue: string;
  displayPriority: string;
};

type ReplaceState = {
  action: 'replace';
  element: HTMLElement;
  originalHtml: string;
};

type TextReplaceState = {
  action: 'text-replace';
  element: HTMLElement;
  originalText: string;
};

type InsertState = {
  action: 'insert-after';
  element: HTMLElement;
  insertedNode: HTMLElement;
} | {
  action: 'insert-embed';
  element: HTMLElement;
  insertedNode: HTMLElement;
};

type AppliedState = HideState | ReplaceState | TextReplaceState | InsertState;

type PickerState = {
  action: ModificationAction;
  html: string;
  demoConfig?: DemoConfig;
  hoveredElement: HTMLElement | null;
};

type Controller = {
  init(): Promise<void>;
};

declare global {
  interface Window {
    __PL_DEMO_CONTROLLER__?: Controller;
  }
}

const OVERLAY_ID = 'pl-demo-picker-overlay';
const TOAST_ID = 'pl-demo-picker-toast';
const TOOLTIP_ID = 'pl-demo-picker-tooltip';
const INTERNAL_PREFIX = 'pl-demo-picker-';
const TRACK_FRAME_RESIZE_MESSAGE_TYPE = 'PL_DEMO_TRACK_FRAME_RESIZE';
const TRACK_FRAME_MIN_HEIGHT = 320;
const TRACK_FRAME_MAX_HEIGHT = 5000;
const OSP_V7_HEIGHT_MESSAGE_TYPE = 'parcellab:osp:height';
const OSP_V7_FRAME_MAX_HEIGHT = 10000;
const appliedStates = new Map<string, AppliedState>();
let hasInstalledTrackFrameMessageListener = false;

function isExtensionContextValid(): boolean {
  try {
    return !!chrome.runtime?.id;
  } catch {
    return false;
  }
}

if (!window.__PL_DEMO_CONTROLLER__) {
  window.__PL_DEMO_CONTROLLER__ = createController();
  void window.__PL_DEMO_CONTROLLER__.init();
}

function createController(): Controller {
  let pickerState: PickerState | null = null;
  let observer: MutationObserver | null = null;
  let applyTimer = 0;
  let lastKnownScopeUrl = normalizeCurrentScopeUrl();
  let lastKnownUrl = normalizeCurrentUrl();
  let hasInstalledNavigationHooks = false;

  async function init(): Promise<void> {
    chrome.runtime.onMessage.addListener(
      (message: ContentRequest, _sender, sendResponse) => {
        void handleMessage(message)
          .then((response) => sendResponse(response))
          .catch((error: unknown) =>
            sendResponse({
              ok: false,
              error: error instanceof Error ? error.message : String(error)
            })
          );

        return true;
      }
    );

    installNavigationHooks();
    installTrackFrameMessageListener();
    installObserver();
    await applyRulesForCurrentUrl();
  }

  async function handleMessage(
    message: ContentRequest
  ): Promise<ContentResponse> {
    switch (message.type) {
      case 'PING':
        return { ok: true };
      case 'START_PICKER':
        startPicker(message.action, message.html, message.demoConfig);
        return { ok: true };
      case 'RESTORE_RULES':
        restoreRules(message.ruleIds);
        await applyRulesForCurrentUrl();
        return { ok: true };
      case 'INJECT_CHATBOT':
        injectChatbot(message.config);
        return { ok: true };
      case 'REMOVE_CHATBOT':
        removeChatbot();
        return { ok: true };
      default:
        return { ok: false, error: 'Unsupported request' };
    }
  }

  function installObserver(): void {
    if (observer) {
      return;
    }

    observer = new MutationObserver(() => {
      if (!isExtensionContextValid()) {
        observer?.disconnect();
        return;
      }

      if (applyTimer) {
        window.clearTimeout(applyTimer);
      }

      applyTimer = window.setTimeout(() => {
        if (isExtensionContextValid()) {
          void applyRulesForCurrentUrl();
        }
      }, 120);
    });

    const root = document.documentElement ?? document.body;

    if (!root) {
      return;
    }

    observer.observe(root, {
      childList: true,
      subtree: true
    });
  }

  function installTrackFrameMessageListener(): void {
    if (hasInstalledTrackFrameMessageListener) {
      return;
    }

    hasInstalledTrackFrameMessageListener = true;

    window.addEventListener('message', (event) => {
      const data = event.data as
        | {
            type?: string;
            frameId?: string;
            height?: number;
          }
        | null;

      if (data?.type === 'PL_DEMO_OSP_FRAME_READY') {
        if (event.origin !== 'https://product-api.parcellab.com') return;
        for (const embed of document.querySelectorAll('[data-pl-demo-track-root="true"] pl-track-and-trace')) {
          const frame = embed.shadowRoot?.querySelector('iframe');
          if (frame?.contentWindow && frame.contentWindow === event.source) {
            frame.contentWindow.postMessage({ type: 'PL_DEMO_OSP_HIDE_HEADER' }, event.origin);
            break;
          }
        }
        return;
      }

      if (data?.type === OSP_V7_HEIGHT_MESSAGE_TYPE) {
        if (
          event.origin !== 'https://product-api.parcellab.com' ||
          typeof data.height !== 'number' ||
          !Number.isFinite(data.height)
        ) {
          return;
        }

        const embeds = document.querySelectorAll(
          '[data-pl-demo-track-root="true"] pl-track-and-trace'
        );
        for (const embed of embeds) {
          const frame = embed.shadowRoot?.querySelector('iframe');
          if (frame && frame.contentWindow === event.source) {
            const height = Math.min(
              OSP_V7_FRAME_MAX_HEIGHT,
              Math.max(TRACK_FRAME_MIN_HEIGHT, Math.ceil(data.height))
            );
            // Override the loader's 800px minimum only after a valid message.
            frame.style.minHeight = `${TRACK_FRAME_MIN_HEIGHT}px`;
            if (frame.style.height !== `${height}px`) {
              frame.style.height = `${height}px`;
            }
            break;
          }
        }
        return;
      }

      if (
        !data ||
        data.type !== TRACK_FRAME_RESIZE_MESSAGE_TYPE ||
        !data.frameId ||
        typeof data.height !== 'number'
      ) {
        return;
      }

      const iframe = document.querySelector<HTMLIFrameElement>(
        `iframe[data-pl-demo-track-frame-id="${escapeAttributeValue(
          data.frameId
        )}"]`
      );

      if (!iframe || event.source !== iframe.contentWindow) {
        return;
      }

      const height = Math.min(
        TRACK_FRAME_MAX_HEIGHT,
        Math.max(TRACK_FRAME_MIN_HEIGHT, Math.ceil(data.height))
      );
      iframe.style.height = `${height}px`;
    });
  }

  function installNavigationHooks(): void {
    if (hasInstalledNavigationHooks) {
      return;
    }

    hasInstalledNavigationHooks = true;

    const onLocationChange = () => {
      if (!isExtensionContextValid()) return;

      const currentScopeUrl = normalizeCurrentScopeUrl();
      const currentUrl = normalizeCurrentUrl();
      if (currentScopeUrl === lastKnownScopeUrl) {
        if (currentUrl !== lastKnownUrl) {
          lastKnownUrl = currentUrl;
          void applyRulesForCurrentUrl();
        }
        return;
      }

      lastKnownScopeUrl = currentScopeUrl;
      lastKnownUrl = currentUrl;
      restoreRules(Array.from(appliedStates.keys()));
      void applyRulesForCurrentUrl();
    };

    const originalPushState = history.pushState;
    history.pushState = function pushState(...args) {
      const result = originalPushState.apply(this, args);
      window.dispatchEvent(new Event('pl-demo-url-change'));
      return result;
    };

    const originalReplaceState = history.replaceState;
    history.replaceState = function replaceState(...args) {
      const result = originalReplaceState.apply(this, args);
      window.dispatchEvent(new Event('pl-demo-url-change'));
      return result;
    };

    window.addEventListener('popstate', onLocationChange);
    window.addEventListener('hashchange', onLocationChange);
    window.addEventListener('pl-demo-url-change', onLocationChange);
  }

  async function applyRulesForCurrentUrl(): Promise<void> {
    if (!isExtensionContextValid()) return;

    const normalizedScopeUrl = normalizeCurrentScopeUrl();
    if (!normalizedScopeUrl) {
      return;
    }

    const rules = filterRulesForUrl(
      await getSavedModifications(),
      normalizedScopeUrl
    );
    const activeRuleIds = new Set(rules.map((rule) => rule.id));

    for (const ruleId of Array.from(appliedStates.keys())) {
      if (!activeRuleIds.has(ruleId)) {
        restoreRule(ruleId);
      }
    }

    for (const rule of rules) {
      applyRule(rule);
    }
  }

  function applyRule(rule: SavedModification): void {
    const previousState = appliedStates.get(rule.id);
    if (previousState?.action === 'insert-embed' && !previousState.element.isConnected) {
      restoreRule(rule.id);
    }
    // Inserting a sibling can shift nth-of-type selectors. Keep the original anchor.
    const element = previousState?.action === 'insert-embed' && previousState.element.isConnected
      ? previousState.element
      : document.querySelector(rule.selector);

    if (!(element instanceof HTMLElement)) {
      return;
    }

    const currentState = appliedStates.get(rule.id);

    if (currentState && currentState.element !== element) {
      if (
        currentState.action === 'insert-after' &&
        currentState.insertedNode.isConnected
      ) {
        currentState.element = element;
      } else {
        restoreRule(rule.id);
      }
    }

    if (rule.action === 'hide') {
      const state = appliedStates.get(rule.id);
      if (!state) {
        appliedStates.set(rule.id, {
          action: 'hide',
          element,
          displayValue: element.style.getPropertyValue('display'),
          displayPriority: element.style.getPropertyPriority('display')
        });
      }

      element.style.setProperty('display', 'none', 'important');
      return;
    }

    const demoConfig = normalizeDemoConfig(rule.demoConfig);
    if (demoConfig?.kind === 'chatbot') {
      injectChatbot({ agentId: demoConfig.agentId, account: demoConfig.account, baseUrl: demoConfig.baseUrl });
      return;
    }

    if (demoConfig?.kind === 'selection-guide') {
      renderSelectionGuideRule(element, rule);
      return;
    }

    if (demoConfig?.kind === 'promise') {
      renderPromiseRule(element, rule);
      return;
    }

    if ((demoConfig?.kind === 'track-and-trace' || demoConfig?.kind === 'returns-portal') &&
        (demoConfig.embedPlacement === 'before' || demoConfig.embedPlacement === 'after')) {
      let state = appliedStates.get(rule.id);
      if (state && state.action !== 'insert-embed') {
        restoreRule(rule.id);
        state = undefined;
      }
      let container = state?.action === 'insert-embed' ? state.insertedNode : undefined;
      if (!container?.isConnected) {
        container = document.createElement('div');
        container.id = `parcellab-embed-${rule.id}`;
        element.insertAdjacentElement(demoConfig.embedPlacement === 'after' ? 'afterend' : 'beforebegin', container);
        appliedStates.set(rule.id, { action: 'insert-embed', element, insertedNode: container });
      } else if ((demoConfig.embedPlacement === 'after' ? container.previousElementSibling : container.nextElementSibling) !== element) {
        element.insertAdjacentElement(demoConfig.embedPlacement === 'after' ? 'afterend' : 'beforebegin', container);
      }
      if (demoConfig.kind === 'track-and-trace') {
        renderTrackAndTraceRule(container, rule);
      } else {
        renderReturnsPortalRule(container, rule);
      }
      return;
    }

    if (appliedStates.get(rule.id)?.action === 'insert-embed') {
      restoreRule(rule.id);
    }

    const state = appliedStates.get(rule.id);
    if (!state) {
      appliedStates.set(rule.id, {
        action: 'replace',
        element,
        originalHtml: element.innerHTML
      });
    }

    if (demoConfig?.kind === 'track-and-trace') {
      renderTrackAndTraceRule(element, rule);
      return;
    }

    if (demoConfig?.kind === 'returns-portal') {
      renderReturnsPortalRule(element, rule);
      return;
    }

    if (demoConfig?.kind === 'text-replace') {
      if (!appliedStates.has(rule.id)) {
        appliedStates.set(rule.id, {
          action: 'text-replace',
          element,
          originalText: element.textContent ?? ''
        });
      }
      element.textContent = demoConfig.text;
      return;
    }

    element.innerHTML = rule.html;
  }

  function restoreRules(ruleIds: string[]): void {
    ruleIds.forEach((ruleId) => restoreRule(ruleId));
  }

  function restoreRule(ruleId: string): void {
    const state = appliedStates.get(ruleId);
    if (!state) {
      return;
    }

    if (state.action === 'insert-embed' || state.action === 'insert-after') {
      state.insertedNode.remove();
      appliedStates.delete(ruleId);
      return;
    }

    if (!state.element.isConnected) {
      appliedStates.delete(ruleId);
      return;
    }

    if (state.action === 'hide') {
      if (state.displayValue) {
        state.element.style.setProperty(
          'display',
          state.displayValue,
          state.displayPriority
        );
      } else {
        state.element.style.removeProperty('display');
      }
    } else if (state.action === 'text-replace') {
      state.element.textContent = state.originalText;
    } else {
      state.element.innerHTML = state.originalHtml;
    }

    appliedStates.delete(ruleId);
  }

  function startPicker(
    action: ModificationAction,
    html: string,
    demoConfig?: DemoConfig
  ): void {
    stopPicker();

    pickerState = {
      action,
      html,
      demoConfig,
      hoveredElement: null
    };

    document.addEventListener('mousemove', handlePointerMove, true);
    document.addEventListener('click', handleClick, true);
    document.addEventListener('keydown', handleKeydown, true);
    window.addEventListener('scroll', syncOverlayToHoveredElement, true);
    window.addEventListener('resize', syncOverlayToHoveredElement, true);

    showToast(
      action === 'hide'
        ? 'Selection mode: click any element to hide it. Press Escape to cancel.'
        : isSiblingEmbed(demoConfig)
          ? `Selection mode: click an element to insert the widget ${demoConfig.embedPlacement} it. Press Escape to cancel.`
          : 'Selection mode: click any element to replace its contents. Press Escape to cancel.'
    );
  }

  function stopPicker(): void {
    pickerState = null;
    document.removeEventListener('mousemove', handlePointerMove, true);
    document.removeEventListener('click', handleClick, true);
    document.removeEventListener('keydown', handleKeydown, true);
    window.removeEventListener('scroll', syncOverlayToHoveredElement, true);
    window.removeEventListener('resize', syncOverlayToHoveredElement, true);
    removeOverlayUi();
  }

  function handlePointerMove(event: MouseEvent): void {
    if (!pickerState) {
      return;
    }

    const nextElement = getSelectableElement(event.target);
    if (pickerState.hoveredElement === nextElement) {
      syncOverlayToHoveredElement();
      return;
    }

    pickerState.hoveredElement = nextElement;
    syncOverlayToHoveredElement();
  }

  async function handleClick(event: MouseEvent): Promise<void> {
    if (!pickerState || !isExtensionContextValid()) {
      return;
    }

    const element = getSelectableElement(event.target);
    if (!element) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();

    const normalizedUrl = normalizeCurrentUrl();
    if (!normalizedUrl) {
      showToast('This page cannot be saved as a demo rule.');
      stopPicker();
      return;
    }

    const selector = createUniqueSelector(element);
    const summary = summarizeElement(element);
    const rule: SavedModification = {
      id: crypto.randomUUID(),
      url: normalizedUrl,
      scopeUrl: normalizeCurrentScopeUrl(),
      pageTitle: document.title.trim() || window.location.hostname,
      selector,
      action: pickerState.action,
      html: pickerState.action === 'replace' ? pickerState.html : '',
      demoConfig:
        pickerState.action === 'replace' ? pickerState.demoConfig : undefined,
      summary,
      createdAt: new Date().toISOString()
    };
    const savedDemoConfig = normalizeDemoConfig(rule.demoConfig);
    const requiresCspReload =
      rule.action === 'replace' &&
      (savedDemoConfig?.kind === 'returns-portal' ||
        (savedDemoConfig?.kind === 'track-and-trace' &&
          savedDemoConfig.ospVersion === 'ospv7'));

    await saveModification(rule);

    if (!requiresCspReload) {
      applyRule(rule);
    }

    stopPicker();
    showToast(
      requiresCspReload
        ? `Saved demo rule for ${summary}. Reloading to apply local CSP bypass.`
        : rule.action === 'hide'
          ? `Saved hide rule for ${summary}.`
          : isSiblingEmbed(savedDemoConfig)
            ? `Saved widget ${savedDemoConfig.embedPlacement} ${summary}.`
            : `Saved replacement rule for ${summary}.`
    );

    try {
      await chrome.runtime.sendMessage({ type: 'SYNC_RULES' });
    } catch {
      // The rule is already stored locally, so registration sync can fail silently.
    }

    if (requiresCspReload) {
      window.setTimeout(() => window.location.reload(), 400);
    }
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Escape') {
      return;
    }

    event.preventDefault();
    stopPicker();
    showToast('Selection cancelled.');
  }

  function syncOverlayToHoveredElement(): void {
    if (!pickerState?.hoveredElement) {
      removeOverlayUi();
      return;
    }

    const rect = pickerState.hoveredElement.getBoundingClientRect();
    const overlay = ensureOverlayNode();
    const tooltip = ensureTooltipNode();

    overlay.style.top = `${rect.top - 2}px`;
    overlay.style.left = `${rect.left - 2}px`;
    overlay.style.width = `${rect.width}px`;
    overlay.style.height = `${rect.height}px`;

    tooltip.textContent = `${pickerState.action === 'hide' ? 'Hide' : isSiblingEmbed(pickerState.demoConfig) ? `Insert ${pickerState.demoConfig.embedPlacement}` : 'Replace'} ${summarizeElement(
      pickerState.hoveredElement
    )}`;
    tooltip.style.top = `${Math.max(12, rect.top - 34)}px`;
    tooltip.style.left = `${Math.max(12, rect.left)}px`;
  }

  return { init };
}

function isSiblingEmbed(config?: DemoConfig): config is Extract<DemoConfig, { kind: 'track-and-trace' | 'returns-portal' }> & { embedPlacement: 'before' | 'after' } {
  return (config?.kind === 'track-and-trace' || config?.kind === 'returns-portal') &&
    (config.embedPlacement === 'before' || config.embedPlacement === 'after');
}

function normalizeCurrentUrl(): string {
  return isWebUrl(window.location.href) ? normalizeUrl(window.location.href) : '';
}

function normalizeCurrentScopeUrl(): string {
  return isWebUrl(window.location.href)
    ? normalizeScopeUrl(window.location.href)
    : '';
}

function getSelectableElement(target: EventTarget | null): HTMLElement | null {
  const element =
    target instanceof HTMLElement
      ? target
      : target instanceof Text
        ? target.parentElement
        : null;

  if (!element) {
    return null;
  }

  const elId = typeof element.id === 'string' ? element.id : '';
  if (elId.startsWith(INTERNAL_PREFIX)) {
    return null;
  }

  try {
    if (element.closest(`[id^="${INTERNAL_PREFIX}"]`)) {
      return null;
    }
  } catch {
    // closest() can throw on non-standard DOM trees (e.g. SVG)
  }

  return element;
}

function summarizeElement(element: HTMLElement): string {
  const parts = [element.tagName.toLowerCase()];
  const id = typeof element.id === 'string' ? element.id : '';
  if (id) {
    parts.push(`#${id}`);
  }

  const classNames = Array.from(element.classList).slice(0, 2);
  if (classNames.length > 0) {
    parts.push(`.${classNames.join('.')}`);
  }

  return parts.join('');
}

function ensureOverlayNode(): HTMLDivElement {
  let overlay = document.getElementById(OVERLAY_ID) as HTMLDivElement | null;
  if (overlay) {
    return overlay;
  }

  overlay = document.createElement('div');
  overlay.id = OVERLAY_ID;
  overlay.style.position = 'fixed';
  overlay.style.zIndex = '2147483647';
  overlay.style.pointerEvents = 'none';
  overlay.style.border = '2px solid #ff6a2b';
  overlay.style.boxShadow = '0 0 0 9999px rgba(17, 12, 8, 0.08)';
  overlay.style.borderRadius = '6px';
  overlay.style.background = 'rgba(255, 106, 43, 0.08)';
  document.documentElement.appendChild(overlay);
  return overlay;
}

function ensureTooltipNode(): HTMLDivElement {
  let tooltip = document.getElementById(TOOLTIP_ID) as HTMLDivElement | null;
  if (tooltip) {
    return tooltip;
  }

  tooltip = document.createElement('div');
  tooltip.id = TOOLTIP_ID;
  tooltip.style.position = 'fixed';
  tooltip.style.zIndex = '2147483647';
  tooltip.style.pointerEvents = 'none';
  tooltip.style.padding = '6px 10px';
  tooltip.style.background = '#1f1713';
  tooltip.style.color = '#fff8f0';
  tooltip.style.font = '600 12px/1.4 system-ui, sans-serif';
  tooltip.style.borderRadius = '999px';
  tooltip.style.boxShadow = '0 12px 28px rgba(0, 0, 0, 0.24)';
  document.documentElement.appendChild(tooltip);
  return tooltip;
}

function showToast(message: string): void {
  let toast = document.getElementById(TOAST_ID) as HTMLDivElement | null;
  if (!toast) {
    toast = document.createElement('div');
    toast.id = TOAST_ID;
    toast.style.position = 'fixed';
    toast.style.right = '20px';
    toast.style.bottom = '20px';
    toast.style.zIndex = '2147483647';
    toast.style.maxWidth = '420px';
    toast.style.padding = '12px 14px';
    toast.style.borderRadius = '14px';
    toast.style.background =
      'linear-gradient(135deg, rgba(255,106,43,0.96), rgba(255,140,79,0.96))';
    toast.style.color = '#1b130d';
    toast.style.font = '600 13px/1.5 system-ui, sans-serif';
    toast.style.boxShadow = '0 16px 40px rgba(52, 22, 4, 0.24)';
    document.documentElement.appendChild(toast);
  }

  toast.textContent = message;

  window.clearTimeout(Number(toast.dataset.timeoutId ?? '0'));
  const timeoutId = window.setTimeout(() => {
    if (toast?.isConnected) {
      toast.remove();
    }
  }, 2600);
  toast.dataset.timeoutId = String(timeoutId);
}

function removeOverlayUi(): void {
  document.getElementById(OVERLAY_ID)?.remove();
  document.getElementById(TOOLTIP_ID)?.remove();
}

function createUniqueSelector(element: HTMLElement): string {
  const elId = typeof element.id === 'string' ? element.id : '';
  if (elId) {
    const selector = `#${CSS.escape(elId)}`;
    if (isUniqueSelector(selector)) {
      return selector;
    }
  }

  const segments: string[] = [];
  let current: HTMLElement | null = element;

  while (current && current !== document.body) {
    const base = buildSelectorSegment(current);
    segments.unshift(base);
    const selector = segments.join(' > ');
    if (isUniqueSelector(selector)) {
      return selector;
    }
    current = current.parentElement;
  }

  return ['body', ...segments].join(' > ');
}

function buildSelectorSegment(element: HTMLElement): string {
  const stableAttribute = (
    [
      'data-testid',
      'data-test',
      'data-qa',
      'data-cy'
    ] as const
  )
    .map((attributeName) => ({
      attributeName,
      value: element.getAttribute(attributeName)
    }))
    .find((entry) => entry.value);

  if (stableAttribute?.value) {
    return `${element.tagName.toLowerCase()}[${stableAttribute.attributeName}="${escapeAttributeValue(
      stableAttribute.value
    )}"]`;
  }

  let segment = element.tagName.toLowerCase();

  const segId = typeof element.id === 'string' ? element.id : '';
  if (segId) {
    return `${segment}#${CSS.escape(segId)}`;
  }

  const stableClasses = Array.from(element.classList)
    .filter((className) => /^[A-Za-z][A-Za-z0-9_-]{0,40}$/.test(className))
    .slice(0, 2);

  if (stableClasses.length > 0) {
    segment += stableClasses.map((className) => `.${CSS.escape(className)}`).join('');
  }

  if (!element.parentElement) {
    return segment;
  }

  const siblings = Array.from(element.parentElement.children).filter(
    (sibling) => sibling.tagName === element.tagName
  );

  if (siblings.length > 1) {
    const position = siblings.indexOf(element) + 1;
    segment += `:nth-of-type(${position})`;
  }

  return segment;
}

function isUniqueSelector(selector: string): boolean {
  try {
    return document.querySelectorAll(selector).length === 1;
  } catch {
    return false;
  }
}

function escapeAttributeValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function renderSelectionGuideRule(
  element: HTMLElement,
  rule: SavedModification
): void {
  const demoConfig = normalizeDemoConfig(rule.demoConfig);
  if (demoConfig?.kind !== 'selection-guide') {
    return;
  }

  const containerId = `parcellab-selection-guide-${rule.id}`;
  const renderKey = `${demoConfig.accountId}:${demoConfig.productId}:${demoConfig.locale}:${demoConfig.appearance}:${demoConfig.density}:${demoConfig.surface}:${demoConfig.notFoundMode}:${String(demoConfig.showPill)}:${String(demoConfig.showScale)}:${String(demoConfig.showRecommendation)}:${String(demoConfig.showSummary)}:${demoConfig.marginTop}:${demoConfig.marginBottom}`;

  let container = document.getElementById(containerId);

  if (!container) {
    container = document.createElement('div');
    container.id = containerId;
    container.dataset.plDemoSgRoot = 'true';
    container.dataset.plDemoSgKey = renderKey;
    container.style.position = 'relative';
    container.style.marginTop = demoConfig.marginTop ? `${demoConfig.marginTop}px` : '8px';
    container.style.marginBottom = demoConfig.marginBottom ? `${demoConfig.marginBottom}px` : '0';

    const loadingCopy = document.createElement('div');
    loadingCopy.dataset.plDemoSgPlaceholder = 'true';
    loadingCopy.style.padding = '12px 16px';
    loadingCopy.style.border = '1px solid rgba(148, 163, 184, 0.35)';
    loadingCopy.style.borderRadius = '12px';
    loadingCopy.style.background = '#f8fafc';
    loadingCopy.style.color = '#334155';
    loadingCopy.style.font = '500 14px/1.5 system-ui, sans-serif';
    loadingCopy.textContent = 'Loading Selection Guide…';
    container.appendChild(loadingCopy);

    element.insertAdjacentElement('afterend', container);

    appliedStates.set(rule.id, {
      action: 'insert-after',
      element,
      insertedNode: container
    });
  }

  if (
    container.dataset.plDemoSgKey === renderKey &&
    (container.dataset.plDemoSgRequested === 'pending' ||
      container.dataset.plDemoSgRequested === 'running' ||
      container.dataset.plDemoSgRendered === 'true')
  ) {
    return;
  }

  container.dataset.plDemoSgKey = renderKey;
  container.dataset.plDemoSgRequested = 'pending';
  container.dataset.plDemoSgRendered = 'false';

  void chrome.runtime
    .sendMessage({
      type: 'RENDER_SELECTION_GUIDE',
      containerId,
      demoConfig
    })
    .then((response?: ContentResponse) => {
      const liveContainer = document.getElementById(containerId);
      if (!liveContainer) {
        return;
      }

      if (!response?.ok) {
        liveContainer.dataset.plDemoSgRequested = 'false';
        liveContainer.dataset.plDemoSgRendered = 'false';
        showPluginError(
          liveContainer,
          response?.error ?? 'Selection Guide failed to render.',
          'pl-demo-sg-error'
        );
      }
    })
    .catch((error: unknown) => {
      const liveContainer = document.getElementById(containerId);
      if (liveContainer) {
        liveContainer.dataset.plDemoSgRequested = 'false';
        liveContainer.dataset.plDemoSgRendered = 'false';
        showPluginError(
          liveContainer,
          error instanceof Error
            ? error.message
            : 'Selection Guide failed to render.',
          'pl-demo-sg-error'
        );
      }
    });
}

function renderTrackAndTraceRule(
  element: HTMLElement,
  rule: SavedModification
): void {
  const demoConfig = normalizeDemoConfig(rule.demoConfig);
  if (demoConfig?.kind !== 'track-and-trace') {
    return;
  }

  if (demoConfig.ospVersion === 'ospv7') {
    renderOspV7Rule(element, rule);
    return;
  }

  const containerId = `parcellab-track-and-trace-${rule.id}`;
  const frameId = `${containerId}-frame`;
  const renderKey = `${demoConfig.ospVersion ?? 'ospv5'}:${demoConfig.ospKey ?? ''}:${demoConfig.userId}:${demoConfig.lang}:${String(
    demoConfig.showArticleList
  )}:${window.location.search}`;
  const frameUrl = buildTrackAndTraceFrameUrl(frameId, demoConfig);

  let container = element.querySelector<HTMLElement>(
    `#${CSS.escape(containerId)}`
  );

  if (!container) {
    element.innerHTML = '';
    container = document.createElement('div');
    container.id = containerId;
    container.dataset.plDemoTrackRoot = 'true';
    container.style.position = 'relative';
    container.style.minHeight = `${TRACK_FRAME_MIN_HEIGHT}px`;
    element.appendChild(container);
  }

  const existingFrame = container.querySelector<HTMLIFrameElement>(
    'iframe[data-pl-demo-track-frame="true"]'
  );
  if (container.dataset.plDemoTrackKey === renderKey && existingFrame?.src === frameUrl) {
    return;
  }

  container.dataset.plDemoTrackKey = renderKey;
  container.dataset.plDemoTrackRequested = 'running';
  container.dataset.plDemoTrackRendered = 'false';

  const iframe = document.createElement('iframe');
  iframe.dataset.plDemoTrackFrame = 'true';
  iframe.dataset.plDemoTrackFrameId = frameId;
  iframe.title = 'parcelLab Track & Trace';
  iframe.src = frameUrl;
  iframe.loading = 'eager';
  iframe.style.display = 'block';
  iframe.style.width = '100%';
  iframe.style.height = `${TRACK_FRAME_MIN_HEIGHT}px`;
  iframe.style.border = '0';
  iframe.style.background = 'transparent';

  iframe.addEventListener('load', () => {
    container.dataset.plDemoTrackRequested = 'true';
    container.dataset.plDemoTrackRendered = 'true';
  });
  iframe.addEventListener('error', () => {
    container.dataset.plDemoTrackRequested = 'false';
    container.dataset.plDemoTrackRendered = 'false';
    showTrackAndTraceError(
      container,
      'parcelLab Track & Trace frame failed to load.'
    );
  });

  container.replaceChildren(iframe);
}

function renderOspV7Rule(
  element: HTMLElement,
  rule: SavedModification
): void {
  const demoConfig = normalizeDemoConfig(rule.demoConfig);
  if (demoConfig?.kind !== 'track-and-trace') {
    return;
  }

  const containerId = `parcellab-track-and-trace-${rule.id}`;
  const renderKey = `${demoConfig.ospVersion ?? 'ospv5'}:${demoConfig.ospKey ?? ''}:${demoConfig.userId}:${demoConfig.lang}:${String(
    demoConfig.showArticleList
  )}`;

  let container = element.querySelector<HTMLElement>(
    `#${CSS.escape(containerId)}`
  );

  if (!container) {
    element.innerHTML = '';
    container = document.createElement('div');
    container.id = containerId;
    container.dataset.plDemoTrackRoot = 'true';
    container.dataset.plDemoTrackKey = renderKey;
    container.style.position = 'relative';
    container.style.minHeight = '320px';

    const spinner = document.createElement('img');
    spinner.src = 'https://cdn.parcellab.com/img/loading-spinner-1.gif';
    spinner.alt = 'loading';
    spinner.style.display = 'block';
    spinner.style.margin = '32px auto';
    container.appendChild(spinner);
    element.appendChild(container);
  }

  if (
    container.dataset.plDemoTrackKey === renderKey &&
    (container.dataset.plDemoTrackRequested === 'pending' ||
      container.dataset.plDemoTrackRequested === 'running' ||
      container.dataset.plDemoTrackRendered === 'true')
  ) {
    return;
  }

  container.dataset.plDemoTrackKey = renderKey;
  container.dataset.plDemoTrackRequested = 'pending';
  container.dataset.plDemoTrackRendered = 'false';

  void chrome.runtime
    .sendMessage({
      type: 'RENDER_TRACK_AND_TRACE',
      containerId,
      demoConfig
    })
    .then((response?: ContentResponse) => {
      if (!container) {
        return;
      }

      if (!response?.ok) {
        container.dataset.plDemoTrackRequested = 'false';
        container.dataset.plDemoTrackRendered = 'false';
        showTrackAndTraceError(
          container,
          response?.error ?? 'parcelLab Track & Trace failed to render.'
        );
      }
    })
    .catch((error: unknown) => {
      if (container) {
        container.dataset.plDemoTrackRequested = 'false';
        container.dataset.plDemoTrackRendered = 'false';
        showTrackAndTraceError(
          container,
          error instanceof Error
            ? error.message
            : 'parcelLab Track & Trace failed to render.'
        );
      }
    });
}

function buildTrackAndTraceFrameUrl(
  frameId: string,
  demoConfig: TrackAndTraceConfig
): string {
  const frameUrl = new URL(chrome.runtime.getURL('track-and-trace-frame.html'));
  const currentParams = new URLSearchParams(window.location.search);

  currentParams.forEach((value, key) => {
    frameUrl.searchParams.append(key, value);
  });

  ['frameId', 'plUserId', 'userId', 'user', 'u'].forEach((key) => {
    frameUrl.searchParams.delete(key);
  });

  frameUrl.searchParams.set('frameId', frameId);
  frameUrl.searchParams.set('ospVersion', demoConfig.ospVersion ?? 'ospv5');
  frameUrl.searchParams.set('ospKey', demoConfig.ospKey ?? '');
  frameUrl.searchParams.set('plUserId', demoConfig.userId);
  frameUrl.searchParams.set('lang', demoConfig.lang);
  frameUrl.searchParams.set(
    'showArticleList',
    String(demoConfig.showArticleList)
  );

  return frameUrl.toString();
}

function renderReturnsPortalRule(
  element: HTMLElement,
  rule: SavedModification
): void {
  const demoConfig = normalizeDemoConfig(rule.demoConfig);
  if (demoConfig?.kind !== 'returns-portal') {
    return;
  }

  const containerId = `parcellab-returns-portal-${rule.id}`;
  const renderKey = `${demoConfig.accountName}:${demoConfig.portalCode}:${demoConfig.lang}`;

  let container = element.querySelector<HTMLElement>(
    `#${CSS.escape(containerId)}`
  );

  if (!container) {
    element.innerHTML = '';
    container = document.createElement('div');
    container.id = containerId;
    container.dataset.plDemoReturnsRoot = 'true';
    container.dataset.plDemoReturnsKey = renderKey;
    container.style.position = 'relative';
    container.style.minHeight = '320px';

    const loadingCopy = document.createElement('div');
    loadingCopy.dataset.plDemoReturnsPlaceholder = 'true';
    loadingCopy.style.margin = '32px auto';
    loadingCopy.style.maxWidth = '560px';
    loadingCopy.style.padding = '16px 18px';
    loadingCopy.style.border = '1px solid rgba(148, 163, 184, 0.35)';
    loadingCopy.style.borderRadius = '12px';
    loadingCopy.style.background = '#f8fafc';
    loadingCopy.style.color = '#334155';
    loadingCopy.style.font = '500 14px/1.5 system-ui, sans-serif';
    loadingCopy.textContent = 'Loading parcelLab Returns Portal…';
    container.appendChild(loadingCopy);
    element.appendChild(container);
  }

  if (
    container.dataset.plDemoReturnsKey === renderKey &&
    (container.dataset.plDemoReturnsRequested === 'pending' ||
      container.dataset.plDemoReturnsRequested === 'running' ||
      container.dataset.plDemoReturnsRendered === 'true')
  ) {
    return;
  }

  container.dataset.plDemoReturnsKey = renderKey;
  container.dataset.plDemoReturnsRequested = 'pending';
  container.dataset.plDemoReturnsRendered = 'false';

  void chrome.runtime
    .sendMessage({
      type: 'RENDER_RETURNS_PORTAL',
      containerId,
      demoConfig
    })
    .then((response?: ContentResponse) => {
      if (!container) {
        return;
      }

      if (!response?.ok) {
        container.dataset.plDemoReturnsRequested = 'false';
        container.dataset.plDemoReturnsRendered = 'false';
        showReturnsPortalError(
          container,
          response?.error ?? 'parcelLab Returns Portal failed to render.'
        );
      }
    })
    .catch((error: unknown) => {
      if (container) {
        container.dataset.plDemoReturnsRequested = 'false';
        container.dataset.plDemoReturnsRendered = 'false';
        showReturnsPortalError(
          container,
          error instanceof Error
            ? error.message
            : 'parcelLab Returns Portal failed to render.'
        );
      }
    });
}

function renderPromiseRule(
  element: HTMLElement,
  rule: SavedModification
): void {
  const demoConfig = normalizeDemoConfig(rule.demoConfig);
  if (demoConfig?.kind !== 'promise') {
    return;
  }

  const containerId = `parcellab-promise-${rule.id}`;
  const renderKey = [
    demoConfig.accountId,
    demoConfig.destinationCountry,
    demoConfig.postalCode,
    demoConfig.locale,
    demoConfig.layout,
    demoConfig.dateMode,
    demoConfig.zipPicker,
    demoConfig.showCutoff,
    demoConfig.icon,
    demoConfig.confidence,
    demoConfig.dateFormat,
    demoConfig.showCarrier,
    String(demoConfig.requireZip),
    demoConfig.courier,
    demoConfig.serviceLevel,
    demoConfig.warehouse,
    demoConfig.selectionReferenceDate,
    demoConfig.selectionPick,
    demoConfig.fallbackDays
  ].join('|');

  let container = document.getElementById(containerId);

  if (!container) {
    container = document.createElement('div');
    container.id = containerId;
    container.dataset.plDemoPromiseRoot = 'true';
    container.dataset.plDemoPromiseKey = renderKey;
    container.style.position = 'relative';
    container.style.marginTop = '8px';

    const loadingCopy = document.createElement('div');
    loadingCopy.dataset.plDemoPromisePlaceholder = 'true';
    loadingCopy.style.padding = '10px 14px';
    loadingCopy.style.border = '1px solid rgba(148, 163, 184, 0.35)';
    loadingCopy.style.borderRadius = '10px';
    loadingCopy.style.background = '#f8fafc';
    loadingCopy.style.color = '#334155';
    loadingCopy.style.font = '500 13px/1.5 system-ui, sans-serif';
    loadingCopy.textContent = 'Loading delivery promise…';
    container.appendChild(loadingCopy);

    element.insertAdjacentElement('afterend', container);

    appliedStates.set(rule.id, {
      action: 'insert-after',
      element,
      insertedNode: container
    });
  }

  if (
    container.dataset.plDemoPromiseKey === renderKey &&
    (container.dataset.plDemoPromiseRequested === 'pending' ||
      container.dataset.plDemoPromiseRequested === 'running' ||
      container.dataset.plDemoPromiseRendered === 'true')
  ) {
    return;
  }

  container.dataset.plDemoPromiseKey = renderKey;
  container.dataset.plDemoPromiseRequested = 'pending';
  container.dataset.plDemoPromiseRendered = 'false';

  void chrome.runtime
    .sendMessage({
      type: 'RENDER_PROMISE',
      containerId,
      demoConfig
    })
    .then((response?: ContentResponse) => {
      const liveContainer = document.getElementById(containerId);
      if (!liveContainer) {
        return;
      }

      if (!response?.ok) {
        liveContainer.dataset.plDemoPromiseRequested = 'false';
        liveContainer.dataset.plDemoPromiseRendered = 'false';
        showPromiseError(
          liveContainer,
          response?.error ?? 'parcelLab Promise failed to render.'
        );
      }
    })
    .catch((error: unknown) => {
      const liveContainer = document.getElementById(containerId);
      if (liveContainer) {
        liveContainer.dataset.plDemoPromiseRequested = 'false';
        liveContainer.dataset.plDemoPromiseRendered = 'false';
        showPromiseError(
          liveContainer,
          error instanceof Error
            ? error.message
            : 'parcelLab Promise failed to render.'
        );
      }
    });
}

function showPromiseError(container: HTMLElement, message: string): void {
  showPluginError(container, message, 'pl-demo-promise-error');
}

function showTrackAndTraceError(
  container: HTMLElement,
  message: string
): void {
  showPluginError(container, message, 'pl-demo-track-error');
}

function showReturnsPortalError(
  container: HTMLElement,
  message: string
): void {
  showPluginError(container, message, 'pl-demo-returns-error');
}

function showPluginError(
  container: HTMLElement,
  message: string,
  errorKey: string
): void {
  const existingMessage = container.querySelector<HTMLElement>(
    `[data-${errorKey}="true"]`
  );

  if (existingMessage) {
    existingMessage.textContent = message;
    return;
  }

  const wrapper = document.createElement('div');
  wrapper.setAttribute(`data-${errorKey}`, 'true');
  wrapper.style.margin = '24px auto';
  wrapper.style.maxWidth = '560px';
  wrapper.style.padding = '16px 18px';
  wrapper.style.border = '1px solid rgba(239, 68, 68, 0.25)';
  wrapper.style.borderRadius = '12px';
  wrapper.style.background = '#fef2f2';
  wrapper.style.color = '#991b1b';
  wrapper.style.font = '500 14px/1.5 system-ui, sans-serif';
  wrapper.textContent = message;

  container.replaceChildren(wrapper);
}
