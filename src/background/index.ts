import { getValidAccessToken, getStoredTokens, isAuthenticated, login, logout } from '../shared/auth';
import { getSavedModifications, resolveRuleScopeUrl } from '../shared/storage';
import { toMatchPattern } from '../shared/url';
import type {
  AuthStatusResponse,
  BackgroundRequest,
  ChatbotConfig,
  ChatbotExecuteRequest,
  ChatbotResponse,
  ChatMessage,
  PromiseDemoConfig,
  ReturnsPortalConfig,
  SavedModification,
  SelectionGuideConfig,
  TrackAndTraceConfig
} from '../shared/types';

const CONTENT_SCRIPT_ID = 'parcellab-demo-content-script';
const RETURNS_IFRAME_FIX_SCRIPT_ID = 'parcellab-returns-iframe-fix';
const OSP_IFRAME_FIX_SCRIPT_ID = 'parcellab-osp-iframe-fix';
const DEMO_PAGE_CSP_RULE_ID_START = 20_000;
const RETURNS_PORTAL_FRAME_CSP_RULE_ID_START = 21_000;
const OSP_FRAME_CSP_RULE_ID_START = 22_000;
const RETURNS_PORTAL_CSP_RULE_LIMIT = 1_000;
const RETURNS_PORTAL_FRAME_DOMAIN = 'returns-app.parcellab.com';
const UPDATE_CHECK_ALARM = 'check-update';
const UPDATE_CHECK_INTERVAL_MINUTES = 60;
const GITHUB_RELEASES_URL =
  'https://api.github.com/repos/jkrenge/chrome-parcellab-demo-plugin/releases/latest';
const UPDATE_INFO_KEY = 'updateInfo';

chrome.runtime.onInstalled.addListener(() => {
  void syncRegisteredContentScript();
  void setupUpdateCheck();
});

chrome.runtime.onStartup.addListener(() => {
  void syncRegisteredContentScript();
  void setupUpdateCheck();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === UPDATE_CHECK_ALARM) {
    void checkForUpdate();
  }
});

async function setupUpdateCheck(): Promise<void> {
  await chrome.alarms.create(UPDATE_CHECK_ALARM, {
    delayInMinutes: 1,
    periodInMinutes: UPDATE_CHECK_INTERVAL_MINUTES
  });
}

function isNewerVersion(latest: string, current: string): boolean {
  const latestParts = latest.replace(/^v/, '').split('.').map(Number);
  const currentParts = current.split('.').map(Number);
  for (let i = 0; i < Math.max(latestParts.length, currentParts.length); i++) {
    const l = latestParts[i] ?? 0;
    const c = currentParts[i] ?? 0;
    if (l > c) return true;
    if (l < c) return false;
  }
  return false;
}

async function checkForUpdate(): Promise<void> {
  try {
    const response = await fetch(GITHUB_RELEASES_URL, {
      headers: { 'Accept': 'application/vnd.github.v3+json' }
    });
    if (!response.ok) return;

    const data = (await response.json()) as {
      tag_name?: string;
      html_url?: string;
    };
    const latestVersion = data.tag_name?.replace(/^v/, '') ?? '';
    const currentVersion = chrome.runtime.getManifest().version;

    if (latestVersion && isNewerVersion(latestVersion, currentVersion)) {
      await chrome.storage.local.set({
        [UPDATE_INFO_KEY]: {
          latestVersion,
          releaseUrl: data.html_url ?? '',
          checkedAt: new Date().toISOString()
        }
      });
    } else {
      await chrome.storage.local.remove(UPDATE_INFO_KEY);
    }
  } catch {
    // Network errors are expected when offline — silently ignore.
  }
}

chrome.runtime.onMessage.addListener(
  (message: BackgroundRequest, sender, sendResponse) => {
    if (message?.type === 'SYNC_RULES') {
      void syncRegisteredContentScript()
        .then(() => sendResponse({ ok: true }))
        .catch((error: unknown) =>
          sendResponse({
            ok: false,
            error: error instanceof Error ? error.message : String(error)
          })
        );

      return true;
    }

    if (message?.type === 'RENDER_TRACK_AND_TRACE' && sender.tab?.id) {
      void renderTrackAndTrace(
        sender.tab.id,
        message.containerId,
        message.demoConfig
      )
        .then(() => sendResponse({ ok: true }))
        .catch((error: unknown) =>
          sendResponse({
            ok: false,
            error: error instanceof Error ? error.message : String(error)
          })
        );

      return true;
    }

    if (message?.type === 'RENDER_SELECTION_GUIDE' && sender.tab?.id) {
      void renderSelectionGuide(
        sender.tab.id,
        message.containerId,
        message.demoConfig
      )
        .then(() => sendResponse({ ok: true }))
        .catch((error: unknown) =>
          sendResponse({
            ok: false,
            error: error instanceof Error ? error.message : String(error)
          })
        );

      return true;
    }

    if (message?.type === 'RENDER_RETURNS_PORTAL' && sender.tab?.id) {
      void renderReturnsPortal(
        sender.tab.id,
        message.containerId,
        message.demoConfig
      )
        .then(() => sendResponse({ ok: true }))
        .catch((error: unknown) =>
          sendResponse({
            ok: false,
            error: error instanceof Error ? error.message : String(error)
          })
        );

      return true;
    }

    if (message?.type === 'RENDER_PROMISE' && sender.tab?.id) {
      void renderPromise(
        sender.tab.id,
        message.containerId,
        message.demoConfig
      )
        .then(() => sendResponse({ ok: true }))
        .catch((error: unknown) =>
          sendResponse({
            ok: false,
            error: error instanceof Error ? error.message : String(error)
          })
        );

      return true;
    }

    if (message?.type === 'CHATBOT_EXECUTE') {
      void handleChatbotExecute(message)
        .then((response) => sendResponse(response))
        .catch((error: unknown) =>
          sendResponse({
            ok: false,
            error: error instanceof Error ? error.message : String(error)
          } satisfies ChatbotResponse)
        );

      return true;
    }

    if (message?.type === 'AUTH_LOGIN') {
      void login()
        .then(() => sendResponse({ ok: true }))
        .catch((error: unknown) =>
          sendResponse({
            ok: false,
            error: error instanceof Error ? error.message : String(error)
          })
        );

      return true;
    }

    if (message?.type === 'AUTH_LOGOUT') {
      void logout()
        .then(() => sendResponse({ ok: true }))
        .catch((error: unknown) =>
          sendResponse({
            ok: false,
            error: error instanceof Error ? error.message : String(error)
          })
        );

      return true;
    }

    if (message?.type === 'AUTH_STATUS') {
      void getStoredTokens()
        .then((tokens) =>
          sendResponse({
            ok: true,
            authenticated: isAuthenticated(tokens)
          } satisfies AuthStatusResponse)
        )
        .catch(() =>
          sendResponse({ ok: true, authenticated: false } satisfies AuthStatusResponse)
        );

      return true;
    }

    return undefined;
  }
);

async function syncRegisteredContentScript(): Promise<void> {
  const rules = await getSavedModifications();
  await syncDemoCspRules(rules);

  const matches = Array.from(
    new Set(rules.map((rule) => toMatchPattern(resolveRuleScopeUrl(rule))))
  );

  const hasReturnsPortalRule = rules.some(
    (rule) => rule.demoConfig?.kind === 'returns-portal'
  );

  const existing = await chrome.scripting.getRegisteredContentScripts({
    ids: [CONTENT_SCRIPT_ID, RETURNS_IFRAME_FIX_SCRIPT_ID, OSP_IFRAME_FIX_SCRIPT_ID]
  });

  if (existing.length > 0) {
    await chrome.scripting.unregisterContentScripts({
      ids: existing.map((s) => s.id)
    });
  }

  if (matches.length === 0) {
    return;
  }

  const scripts: chrome.scripting.RegisteredContentScript[] = [
    {
      id: CONTENT_SCRIPT_ID,
      js: ['content.js'],
      matches,
      persistAcrossSessions: true,
      runAt: 'document_idle'
    }
  ];

  if (hasReturnsPortalRule) {
    scripts.push({
      id: RETURNS_IFRAME_FIX_SCRIPT_ID,
      js: ['returns-iframe-fix.js'],
      matches: ['https://returns-app.parcellab.com/*'],
      allFrames: true,
      persistAcrossSessions: true,
      runAt: 'document_start'
    });
  }

  if (rules.some((rule) => rule.demoConfig?.kind === 'track-and-trace' && rule.demoConfig.ospVersion === 'ospv7')) {
    scripts.push({
      id: OSP_IFRAME_FIX_SCRIPT_ID,
      js: ['osp-iframe-fix.js'],
      matches: ['https://product-api.parcellab.com/track/order-info*', 'https://product-api.parcellab.com/order-info/*'],
      allFrames: true,
      persistAcrossSessions: true,
      runAt: 'document_idle'
    });
  }

  await chrome.scripting.registerContentScripts(scripts);
}

async function syncDemoCspRules(
  rules: SavedModification[]
): Promise<void> {
  // CSP is response-scoped, so this must be installed before the page reloads.
  const existingRules = await chrome.declarativeNetRequest.getDynamicRules();
  const removeRuleIds = existingRules
    .filter(
      (rule) =>
        rule.id >= DEMO_PAGE_CSP_RULE_ID_START &&
        rule.id <
          OSP_FRAME_CSP_RULE_ID_START +
            RETURNS_PORTAL_CSP_RULE_LIMIT
    )
    .map((rule) => rule.id);

  const demoPageScopeUrls = Array.from(
    new Set(
      rules
        .filter((rule) =>
          rule.demoConfig?.kind === 'returns-portal' ||
          (rule.demoConfig?.kind === 'track-and-trace' &&
            rule.demoConfig.ospVersion === 'ospv7')
        )
        .map((rule) => resolveRuleScopeUrl(rule))
    )
  )
    .sort()
    .slice(0, RETURNS_PORTAL_CSP_RULE_LIMIT);

  const returnsPortalInitiatorDomains = Array.from(
    new Set(
      rules
        .filter((rule) => rule.demoConfig?.kind === 'returns-portal')
        .map((rule) => new URL(resolveRuleScopeUrl(rule)).hostname)
    )
  )
    .sort()
    .slice(0, RETURNS_PORTAL_CSP_RULE_LIMIT);

  const addRules = [
    ...demoPageScopeUrls.map((scopeUrl, index) =>
      createDemoPageCspRule(
        DEMO_PAGE_CSP_RULE_ID_START + index,
        scopeUrl
      )
    ),
    ...returnsPortalInitiatorDomains.map((initiatorDomain, index) =>
      createReturnsPortalFrameCspRule(
        RETURNS_PORTAL_FRAME_CSP_RULE_ID_START + index,
        initiatorDomain
      )
    ),
    ...Array.from(new Set(
      rules
        .filter((rule) => rule.demoConfig?.kind === 'track-and-trace' &&
          rule.demoConfig.ospVersion === 'ospv7')
        .map((rule) => new URL(resolveRuleScopeUrl(rule)).hostname)
    ))
      .sort()
      .slice(0, RETURNS_PORTAL_CSP_RULE_LIMIT)
      .map((initiatorDomain, index) =>
        createOspFrameCspRule(OSP_FRAME_CSP_RULE_ID_START + index, initiatorDomain)
    )
  ];

  if (removeRuleIds.length === 0 && addRules.length === 0) {
    return;
  }

  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds,
    addRules
  });
}

function createDemoPageCspRule(
  id: number,
  scopeUrl: string
): chrome.declarativeNetRequest.Rule {
  return {
    id,
    priority: 1,
    action: createRemoveCspHeadersAction(),
    condition: {
      regexFilter: `^${escapeRegExp(scopeUrl)}([?#].*)?$`,
      resourceTypes: [chrome.declarativeNetRequest.ResourceType.MAIN_FRAME]
    }
  };
}

function createReturnsPortalFrameCspRule(
  id: number,
  initiatorDomain: string
): chrome.declarativeNetRequest.Rule {
  return {
    id,
    priority: 1,
    action: createRemoveCspHeadersAction(),
    condition: {
      requestDomains: [RETURNS_PORTAL_FRAME_DOMAIN],
      initiatorDomains: [initiatorDomain],
      resourceTypes: [chrome.declarativeNetRequest.ResourceType.SUB_FRAME]
    }
  };
}

function createOspFrameCspRule(
  id: number,
  initiatorDomain: string
): chrome.declarativeNetRequest.Rule {
  return {
    id,
    priority: 1,
    action: createRemoveCspHeadersAction(),
    condition: {
      // Only OSP documents embedded by saved OSPv7 demo sites need this override.
      regexFilter: '^https://product-api\\.parcellab\\.com/(track/order-info([/?]|$)|order-info/)',
      initiatorDomains: [initiatorDomain],
      resourceTypes: [chrome.declarativeNetRequest.ResourceType.SUB_FRAME]
    }
  };
}

function createRemoveCspHeadersAction(): chrome.declarativeNetRequest.RuleAction {
  return {
    type: chrome.declarativeNetRequest.RuleActionType.MODIFY_HEADERS,
    responseHeaders: [
      {
        header: 'content-security-policy',
        operation: chrome.declarativeNetRequest.HeaderOperation.REMOVE
      },
      {
        header: 'content-security-policy-report-only',
        operation: chrome.declarativeNetRequest.HeaderOperation.REMOVE
      }
    ]
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');
}

async function renderTrackAndTrace(
  tabId: number,
  containerId: string,
  demoConfig: TrackAndTraceConfig
): Promise<void> {
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    args: [containerId, demoConfig] as [string, TrackAndTraceConfig],
    func: (
      targetContainerId: string,
      config: TrackAndTraceConfig
    ) => {
      const SCRIPT_ID = 'pl-demo-track-and-trace-script';
      const STYLES_ID = 'pl-demo-track-and-trace-styles';
      const SCRIPT_SRC = 'https://cdn.parcellab.com/js/v5/main.min.js';
      const STYLES_SRC = 'https://cdn.parcellab.com/css/v5/main.min.css';

      type TrackAndTraceWindow = Window & {
        __plDemoTrackLoaderPromise__?: Promise<void>;
        __plDemoOspV7LoaderPromise__?: Promise<void>;
        parcelLabTrackAndTrace?: {
          initialize: (options: {
            plUserId: number;
            lang: string;
            show_searchForm: boolean;
            show_zipCodeInput: boolean;
            show_articleList: boolean;
            use_campaign_banners: boolean;
            containerId: string;
          }) => void;
        };
      };

      const scopedWindow = window as TrackAndTraceWindow;
      const container = document.getElementById(targetContainerId);
      if (!container) {
        return { ok: false, error: 'Track and trace container not found.' };
      }

      const showContainerError = (message: string) => {
        container.dataset.plDemoTrackRequested = 'false';
        container.dataset.plDemoTrackRendered = 'false';

        const wrapper = document.createElement('div');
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
      };

      const renderKey = `${config.ospVersion ?? 'ospv5'}:${config.ospKey ?? ''}:${config.userId}:${config.lang}:${String(
        config.showArticleList
      )}`;
      if (
        container.dataset.plDemoTrackKey === renderKey &&
        container.dataset.plDemoTrackRendered === 'true'
      ) {
        return { ok: true };
      }

      container.dataset.plDemoTrackKey = renderKey;
      container.dataset.plDemoTrackRequested = 'running';
      container.dataset.plDemoTrackRendered = 'false';

      if (config.ospVersion === 'ospv7') {
        const ensureOspV7 = () => {
          if (customElements.get('pl-track-and-trace')) {
            return Promise.resolve();
          }
          if (!scopedWindow.__plDemoOspV7LoaderPromise__) {
            scopedWindow.__plDemoOspV7LoaderPromise__ = new Promise<void>((resolve, reject) => {
              const script = document.createElement('script');
              script.src = 'https://product-api.parcellab.com/static/track/embed/v1/osp-embed.js';
              script.async = true;
              const timeout = window.setTimeout(() => fail(), 15000);
              const fail = () => {
                window.clearTimeout(timeout);
                script.remove();
                reject(new Error('Could not load the OSPv7 embed. Check the page’s content security policy.'));
              };
              script.onerror = fail;
              script.onload = () => {
                if (!customElements.get('pl-track-and-trace')) {
                  fail();
                  return;
                }
                window.clearTimeout(timeout);
                resolve();
              };
              document.head.appendChild(script);
            }).catch((error) => {
              scopedWindow.__plDemoOspV7LoaderPromise__ = undefined;
              throw error;
            });
          }
          return scopedWindow.__plDemoOspV7LoaderPromise__;
        };

        void ensureOspV7().then(() => {
          if (!container.isConnected || container.dataset.plDemoTrackKey !== renderKey) {
            return;
          }
          const embed = document.createElement('pl-track-and-trace');
          embed.setAttribute('account', config.userId);
          embed.setAttribute('lang', config.lang);
          if (config.ospKey) {
            embed.setAttribute('osp_key', config.ospKey);
          }
          container.replaceChildren(embed);
          container.dataset.plDemoTrackRequested = 'true';
          container.dataset.plDemoTrackRendered = 'true';
        }).catch((error: unknown) => {
          if (container.isConnected && container.dataset.plDemoTrackKey === renderKey) {
            showContainerError(error instanceof Error ? error.message : 'OSPv7 failed to render.');
          }
        });
        return { ok: true };
      }

      if (!document.getElementById(STYLES_ID)) {
        const linkTag = document.createElement('link');
        linkTag.id = STYLES_ID;
        linkTag.rel = 'stylesheet';
        linkTag.href = STYLES_SRC;
        document.head.appendChild(linkTag);
      }

      const ensureScript = async () => {
        if (typeof scopedWindow.parcelLabTrackAndTrace?.initialize === 'function') {
          return;
        }

        if (scopedWindow.__plDemoTrackLoaderPromise__) {
          return scopedWindow.__plDemoTrackLoaderPromise__;
        }

        scopedWindow.__plDemoTrackLoaderPromise__ = new Promise<void>(
          (resolve, reject) => {
            const existingScript = document.getElementById(
              SCRIPT_ID
            ) as HTMLScriptElement | null;

            if (existingScript) {
              if (existingScript.dataset.plDemoLoaded === 'true') {
                resolve();
                return;
              }

              existingScript.addEventListener('load', () => resolve(), {
                once: true
              });
              existingScript.addEventListener(
                'error',
                () => reject(new Error('Could not load parcelLab script.')),
                { once: true }
              );
              return;
            }

            const scriptTag = document.createElement('script');
            scriptTag.id = SCRIPT_ID;
            scriptTag.async = true;
            scriptTag.src = SCRIPT_SRC;
            scriptTag.onload = () => {
              scriptTag.dataset.plDemoLoaded = 'true';
              resolve();
            };
            scriptTag.onerror = () =>
              reject(new Error('Could not load parcelLab script.'));
            document.head.appendChild(scriptTag);
          }
        );

        return scopedWindow.__plDemoTrackLoaderPromise__.catch((error) => {
          scopedWindow.__plDemoTrackLoaderPromise__ = undefined;
          throw error;
        });
      };

      void ensureScript()
        .then(() => {
          const liveContainer = document.getElementById(targetContainerId);
          if (!liveContainer) {
            return;
          }

          if (typeof scopedWindow.parcelLabTrackAndTrace?.initialize !== 'function') {
            showContainerError(
              'parcelLab Track & Trace did not expose initialize().'
            );
            return;
          }

          scopedWindow.parcelLabTrackAndTrace.initialize({
            plUserId: Number(config.userId),
            lang: config.lang,
            show_searchForm: true,
            show_zipCodeInput: true,
            show_articleList: config.showArticleList,
            use_campaign_banners: true,
            containerId: targetContainerId
          });

          liveContainer.dataset.plDemoTrackRequested = 'true';
          liveContainer.dataset.plDemoTrackRendered = 'true';
        })
        .catch((error: unknown) => {
          showContainerError(
            error instanceof Error
              ? error.message
              : 'parcelLab Track & Trace failed to render.'
          );
        });

      return { ok: true };
    }
  });

  if (!result?.ok) {
    throw new Error(result?.error ?? 'Track and trace render failed.');
  }
}

async function renderReturnsPortal(
  tabId: number,
  containerId: string,
  demoConfig: ReturnsPortalConfig
): Promise<void> {
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    args: [containerId, demoConfig] as [string, ReturnsPortalConfig],
    func: (
      targetContainerId: string,
      config: ReturnsPortalConfig
    ) => {
      const SCRIPT_ID = 'pl-demo-returns-portal-loader';
      const SCRIPT_SRC =
        'https://returns-app.parcellab.com/static/plugin/js/loader.mjs';

      type ReturnsPortalWindow = Window & {
        __plDemoReturnsLoaderPromise__?: Promise<void>;
      };

      const scopedWindow = window as ReturnsPortalWindow;
      const container = document.getElementById(targetContainerId);
      if (!container) {
        return { ok: false, error: 'Returns Portal container not found.' };
      }

      const showContainerError = (message: string) => {
        container.dataset.plDemoReturnsRequested = 'false';
        container.dataset.plDemoReturnsRendered = 'false';

        const wrapper = document.createElement('div');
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
      };

      const fixPortalIframeMinHeight = () => {
        const portal = container.querySelector(
          'pl-returns-portal'
        ) as HTMLElement | null;
        const shadowRoot = portal?.shadowRoot;
        if (!shadowRoot) {
          return;
        }

        const STYLE_ID = 'pl-demo-returns-iframe-min-height-fix';
        if (!shadowRoot.getElementById(STYLE_ID)) {
          const style = document.createElement('style');
          style.id = STYLE_ID;
          style.textContent = 'iframe { min-height: 0 !important; }';
          shadowRoot.appendChild(style);
        }

        const applyFix = () => {
          shadowRoot
            .querySelectorAll<HTMLIFrameElement>('iframe')
            .forEach((iframe) => {
              iframe.style.setProperty('min-height', '0', 'important');
            });
        };

        applyFix();

        if (portal.dataset.plDemoMinHeightObserver === 'true') {
          return;
        }

        const observer = new MutationObserver(applyFix);
        observer.observe(shadowRoot, {
          attributes: true,
          attributeFilter: ['style'],
          childList: true,
          subtree: true
        });
        portal.dataset.plDemoMinHeightObserver = 'true';
      };

      const renderKey = `${config.accountName}:${config.portalCode}:${config.lang}`;
      if (
        container.dataset.plDemoReturnsKey === renderKey &&
        container.dataset.plDemoReturnsRendered === 'true'
      ) {
        fixPortalIframeMinHeight();
        return { ok: true };
      }

      container.dataset.plDemoReturnsKey = renderKey;
      container.dataset.plDemoReturnsRequested = 'running';
      container.dataset.plDemoReturnsRendered = 'false';

      const ensurePortalNode = () => {
        let portal = container.querySelector(
          'pl-returns-portal'
        ) as HTMLElement | null;

        if (!portal) {
          container.replaceChildren();
          portal = document.createElement('pl-returns-portal');
          container.appendChild(portal);
        }

        portal.setAttribute('code', config.portalCode);
        portal.setAttribute('account-name', config.accountName);
        portal.setAttribute('lang', config.lang);
      };

      const ensureScript = async () => {
        if (customElements.get('pl-returns-portal')) {
          return;
        }

        if (scopedWindow.__plDemoReturnsLoaderPromise__) {
          return scopedWindow.__plDemoReturnsLoaderPromise__;
        }

        scopedWindow.__plDemoReturnsLoaderPromise__ = new Promise<void>(
          (resolve, reject) => {
            const existingScript = document.getElementById(
              SCRIPT_ID
            ) as HTMLScriptElement | null;

            if (existingScript) {
              existingScript.addEventListener('load', () => resolve(), {
                once: true
              });
              existingScript.addEventListener(
                'error',
                () =>
                  reject(
                    new Error(
                      'Could not load the Returns Portal loader. Check script-src and frame-src CSP rules.'
                    )
                  ),
                { once: true }
              );
              return;
            }

            const scriptTag = document.createElement('script');
            scriptTag.id = SCRIPT_ID;
            scriptTag.type = 'module';
            scriptTag.src = SCRIPT_SRC;
            scriptTag.onload = () => resolve();
            scriptTag.onerror = () =>
              reject(
                new Error(
                  'Could not load the Returns Portal loader. Check script-src and frame-src CSP rules.'
                )
              );
            document.body.appendChild(scriptTag);
          }
        );

        return scopedWindow.__plDemoReturnsLoaderPromise__.catch((error) => {
          scopedWindow.__plDemoReturnsLoaderPromise__ = undefined;
          throw error;
        });
      };

      ensurePortalNode();

      void ensureScript()
        .then(async () => {
          const liveContainer = document.getElementById(targetContainerId);
          if (!liveContainer) {
            return;
          }

          await customElements.whenDefined('pl-returns-portal');
          ensurePortalNode();
          fixPortalIframeMinHeight();
          liveContainer.dataset.plDemoReturnsRequested = 'true';
          liveContainer.dataset.plDemoReturnsRendered = 'true';
        })
        .catch((error: unknown) => {
          showContainerError(
            error instanceof Error
              ? error.message
              : 'parcelLab Returns Portal failed to render.'
          );
        });

      return { ok: true };
    }
  });

  if (!result?.ok) {
    throw new Error(result?.error ?? 'Returns Portal render failed.');
  }
}

async function renderPromise(
  tabId: number,
  containerId: string,
  demoConfig: PromiseDemoConfig
): Promise<void> {
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    args: [containerId, demoConfig] as [string, PromiseDemoConfig],
    func: (
      targetContainerId: string,
      config: PromiseDemoConfig
    ) => {
      const SCRIPT_ID = 'pl-demo-promise-script';
      const SCRIPT_SRC =
        'https://cdn.parcellab.com/playground/promise-ui/dist/promise.iife.js';

      type PromiseWidgetInstance = {
        update: (options: Record<string, unknown>) => void;
        destroy: () => void;
      };

      type PromiseWindow = Window & {
        __plDemoPromiseLoaderPromise__?: Promise<void>;
        __plDemoPromiseInstances__?: Map<string, PromiseWidgetInstance>;
        DeliveryPromise?: {
          init: (options: Record<string, unknown>) => PromiseWidgetInstance;
        };
      };

      const scopedWindow = window as PromiseWindow;
      const container = document.getElementById(targetContainerId);
      if (!container) {
        return { ok: false, error: 'Promise container not found.' };
      }

      const showContainerError = (message: string) => {
        container.dataset.plDemoPromiseRequested = 'false';
        container.dataset.plDemoPromiseRendered = 'false';

        const wrapper = document.createElement('div');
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
      };

      const parseFallbackDays = (
        raw: string
      ): number | [number, number] | undefined => {
        const trimmed = raw.trim();
        if (!trimmed) return undefined;
        const range = trimmed.match(/^(\d+)\s*[-–]\s*(\d+)$/);
        if (range) {
          const min = Number(range[1]);
          const max = Number(range[2]);
          if (Number.isFinite(min) && Number.isFinite(max) && min <= max) {
            return [min, max];
          }
          return undefined;
        }
        const single = Number(trimmed);
        return Number.isFinite(single) && single >= 0 ? single : undefined;
      };

      const buildInitOptions = (target: HTMLElement) => {
        const options: Record<string, unknown> = {
          target,
          accountId: config.accountId,
          destinationCountry: config.destinationCountry,
          postalCode: config.postalCode,
          locale: config.locale,
          layout: config.layout,
          dateMode: config.dateMode,
          zipPicker: config.zipPicker,
          showCutoff: config.showCutoff,
          icon: config.icon,
          confidence: config.confidence,
          dateFormat: config.dateFormat,
          showCarrier: config.showCarrier,
          requireZip: config.requireZip,
          selectionReferenceDate: config.selectionReferenceDate,
          selectionPick: config.selectionPick
        };

        if (config.courier) options.courier = config.courier;
        if (config.serviceLevel) options.serviceLevel = config.serviceLevel;
        if (config.warehouse) options.warehouse = config.warehouse;

        const fallback = parseFallbackDays(config.fallbackDays);
        if (fallback !== undefined) options.fallbackDays = fallback;

        return options;
      };

      const renderKey = [
        config.accountId,
        config.destinationCountry,
        config.postalCode,
        config.locale,
        config.layout,
        config.dateMode,
        config.zipPicker,
        config.showCutoff,
        config.icon,
        config.confidence,
        config.dateFormat,
        config.showCarrier,
        String(config.requireZip),
        config.courier,
        config.serviceLevel,
        config.warehouse,
        config.selectionReferenceDate,
        config.selectionPick,
        config.fallbackDays
      ].join('|');

      if (
        container.dataset.plDemoPromiseKey === renderKey &&
        container.dataset.plDemoPromiseRendered === 'true'
      ) {
        return { ok: true };
      }

      container.dataset.plDemoPromiseKey = renderKey;
      container.dataset.plDemoPromiseRequested = 'running';
      container.dataset.plDemoPromiseRendered = 'false';

      const ensureScript = async () => {
        if (typeof scopedWindow.DeliveryPromise?.init === 'function') {
          return;
        }

        if (scopedWindow.__plDemoPromiseLoaderPromise__) {
          return scopedWindow.__plDemoPromiseLoaderPromise__;
        }

        scopedWindow.__plDemoPromiseLoaderPromise__ = new Promise<void>(
          (resolve, reject) => {
            const existingScript = document.getElementById(
              SCRIPT_ID
            ) as HTMLScriptElement | null;

            if (existingScript) {
              if (existingScript.dataset.plDemoLoaded === 'true') {
                resolve();
                return;
              }

              if (typeof scopedWindow.DeliveryPromise?.init === 'function') {
                existingScript.dataset.plDemoLoaded = 'true';
                resolve();
                return;
              }

              existingScript.addEventListener('load', () => resolve(), {
                once: true
              });
              existingScript.addEventListener(
                'error',
                () => reject(new Error('Could not load Promise UI script (existing tag error).')),
                { once: true }
              );
              return;
            }

            const scriptTag = document.createElement('script');
            scriptTag.id = SCRIPT_ID;
            scriptTag.async = true;
            scriptTag.src = SCRIPT_SRC;
            scriptTag.onload = () => {
              scriptTag.dataset.plDemoLoaded = 'true';
              resolve();
            };
            scriptTag.onerror = () =>
              reject(
                new Error(
                  `Could not load Promise UI script from ${SCRIPT_SRC}. Check the page CSP.`
                )
              );
            document.head.appendChild(scriptTag);
          }
        );

        return scopedWindow.__plDemoPromiseLoaderPromise__.catch((error) => {
          scopedWindow.__plDemoPromiseLoaderPromise__ = undefined;
          throw error;
        });
      };

      void ensureScript()
        .then(() => {
          const liveContainer = document.getElementById(targetContainerId);
          if (!liveContainer) {
            return;
          }

          if (typeof scopedWindow.DeliveryPromise?.init !== 'function') {
            showContainerError(
              'Promise UI loaded but DeliveryPromise.init() not found.'
            );
            return;
          }

          if (!scopedWindow.__plDemoPromiseInstances__) {
            scopedWindow.__plDemoPromiseInstances__ = new Map();
          }

          const previousInstance =
            scopedWindow.__plDemoPromiseInstances__.get(targetContainerId);
          if (previousInstance) {
            try {
              previousInstance.destroy();
            } catch {
              // ignore destroy errors
            }
            scopedWindow.__plDemoPromiseInstances__.delete(targetContainerId);
          }

          liveContainer.replaceChildren();

          try {
            const instance = scopedWindow.DeliveryPromise!.init(
              buildInitOptions(liveContainer)
            );
            scopedWindow.__plDemoPromiseInstances__.set(
              targetContainerId,
              instance
            );
            liveContainer.dataset.plDemoPromiseRequested = 'true';
            liveContainer.dataset.plDemoPromiseRendered = 'true';
          } catch (initError) {
            showContainerError(
              `DeliveryPromise.init() threw: ${
                initError instanceof Error ? initError.message : String(initError)
              }`
            );
          }
        })
        .catch((error: unknown) => {
          showContainerError(
            error instanceof Error
              ? error.message
              : 'Promise UI failed to render.'
          );
        });

      return { ok: true };
    }
  });

  if (!result?.ok) {
    throw new Error(result?.error ?? 'Promise UI render failed.');
  }
}

async function renderSelectionGuide(
  tabId: number,
  containerId: string,
  demoConfig: SelectionGuideConfig
): Promise<void> {
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    args: [containerId, demoConfig] as [string, SelectionGuideConfig],
    func: (
      targetContainerId: string,
      config: SelectionGuideConfig
    ) => {
      const LOG_PREFIX = '[plDemo:SG]';
      const log = (...args: unknown[]) => console.log(LOG_PREFIX, ...args);
      const logError = (...args: unknown[]) => console.error(LOG_PREFIX, ...args);

      const SCRIPT_ID = 'pl-demo-selection-guide-script';
      const SCRIPT_SRC =
        'https://cdn.parcellab.com/playground/selection-guide-ui/dist/size-recommender.iife.js';

      log('renderSelectionGuide called', { targetContainerId, config });
      log('Script URL:', SCRIPT_SRC);

      type SelectionGuideWindow = Window & {
        __plDemoSelectionGuideLoaderPromise__?: Promise<void>;
        SizeRecommender?: {
          init: (options: {
            target: string | HTMLElement;
            accountId: number | string;
            productId?: string;
            locale?: string;
            appearance?: string;
            density?: string;
            surface?: string;
            notFoundMode?: string;
            showPill?: boolean;
            showScale?: boolean;
            showRecommendation?: boolean;
            showSummary?: boolean;
          }) => { update: (options: Record<string, unknown>) => void; destroy: () => void };
        };
      };

      const scopedWindow = window as SelectionGuideWindow;
      const container = document.getElementById(targetContainerId);
      if (!container) {
        logError('Container not found:', targetContainerId);
        return { ok: false, error: 'Selection Guide container not found.' };
      }

      log('Container found:', container.id);

      const showContainerError = (message: string) => {
        logError('Showing container error:', message);
        container.dataset.plDemoSgRequested = 'false';
        container.dataset.plDemoSgRendered = 'false';

        const wrapper = document.createElement('div');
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
      };

      const renderKey = `${config.accountId}:${config.productId}:${config.locale}:${config.appearance}:${config.density}:${config.surface}:${config.notFoundMode}:${String(config.showPill)}:${String(config.showScale)}:${String(config.showRecommendation)}:${String(config.showSummary)}:${config.marginTop ?? 0}:${config.marginBottom ?? 0}`;
      if (
        container.dataset.plDemoSgKey === renderKey &&
        container.dataset.plDemoSgRendered === 'true'
      ) {
        log('Already rendered with same key, skipping');
        return { ok: true };
      }

      container.dataset.plDemoSgKey = renderKey;
      container.dataset.plDemoSgRequested = 'running';
      container.dataset.plDemoSgRendered = 'false';

      log('SizeRecommender already on window?', typeof scopedWindow.SizeRecommender, typeof scopedWindow.SizeRecommender?.init);
      log('Cached loader promise?', !!scopedWindow.__plDemoSelectionGuideLoaderPromise__);
      log('Existing script tag?', !!document.getElementById(SCRIPT_ID));

      const ensureScript = async () => {
        if (typeof scopedWindow.SizeRecommender?.init === 'function') {
          log('SizeRecommender.init already available');
          return;
        }

        if (scopedWindow.__plDemoSelectionGuideLoaderPromise__) {
          log('Reusing existing loader promise');
          return scopedWindow.__plDemoSelectionGuideLoaderPromise__;
        }

        log('Creating new loader promise');
        scopedWindow.__plDemoSelectionGuideLoaderPromise__ = new Promise<void>(
          (resolve, reject) => {
            const existingScript = document.getElementById(
              SCRIPT_ID
            ) as HTMLScriptElement | null;

            if (existingScript) {
              log('Found existing script tag, plDemoLoaded=', existingScript.dataset.plDemoLoaded);

              if (existingScript.dataset.plDemoLoaded === 'true') {
                resolve();
                return;
              }

              // If the script tag exists but hasn't loaded, it may have already
              // fired its events. Check if SizeRecommender appeared.
              if (typeof scopedWindow.SizeRecommender?.init === 'function') {
                log('SizeRecommender appeared despite plDemoLoaded not set');
                existingScript.dataset.plDemoLoaded = 'true';
                resolve();
                return;
              }

              log('Attaching load/error listeners to existing script tag');
              existingScript.addEventListener('load', () => {
                log('Existing script tag fired load');
                resolve();
              }, { once: true });
              existingScript.addEventListener(
                'error',
                (event) => {
                  logError('Existing script tag fired error', event);
                  reject(new Error('Could not load Selection Guide script (existing tag error).'));
                },
                { once: true }
              );

              // Safety timeout: if neither load nor error fire within 15s, the
              // script tag may have already completed before we attached listeners.
              setTimeout(() => {
                if (typeof scopedWindow.SizeRecommender?.init === 'function') {
                  log('SizeRecommender appeared after timeout fallback');
                  existingScript.dataset.plDemoLoaded = 'true';
                  resolve();
                } else {
                  logError('Timeout waiting for existing script tag — removing stale tag and retrying');
                  existingScript.remove();
                  scopedWindow.__plDemoSelectionGuideLoaderPromise__ = undefined;
                  reject(new Error('Selection Guide script timed out. Stale tag removed — please retry.'));
                }
              }, 15_000);
              return;
            }

            log('Creating new script tag for', SCRIPT_SRC);
            const scriptTag = document.createElement('script');
            scriptTag.id = SCRIPT_ID;
            scriptTag.async = true;
            scriptTag.src = SCRIPT_SRC;
            scriptTag.onload = () => {
              log('Script tag onload fired. SizeRecommender?', typeof scopedWindow.SizeRecommender);
              scriptTag.dataset.plDemoLoaded = 'true';
              resolve();
            };
            scriptTag.onerror = (event) => {
              logError('Script tag onerror fired', event);
              logError('This usually means CSP blocked the script or the URL is unreachable.');
              reject(new Error(`Could not load Selection Guide script from ${SCRIPT_SRC}. Check the page CSP and network tab.`));
            };
            document.head.appendChild(scriptTag);
            log('Script tag appended to <head>');
          }
        );

        return scopedWindow.__plDemoSelectionGuideLoaderPromise__.catch((error) => {
          logError('Loader promise rejected:', error);
          scopedWindow.__plDemoSelectionGuideLoaderPromise__ = undefined;
          throw error;
        });
      };

      log('Starting ensureScript()');
      void ensureScript()
        .then(() => {
          log('ensureScript resolved. Checking container and SizeRecommender...');

          const liveContainer = document.getElementById(targetContainerId);
          if (!liveContainer) {
            logError('Container disappeared after script loaded');
            return;
          }

          log('window.SizeRecommender:', typeof scopedWindow.SizeRecommender);
          log('window.SizeRecommender.init:', typeof scopedWindow.SizeRecommender?.init);

          if (typeof scopedWindow.SizeRecommender?.init !== 'function') {
            showContainerError(
              'Selection Guide loaded but SizeRecommender.init() not found. Check if the script exposes this global.'
            );
            return;
          }

          log('Clearing container and calling SizeRecommender.init()');
          liveContainer.replaceChildren();

          try {
            const initOptions = {
              target: liveContainer,
              accountId: config.accountId,
              productId: config.productId || undefined,
              locale: config.locale,
              appearance: config.appearance,
              density: config.density,
              surface: config.surface,
              notFoundMode: config.notFoundMode,
              showPill: config.showPill,
              showScale: config.showScale,
              showRecommendation: config.showRecommendation,
              showSummary: config.showSummary
            };
            log('SizeRecommender.init() options:', JSON.stringify(initOptions, null, 2));

            const widget = scopedWindow.SizeRecommender!.init(initOptions);
            log('SizeRecommender.init() returned:', widget);

            liveContainer.dataset.plDemoSgRequested = 'true';
            liveContainer.dataset.plDemoSgRendered = 'true';
            log('Render complete. Container children:', liveContainer.childNodes.length);
          } catch (initError) {
            logError('SizeRecommender.init() threw:', initError);
            showContainerError(
              `SizeRecommender.init() threw: ${initError instanceof Error ? initError.message : String(initError)}`
            );
          }
        })
        .catch((error: unknown) => {
          logError('ensureScript chain error:', error);
          showContainerError(
            error instanceof Error
              ? error.message
              : 'Selection Guide failed to render.'
          );
        });

      return { ok: true };
    }
  });

  if (!result?.ok) {
    throw new Error(result?.error ?? 'Selection Guide render failed.');
  }
}
async function requireAccessToken(): Promise<string> {
  const token = await getValidAccessToken();
  if (!token) {
    throw new Error('Not authenticated. Please log in first.');
  }
  return token;
}

async function handleChatbotExecute(
  request: ChatbotExecuteRequest
): Promise<ChatbotResponse> {
  const { query, config, threadId } = request;

  if (!config.agentId) {
    return { ok: false, error: 'Agent ID is required.' };
  }

  try {
    const token = await requireAccessToken();
    let data: V3ThreadResponse;

    if (threadId) {
      data = await sendFollowUp(config, token, threadId, query);
    } else {
      data = await createThread(config, token, query);
    }

    const activeThreadId = String(data.id);
    const messages = extractV3Messages(data);
    return { ok: true, threadId: activeThreadId, messages };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Chatbot request failed.'
    };
  }
}

type V3MessageData = {
  answer?: string;
  email_summary?: string;
  is_query?: boolean;
  sender_email?: string;
};

type V3Message = {
  id?: string;
  type: string;
  query?: string;
  text?: string;
  response?: string;
  data?: V3MessageData;
};

type V3ThreadResponse = {
  id: number;
  executionStatus?: string;
  messages?: V3Message[];
};

async function createThread(
  config: ChatbotConfig,
  token: string,
  query: string
): Promise<V3ThreadResponse> {
  const url = `${config.baseUrl}/v3/agents/simple-agent-threads/`;
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      account: config.account,
      agent: config.agentId,
      query,
      context: {}
    })
  });

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`Create thread failed (${response.status}): ${text || response.statusText}`);
  }

  return (await response.json()) as V3ThreadResponse;
}

async function sendFollowUp(
  config: ChatbotConfig,
  token: string,
  threadId: string,
  query: string
): Promise<V3ThreadResponse> {
  const url = `${config.baseUrl}/v3/agents/simple-agent-threads/${encodeURIComponent(threadId)}/`;
  const response = await fetch(url, {
    method: 'PATCH',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      query,
      context: {}
    })
  });

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`Follow-up message failed (${response.status}): ${text || response.statusText}`);
  }

  return (await response.json()) as V3ThreadResponse;
}

function extractV3Messages(data: V3ThreadResponse): ChatMessage[] {
  if (!Array.isArray(data.messages)) {
    return [];
  }

  const result: ChatMessage[] = [];

  for (const msg of data.messages) {
    if (msg.type === 'input_message' && typeof msg.query === 'string') {
      result.push({
        id: msg.id ?? crypto.randomUUID(),
        role: 'user',
        content: msg.query,
        timestamp: new Date().toISOString()
      });
    } else if (msg.type === 'response') {
      const content = getAssistantMessageContent(msg);
      if (content) {
        result.push({
          id: msg.id ?? crypto.randomUUID(),
          role: 'assistant',
          content,
          timestamp: new Date().toISOString()
        });
      }
    }
  }

  return result;
}

function getAssistantMessageContent(message: V3Message): string {
  // `data.answer` is the cleaner customer-facing reply. The top-level
  // `response` field can include verbose fallback copy and internal guidance.
  return firstNonEmptyMessageValue(
    message.data?.answer,
    message.response,
    message.text
  );
}

function firstNonEmptyMessageValue(
  ...values: Array<string | undefined>
): string {
  for (const value of values) {
    const normalized = normalizeMessageValue(value);
    if (normalized) {
      return normalized;
    }
  }

  return '';
}

function normalizeMessageValue(value?: string): string {
  if (typeof value !== 'string') {
    return '';
  }

  return value.replace(/\r\n/g, '\n').trim();
}
