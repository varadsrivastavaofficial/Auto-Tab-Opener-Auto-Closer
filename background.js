import {
  STORAGE_KEYS,
  getSettings,
  getRuntimeState,
  initializeDefaults,
  matchTriggerWebsite,
  normalizeAndValidateUrl
} from './storage.js';

export const ALARM_PREFIX = 'auto-tab-close:';
const FALLBACK_ALARM_MIN_MS = 30000;
const STALE_OPENING_TIMEOUT_MS = 15000;

/**
 * Checks whether any session is currently active (opening, scheduled, or closing).
 * @param {Record<string, any>} activeSessions
 * @returns {boolean}
 */
export function hasActiveSession(activeSessions) {
  return Object.values(activeSessions || {}).some(
    (session) =>
      session &&
      (session.status === 'opening' || session.status === 'scheduled' || session.status === 'closing')
  );
}

/**
 * Checks whether a tab ID was created by any active automation session.
 * @param {Record<string, any>} activeSessions
 * @param {number} tabId
 * @returns {boolean}
 */
export function isCreatedTabId(activeSessions, tabId) {
  if (!Number.isInteger(tabId)) {
    return false;
  }
  return Object.values(activeSessions || {}).some(
    (session) => Array.isArray(session?.createdTabIds) && session.createdTabIds.includes(tabId)
  );
}

/**
 * Creates a self-contained background controller bound to Chrome APIs and timer primitives.
 * @param {typeof chrome} chromeApi
 * @param {{ setTimeout: typeof setTimeout, clearTimeout: typeof clearTimeout, now: () => number }} timers
 */
export function createBackgroundController(
  chromeApi = globalThis.chrome,
  timers = {
    setTimeout: (...args) => globalThis.setTimeout(...args),
    clearTimeout: (...args) => globalThis.clearTimeout(...args),
    now: () => Date.now()
  }
) {
  const storageArea = chromeApi.storage.local;
  const sessionTimers = new Map();
  const inFlightCreatedIds = new Set();
  const removedDuringOpeningIds = new Set();
  let isOpeningInProgress = false;
  let eventQueue = Promise.resolve();
  let listenersRegistered = false;

  /**
   * Serializes background state transitions to prevent race conditions across tab events.
   * @template T
   * @param {() => Promise<T>} task
   * @returns {Promise<T>}
   */
  function enqueue(task) {
    const next = eventQueue.then(task, task);
    eventQueue = next.catch(() => {});
    return next;
  }

  function clearMemoryTimer(sessionId) {
    const existing = sessionTimers.get(sessionId);
    if (existing !== undefined) {
      timers.clearTimeout(existing);
      sessionTimers.delete(sessionId);
    }
  }

  async function clearSessionAlarm(sessionId) {
    try {
      await chromeApi.alarms?.clear?.(`${ALARM_PREFIX}${sessionId}`);
    } catch {
      // Ignore if alarms API is unavailable or alarm already cleared.
    }
  }

  async function createFallbackAlarm(sessionId, closeAt) {
    try {
      if (chromeApi.alarms?.create) {
        // Chrome requires alarm delay >= 30s (0.5 min) to avoid console warnings.
        // Short sessions (< 30s) use setTimeout for exact timing and this alarm as a suspension safety net.
        const when = Math.max(timers.now() + FALLBACK_ALARM_MIN_MS, closeAt);
        await chromeApi.alarms.create(`${ALARM_PREFIX}${sessionId}`, { when });
      }
    } catch {
      // Ignore alarm scheduling failures; setTimeout + reconcileSessions still operate.
    }
  }

  function scheduleMemoryTimer(session) {
    clearMemoryTimer(session.id);
    const remainingMs = Math.max(0, session.closeAt - timers.now());
    const timeoutId = timers.setTimeout(() => {
      sessionTimers.delete(session.id);
      enqueue(() => closeSessionTabs(session.id));
    }, remainingMs);
    sessionTimers.set(session.id, timeoutId);
  }

  /**
   * Closes all tabs created during a specific session without touching the trigger tab or pre-existing tabs.
   * @param {string} sessionId
   */
  async function closeSessionTabs(sessionId) {
    clearMemoryTimer(sessionId);
    await clearSessionAlarm(sessionId);

    const { activeSessions } = await getRuntimeState(storageArea);
    const session = activeSessions[sessionId];
    if (!session) {
      return;
    }

    const tabIdsToClose = (Array.isArray(session.createdTabIds) ? session.createdTabIds : []).filter(
      (id) => Number.isInteger(id) && id !== session.triggerTabId
    );

    if (tabIdsToClose.length > 0) {
      await Promise.allSettled(
        tabIdsToClose.map((tabId) => chromeApi.tabs.remove(tabId))
      );
    }

    const latestRuntime = await getRuntimeState(storageArea);
    if (latestRuntime.activeSessions[sessionId]) {
      const updatedSessions = { ...latestRuntime.activeSessions };
      delete updatedSessions[sessionId];
      await storageArea.set({ [STORAGE_KEYS.ACTIVE_SESSIONS]: updatedSessions });
    }
  }

  /**
   * Creates a single background tab safely without stealing focus from the trigger tab.
   * Falls back to default window if triggerWindowId is no longer valid.
   * @param {string} url
   * @param {number | undefined} triggerWindowId
   */
  async function createBackgroundTab(url, triggerWindowId) {
    const createProps = { url, active: false };
    if (Number.isInteger(triggerWindowId)) {
      createProps.windowId = triggerWindowId;
    }

    try {
      return await chromeApi.tabs.create(createProps);
    } catch {
      if (Number.isInteger(triggerWindowId)) {
        return await chromeApi.tabs.create({ url, active: false });
      }
      throw new Error(`Failed to open tab for ${url}`);
    }
  }

  /**
   * Starts a new automation session for a trigger tab if enabled and no active session exists.
   * @param {chrome.tabs.Tab} triggerTab
   * @param {Awaited<ReturnType<typeof getSettings>>} settings
   */
  async function maybeStartAutomationSession(triggerTab, settings) {
    if (!settings.enabled) {
      return;
    }

    const validUrls = [];
    const seen = new Set();
    for (const rawUrl of settings.websites) {
      const check = normalizeAndValidateUrl(rawUrl);
      if (check.valid && !seen.has(check.url)) {
        seen.add(check.url);
        validUrls.push(check.url);
      }
    }

    if (validUrls.length === 0) {
      return;
    }

    const runtime = await getRuntimeState(storageArea);
    if (hasActiveSession(runtime.activeSessions)) {
      return;
    }

    const sessionId = `${timers.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const durationMs = Math.max(1000, Math.round(settings.durationSeconds * 1000));
    const createdAt = timers.now();

    const openingSession = {
      id: sessionId,
      triggerTabId: triggerTab.id,
      createdTabIds: [],
      createdAt,
      closeAt: createdAt + durationMs,
      durationMs,
      status: 'opening'
    };

    await storageArea.set({
      [STORAGE_KEYS.ACTIVE_SESSIONS]: {
        ...runtime.activeSessions,
        [sessionId]: openingSession
      }
    });

    isOpeningInProgress = true;
    removedDuringOpeningIds.clear();
    inFlightCreatedIds.clear();

    let createdTabIds = [];
    try {
      const results = await Promise.allSettled(
        validUrls.map(async (url) => {
          const created = await createBackgroundTab(url, triggerTab.windowId);
          if (created && Number.isInteger(created.id)) {
            inFlightCreatedIds.add(created.id);
          }
          return created;
        })
      );

      for (const result of results) {
        if (result.status === 'fulfilled' && result.value && Number.isInteger(result.value.id)) {
          const createdId = result.value.id;
          if (!removedDuringOpeningIds.has(createdId) && createdId !== triggerTab.id) {
            createdTabIds.push(createdId);
          }
        }
      }
    } finally {
      isOpeningInProgress = false;
      removedDuringOpeningIds.clear();
      inFlightCreatedIds.clear();
    }

    const latestRuntime = await getRuntimeState(storageArea);
    const updatedSessions = { ...latestRuntime.activeSessions };

    if (createdTabIds.length === 0) {
      delete updatedSessions[sessionId];
      await storageArea.set({ [STORAGE_KEYS.ACTIVE_SESSIONS]: updatedSessions });
      return;
    }

    const closeAt = timers.now() + durationMs;
    const scheduledSession = {
      ...openingSession,
      createdTabIds,
      closeAt,
      status: 'scheduled'
    };

    updatedSessions[sessionId] = scheduledSession;
    await storageArea.set({ [STORAGE_KEYS.ACTIVE_SESSIONS]: updatedSessions });

    scheduleMemoryTimer(scheduledSession);
    await createFallbackAlarm(sessionId, closeAt);
  }

  /**
   * Handles a potential trigger website navigation or creation event.
   * @param {number} tabId
   * @param {string} candidateUrl
   * @param {chrome.tabs.Tab | undefined} tab
   * @param {{ isComplete?: boolean, isLoading?: boolean, hasUrlUpdate?: boolean }} meta
   */
  async function processTabState(tabId, candidateUrl, tab, meta = {}) {
    if (!Number.isInteger(tabId) || tabId < 0) {
      return;
    }

    if (inFlightCreatedIds.has(tabId)) {
      return;
    }

    const [settings, runtime] = await Promise.all([
      getSettings(storageArea),
      getRuntimeState(storageArea)
    ]);

    if (isCreatedTabId(runtime.activeSessions, tabId)) {
      return;
    }

    const prevTriggerDomain = runtime.triggerTabIds[String(tabId)] || null;
    const matchedDomain = matchTriggerWebsite(candidateUrl, settings.triggerWebsites);

    if (matchedDomain) {
      if (prevTriggerDomain === matchedDomain) {
        // Already on this trigger site (refresh, redirect, or internal SPA navigation); do not re-trigger.
        return;
      }

      const updatedTriggerTabs = {
        ...runtime.triggerTabIds,
        [String(tabId)]: matchedDomain
      };
      await storageArea.set({ [STORAGE_KEYS.TRIGGER_TAB_IDS]: updatedTriggerTabs });

      const tabObj = tab || { id: tabId };
      await maybeStartAutomationSession(tabObj, settings);
      return;
    }

    const definitelyLeftTriggerSite =
      Boolean(prevTriggerDomain) &&
      (Boolean(meta.hasUrlUpdate) || Boolean(meta.isComplete) || (Boolean(meta.isLoading) && tab && !candidateUrl));

    if (definitelyLeftTriggerSite) {
      const updatedTriggerTabs = { ...runtime.triggerTabIds };
      delete updatedTriggerTabs[String(tabId)];
      await storageArea.set({ [STORAGE_KEYS.TRIGGER_TAB_IDS]: updatedTriggerTabs });
    }
  }

  /**
   * Reconciles persisted sessions and trigger tab tracking after service worker startup or wake-up.
   */
  async function reconcileSessions() {
    await initializeDefaults(storageArea);
    const [settings, runtime] = await Promise.all([
      getSettings(storageArea),
      getRuntimeState(storageArea)
    ]);
    const now = timers.now();

    if (chromeApi.tabs?.query) {
      try {
        const allTabs = await chromeApi.tabs.query({});
        const openTabMap = new Map(allTabs.filter((t) => Number.isInteger(t.id)).map((t) => [String(t.id), t]));
        let changed = false;
        const prunedTriggerTabs = { ...runtime.triggerTabIds };

        for (const tabIdKey of Object.keys(prunedTriggerTabs)) {
          const openTab = openTabMap.get(tabIdKey);
          const tabUrl = openTab?.url || openTab?.pendingUrl || '';
          const matched = matchTriggerWebsite(tabUrl, settings.triggerWebsites);
          if (!openTab || !matched) {
            delete prunedTriggerTabs[tabIdKey];
            changed = true;
          }
        }

        if (changed) {
          await storageArea.set({ [STORAGE_KEYS.TRIGGER_TAB_IDS]: prunedTriggerTabs });
        }
      } catch {
        // Ignore query failures.
      }
    }

    for (const session of Object.values(runtime.activeSessions)) {
      if (!session || !session.id) {
        continue;
      }

      if (session.status === 'opening') {
        if (now - session.createdAt >= STALE_OPENING_TIMEOUT_MS) {
          await closeSessionTabs(session.id);
        }
        continue;
      }

      if (now >= session.closeAt) {
        await closeSessionTabs(session.id);
      } else {
        scheduleMemoryTimer(session);
        await createFallbackAlarm(session.id, session.closeAt);
      }
    }
  }

  function handleTabCreated(tab) {
    if (!tab || !Number.isInteger(tab.id)) {
      return;
    }
    if (inFlightCreatedIds.has(tab.id)) {
      return;
    }
    const candidateUrl = tab.pendingUrl || tab.url || '';
    return enqueue(() => processTabState(tab.id, candidateUrl, tab, { isLoading: tab.status === 'loading' }));
  }

  function handleTabUpdated(tabId, changeInfo, tab) {
    if (!Number.isInteger(tabId)) {
      return;
    }
    if (inFlightCreatedIds.has(tabId)) {
      return;
    }

    const hasRelevantChange =
      typeof changeInfo?.url === 'string' ||
      changeInfo?.status === 'loading' ||
      changeInfo?.status === 'complete';

    if (!hasRelevantChange) {
      return;
    }

    const candidateUrl = changeInfo?.url || tab?.url || tab?.pendingUrl || '';
    return enqueue(() =>
      processTabState(tabId, candidateUrl, tab, {
        hasUrlUpdate: typeof changeInfo?.url === 'string',
        isLoading: changeInfo?.status === 'loading',
        isComplete: changeInfo?.status === 'complete'
      })
    );
  }

  function handleTabRemoved(tabId) {
    if (!Number.isInteger(tabId)) {
      return;
    }
    if (isOpeningInProgress) {
      removedDuringOpeningIds.add(tabId);
    }

    return enqueue(async () => {
      const runtime = await getRuntimeState(storageArea);
      const patch = {};
      let needsWrite = false;

      if (runtime.triggerTabIds[String(tabId)]) {
        const nextTriggerTabs = { ...runtime.triggerTabIds };
        delete nextTriggerTabs[String(tabId)];
        patch[STORAGE_KEYS.TRIGGER_TAB_IDS] = nextTriggerTabs;
        needsWrite = true;
      }

      const nextSessions = { ...runtime.activeSessions };
      let sessionsChanged = false;
      const emptiedSessionIds = [];

      for (const [sessionId, session] of Object.entries(nextSessions)) {
        if (!session || !Array.isArray(session.createdTabIds)) {
          continue;
        }
        if (session.createdTabIds.includes(tabId)) {
          const remainingIds = session.createdTabIds.filter((id) => id !== tabId);
          nextSessions[sessionId] = { ...session, createdTabIds: remainingIds };
          sessionsChanged = true;
          if (remainingIds.length === 0 && session.status === 'scheduled') {
            emptiedSessionIds.push(sessionId);
          }
        }
      }

      if (sessionsChanged) {
        patch[STORAGE_KEYS.ACTIVE_SESSIONS] = nextSessions;
        needsWrite = true;
      }

      if (needsWrite) {
        await storageArea.set(patch);
      }

      for (const sessionId of emptiedSessionIds) {
        await closeSessionTabs(sessionId);
      }
    });
  }

  function handleAlarm(alarm) {
    if (!alarm?.name || !alarm.name.startsWith(ALARM_PREFIX)) {
      return;
    }
    const sessionId = alarm.name.slice(ALARM_PREFIX.length);
    return enqueue(() => closeSessionTabs(sessionId));
  }

  function registerListeners() {
    if (listenersRegistered) {
      return;
    }
    listenersRegistered = true;

    chromeApi.runtime?.onInstalled?.addListener(() => {
      enqueue(() => reconcileSessions());
    });

    chromeApi.runtime?.onStartup?.addListener(() => {
      enqueue(() => reconcileSessions());
    });

    chromeApi.tabs?.onCreated?.addListener((tab) => {
      handleTabCreated(tab);
    });

    chromeApi.tabs?.onUpdated?.addListener((tabId, changeInfo, tab) => {
      handleTabUpdated(tabId, changeInfo, tab);
    });

    chromeApi.tabs?.onRemoved?.addListener((tabId) => {
      handleTabRemoved(tabId);
    });

    chromeApi.alarms?.onAlarm?.addListener((alarm) => {
      handleAlarm(alarm);
    });
  }

  return {
    registerListeners,
    reconcileSessions: () => enqueue(() => reconcileSessions()),
    handleTabCreated,
    handleTabUpdated,
    handleTabRemoved,
    handleAlarm,
    closeSessionTabs: (sessionId) => enqueue(() => closeSessionTabs(sessionId)),
    flushQueue: () => eventQueue
  };
}

// Auto-initialize only when running inside a real Chrome extension service worker.
if (typeof chrome !== 'undefined' && chrome?.runtime?.id) {
  const controller = createBackgroundController(chrome);
  controller.registerListeners();
  controller.reconcileSessions();
}
