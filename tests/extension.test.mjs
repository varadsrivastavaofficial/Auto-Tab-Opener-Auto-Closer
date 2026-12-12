import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  DEFAULT_DURATION_SECONDS,
  DEFAULT_TRIGGER_WEBSITES,
  addTriggerWebsite,
  addWebsite,
  getRuntimeState,
  getSettings,
  initializeDefaults,
  isLinkedInUrl,
  matchTriggerWebsite,
  normalizeAndValidateUrl,
  normalizeTriggerDomain,
  removeTriggerWebsite,
  removeWebsite,
  resetDurationSeconds,
  setDurationSeconds,
  setEnabled,
  setTheme,
  updateTriggerWebsite,
  updateWebsite
} from '../storage.js';
import { ALARM_PREFIX, createBackgroundController } from '../background.js';

function createFakeClock(startMs = 1_700_000_000_000) {
  let currentMs = startMs;
  let nextTimerId = 1;
  const timers = new Map();

  return {
    now: () => currentMs,
    setTimeout: (fn, delay = 0) => {
      const id = nextTimerId++;
      timers.set(id, { id, fn, runAt: currentMs + Math.max(0, delay) });
      return id;
    },
    clearTimeout: (id) => {
      timers.delete(id);
    },
    advanceBy: async (ms, onFlush) => {
      const target = currentMs + ms;
      while (true) {
        const due = [...timers.values()]
          .filter((t) => t.runAt <= target)
          .sort((a, b) => a.runAt - b.runAt || a.id - b.id);
        if (due.length === 0) {
          break;
        }
        const next = due[0];
        timers.delete(next.id);
        currentMs = next.runAt;
        next.fn();
        if (onFlush) {
          await onFlush();
        }
      }
      currentMs = target;
    },
    clearAllWithoutRunning: () => {
      timers.clear();
    },
    pendingCount: () => timers.size
  };
}

function createMockChrome({ initialTabs = [], hostPermissionsOnly = true } = {}) {
  const store = {};
  const openTabs = new Map();
  let nextTabId = 100;
  for (const tab of initialTabs) {
    openTabs.set(tab.id, { ...tab });
    if (tab.id >= nextTabId) {
      nextTabId = tab.id + 1;
    }
  }

  const alarms = new Map();
  const createdEvents = [];
  const removedTabIds = [];

  const listeners = {
    onInstalled: [],
    onStartup: [],
    onCreated: [],
    onUpdated: [],
    onRemoved: [],
    onAlarm: []
  };

  const redactIfNeeded = (tab) => {
    if (!tab) return undefined;
    if (!hostPermissionsOnly || isLinkedInUrl(tab.url || tab.pendingUrl)) {
      return { ...tab };
    }
    const copy = { ...tab };
    delete copy.url;
    delete copy.pendingUrl;
    return copy;
  };

  const chromeApi = {
    storage: {
      local: {
        async get(keys) {
          if (typeof keys === 'string') {
            return { [keys]: store[keys] };
          }
          if (Array.isArray(keys)) {
            const out = {};
            for (const k of keys) {
              if (k in store) out[k] = structuredClone(store[k]);
            }
            return out;
          }
          return structuredClone(store);
        },
        async set(obj) {
          for (const [k, v] of Object.entries(obj)) {
            store[k] = structuredClone(v);
          }
        }
      }
    },
    tabs: {
      TAB_ID_NONE: -1,
      async create(props) {
        const id = nextTabId++;
        const tab = {
          id,
          windowId: props.windowId ?? 1,
          active: Boolean(props.active),
          url: props.url,
          pendingUrl: props.url,
          status: 'loading'
        };
        openTabs.set(id, tab);
        createdEvents.push({ id, ...props });
        // Simulate Chrome firing onCreated asynchronously during tab creation.
        for (const fn of listeners.onCreated) {
          fn(redactIfNeeded(tab));
        }
        return redactIfNeeded(tab);
      },
      async remove(tabId) {
        if (!openTabs.has(tabId)) {
          throw new Error(`No tab with id: ${tabId}`);
        }
        openTabs.delete(tabId);
        removedTabIds.push(tabId);
        for (const fn of listeners.onRemoved) {
          fn(tabId, { windowId: 1, isWindowClosing: false });
        }
      },
      async query() {
        return [...openTabs.values()].map(redactIfNeeded);
      },
      onCreated: { addListener: (fn) => listeners.onCreated.push(fn) },
      onUpdated: { addListener: (fn) => listeners.onUpdated.push(fn) },
      onRemoved: { addListener: (fn) => listeners.onRemoved.push(fn) }
    },
    alarms: {
      async create(name, info) {
        alarms.set(name, { name, scheduledTime: info.when });
      },
      async clear(name) {
        return alarms.delete(name);
      },
      onAlarm: { addListener: (fn) => listeners.onAlarm.push(fn) }
    },
    runtime: {
      onInstalled: { addListener: (fn) => listeners.onInstalled.push(fn) },
      onStartup: { addListener: (fn) => listeners.onStartup.push(fn) }
    }
  };

  return {
    chromeApi,
    openTabs,
    alarms,
    createdEvents,
    removedTabIds,
    emitTabCreated(tab) {
      openTabs.set(tab.id, { ...tab });
      for (const fn of listeners.onCreated) {
        fn(redactIfNeeded(tab));
      }
    },
    emitTabUpdated(tabId, changeInfo, tabOverride) {
      const existing = openTabs.get(tabId) || { id: tabId, windowId: 1 };
      const updated = { ...existing, ...tabOverride };
      if (changeInfo.url) updated.url = changeInfo.url;
      if (changeInfo.status) updated.status = changeInfo.status;
      openTabs.set(tabId, updated);

      const redactedChange = { ...changeInfo };
      if (hostPermissionsOnly && redactedChange.url && !isLinkedInUrl(redactedChange.url)) {
        delete redactedChange.url;
      }
      for (const fn of listeners.onUpdated) {
        fn(tabId, redactedChange, redactIfNeeded(updated));
      }
    },
    emitTabRemoved(tabId) {
      openTabs.delete(tabId);
      for (const fn of listeners.onRemoved) {
        fn(tabId, { windowId: 1, isWindowClosing: false });
      }
    },
    emitAlarm(name) {
      for (const fn of listeners.onAlarm) {
        fn({ name });
      }
    },
    clearListeners() {
      for (const key of Object.keys(listeners)) {
        listeners[key].length = 0;
      }
    }
  };
}

test('first-time installation initializes defaults cleanly', async () => {
  const { chromeApi } = createMockChrome();
  const defaults = await initializeDefaults(chromeApi.storage.local);
  assert.deepEqual(defaults, {
    enabled: true,
    triggerWebsites: [...DEFAULT_TRIGGER_WEBSITES],
    websites: [],
    durationSeconds: 5,
    theme: 'light'
  });

  const settings = await getSettings(chromeApi.storage.local);
  assert.equal(settings.enabled, true);
  assert.deepEqual(settings.triggerWebsites, ['linkedin.com']);
  assert.deepEqual(settings.websites, []);
  assert.equal(settings.durationSeconds, DEFAULT_DURATION_SECONDS);
});

test('URL validation and CRUD prevent invalid and duplicate URLs', async () => {
  const { chromeApi } = createMockChrome();
  await initializeDefaults(chromeApi.storage.local);

  assert.equal(normalizeAndValidateUrl('').valid, false);
  assert.equal(normalizeAndValidateUrl('javascript:alert(1)').valid, false);
  assert.equal(normalizeAndValidateUrl('ftp://example.com').valid, false);
  assert.equal(normalizeAndValidateUrl('not a domain').valid, false);
  assert.equal(normalizeAndValidateUrl('singleword').valid, false);

  const valid = normalizeAndValidateUrl('example.com/news');
  assert.equal(valid.valid, true);
  assert.equal(valid.url, 'https://example.com/news');

  const r1 = await addWebsite('https://example.com', chromeApi.storage.local);
  assert.equal(r1.ok, true);
  assert.deepEqual(r1.websites, ['https://example.com/']);

  const dup = await addWebsite('https://EXAMPLE.COM/', chromeApi.storage.local);
  assert.equal(dup.ok, false);

  const r2 = await addWebsite('news.ycombinator.com', chromeApi.storage.local);
  assert.equal(r2.ok, true);
  assert.deepEqual(r2.websites, ['https://example.com/', 'https://news.ycombinator.com/']);

  const badEdit = await updateWebsite(1, 'https://example.com', chromeApi.storage.local);
  assert.equal(badEdit.ok, false);

  const goodEdit = await updateWebsite(1, 'https://developer.mozilla.org/en-US/', chromeApi.storage.local);
  assert.equal(goodEdit.ok, true);
  assert.deepEqual(goodEdit.websites, ['https://example.com/', 'https://developer.mozilla.org/en-US/']);

  const rem = await removeWebsite(0, chromeApi.storage.local);
  assert.equal(rem.ok, true);
  assert.deepEqual(rem.websites, ['https://developer.mozilla.org/en-US/']);
});

test('LinkedIn URL detection handles linkedin.com and www.linkedin.com only', () => {
  assert.equal(isLinkedInUrl('https://linkedin.com'), true);
  assert.equal(isLinkedInUrl('https://www.linkedin.com/feed/'), true);
  assert.equal(isLinkedInUrl('http://linkedin.com/in/test'), true);
  assert.equal(isLinkedInUrl('https://notlinkedin.com/'), false);
  assert.equal(isLinkedInUrl('https://linkedin.com.evil.com/'), false);
  assert.equal(isLinkedInUrl('chrome://extensions/'), false);
});

test('opens saved websites in background tabs and closes only created tabs after 5s', async () => {
  const clock = createFakeClock();
  const mock = createMockChrome({
    initialTabs: [{ id: 1, windowId: 1, active: true, url: 'https://google.com/' }]
  });
  await initializeDefaults(mock.chromeApi.storage.local);
  await addWebsite('https://example.com', mock.chromeApi.storage.local);
  await addWebsite('https://wikipedia.org', mock.chromeApi.storage.local);

  const controller = createBackgroundController(mock.chromeApi, clock);
  controller.registerListeners();

  // Open LinkedIn in a new tab (id: 2).
  mock.emitTabCreated({ id: 2, windowId: 1, active: true, pendingUrl: 'https://www.linkedin.com/feed/', url: '' });
  await controller.flushQueue();

  // Created 2 background tabs (active: false), kept LinkedIn tab and pre-existing Google tab untouched.
  assert.equal(mock.createdEvents.length, 2);
  assert.ok(mock.createdEvents.every((e) => e.active === false));
  assert.equal(mock.openTabs.size, 4); // pre-existing(1) + linkedin(2) + 2 created tabs

  // Before 5s, nothing is closed.
  await clock.advanceBy(4900, () => controller.flushQueue());
  assert.equal(mock.openTabs.size, 4);

  // At 5000ms, only the 2 created tabs close; pre-existing(1) and linkedin(2) stay open.
  await clock.advanceBy(100, () => controller.flushQueue());
  assert.equal(mock.openTabs.has(1), true);
  assert.equal(mock.openTabs.has(2), true);
  assert.equal(mock.openTabs.size, 2);
  assert.equal(mock.removedTabIds.length, 2);
});

test('does not re-trigger on refresh, internal SPA navigation, or redirect', async () => {
  const clock = createFakeClock();
  const mock = createMockChrome();
  await initializeDefaults(mock.chromeApi.storage.local);
  await addWebsite('https://example.com', mock.chromeApi.storage.local);

  const controller = createBackgroundController(mock.chromeApi, clock);
  controller.registerListeners();

  // Open linkedin.com -> triggers once
  mock.emitTabCreated({ id: 10, windowId: 1, active: true, pendingUrl: 'https://linkedin.com/' });
  await controller.flushQueue();
  assert.equal(mock.createdEvents.length, 1);

  // Redirect to www.linkedin.com + complete + refresh + SPA navigation -> must NOT trigger again
  mock.emitTabUpdated(10, { status: 'loading', url: 'https://www.linkedin.com/' });
  mock.emitTabUpdated(10, { status: 'complete', url: 'https://www.linkedin.com/feed/' });
  mock.emitTabUpdated(10, { url: 'https://www.linkedin.com/jobs/' });
  await controller.flushQueue();

  await clock.advanceBy(5000, () => controller.flushQueue());
  assert.equal(mock.createdEvents.length, 1);

  // Refresh after session ended -> still must NOT trigger
  mock.emitTabUpdated(10, { status: 'loading' }, { url: 'https://www.linkedin.com/jobs/' });
  mock.emitTabUpdated(10, { status: 'complete' }, { url: 'https://www.linkedin.com/jobs/' });
  await controller.flushQueue();
  assert.equal(mock.createdEvents.length, 1);

  // Navigate away to Google, then back to LinkedIn -> SHOULD trigger again
  mock.emitTabUpdated(10, { status: 'loading', url: 'https://google.com/' }, { url: 'https://google.com/' });
  mock.emitTabUpdated(10, { status: 'complete' }, { url: 'https://google.com/' });
  await controller.flushQueue();
  mock.emitTabUpdated(10, { status: 'loading', url: 'https://www.linkedin.com/' }, { url: 'https://www.linkedin.com/' });
  await controller.flushQueue();
  assert.equal(mock.createdEvents.length, 2);
});

test('handles multiple LinkedIn tabs without duplicate concurrent execution sessions', async () => {
  const clock = createFakeClock();
  const mock = createMockChrome();
  await initializeDefaults(mock.chromeApi.storage.local);
  await addWebsite('https://example.com', mock.chromeApi.storage.local);

  const controller = createBackgroundController(mock.chromeApi, clock);
  controller.registerListeners();

  // Rapidly open two LinkedIn tabs simultaneously
  mock.emitTabCreated({ id: 20, windowId: 1, active: true, pendingUrl: 'https://linkedin.com/' });
  mock.emitTabCreated({ id: 21, windowId: 1, active: true, pendingUrl: 'https://www.linkedin.com/' });
  await controller.flushQueue();

  // Only one session's tabs should be opened
  assert.equal(mock.createdEvents.length, 1);

  await clock.advanceBy(5000, () => controller.flushQueue());
  assert.equal(mock.openTabs.has(20), true);
  assert.equal(mock.openTabs.has(21), true);
  assert.equal(mock.openTabs.size, 2);
});

test('custom timer duration and reset-to-default work properly', async () => {
  const clock = createFakeClock();
  const mock = createMockChrome();
  await initializeDefaults(mock.chromeApi.storage.local);
  await addWebsite('https://example.com', mock.chromeApi.storage.local);

  assert.equal((await setDurationSeconds(0, mock.chromeApi.storage.local)).ok, false);
  assert.equal((await setDurationSeconds('abc', mock.chromeApi.storage.local)).ok, false);

  const setRes = await setDurationSeconds(12, mock.chromeApi.storage.local);
  assert.equal(setRes.ok, true);
  assert.equal(setRes.durationSeconds, 12);

  const controller = createBackgroundController(mock.chromeApi, clock);
  controller.registerListeners();

  mock.emitTabCreated({ id: 30, windowId: 1, active: true, pendingUrl: 'https://www.linkedin.com/' });
  await controller.flushQueue();
  assert.equal(mock.openTabs.size, 2);

  await clock.advanceBy(11900, () => controller.flushQueue());
  assert.equal(mock.openTabs.size, 2);

  await clock.advanceBy(100, () => controller.flushQueue());
  assert.equal(mock.openTabs.size, 1);

  const resetRes = await resetDurationSeconds(mock.chromeApi.storage.local);
  assert.equal(resetRes.durationSeconds, 5);
});

test('disabling automation prevents new executions while letting active sessions finish safely', async () => {
  const clock = createFakeClock();
  const mock = createMockChrome();
  await initializeDefaults(mock.chromeApi.storage.local);
  await addWebsite('https://example.com', mock.chromeApi.storage.local);

  const controller = createBackgroundController(mock.chromeApi, clock);
  controller.registerListeners();

  // Disable before opening LinkedIn
  await setEnabled(false, mock.chromeApi.storage.local);
  mock.emitTabCreated({ id: 40, windowId: 1, active: true, pendingUrl: 'https://www.linkedin.com/' });
  await controller.flushQueue();
  assert.equal(mock.createdEvents.length, 0);

  // Re-enable, trigger, then disable mid-flight -> created tab must STILL auto-close
  await setEnabled(true, mock.chromeApi.storage.local);
  mock.emitTabCreated({ id: 41, windowId: 1, active: true, pendingUrl: 'https://www.linkedin.com/' });
  await controller.flushQueue();
  assert.equal(mock.createdEvents.length, 1);

  await setEnabled(false, mock.chromeApi.storage.local);
  await clock.advanceBy(5000, () => controller.flushQueue());
  assert.equal(mock.removedTabIds.length, 1);
  assert.equal(mock.openTabs.has(41), true);
});

test('handles manual closure of LinkedIn tab or created tabs safely', async () => {
  const clock = createFakeClock();
  const mock = createMockChrome();
  await initializeDefaults(mock.chromeApi.storage.local);
  await addWebsite('https://example.com', mock.chromeApi.storage.local);
  await addWebsite('https://mozilla.org', mock.chromeApi.storage.local);

  const controller = createBackgroundController(mock.chromeApi, clock);
  controller.registerListeners();

  mock.emitTabCreated({ id: 50, windowId: 1, active: true, pendingUrl: 'https://www.linkedin.com/' });
  await controller.flushQueue();
  assert.equal(mock.openTabs.size, 3); // tab 50 + 100 + 101

  // User manually closes LinkedIn tab (50) and one created tab (100) before 5s
  mock.emitTabRemoved(50);
  mock.emitTabRemoved(100);
  await controller.flushQueue();

  // Remaining created tab (101) should still close cleanly at 5s without throwing
  await clock.advanceBy(5000, () => controller.flushQueue());
  assert.equal(mock.openTabs.size, 0);
  const runtime = await getRuntimeState(mock.chromeApi.storage.local);
  assert.deepEqual(runtime.activeSessions, {});
  assert.deepEqual(runtime.triggerTabIds, {});
});

test('recovers reliably from service worker suspension (both before and after timer expiry)', async () => {
  const clock = createFakeClock();
  const mock = createMockChrome();
  await initializeDefaults(mock.chromeApi.storage.local);
  await addWebsite('https://example.com', mock.chromeApi.storage.local);

  // Controller 1 starts session at t=0
  const controller1 = createBackgroundController(mock.chromeApi, clock);
  controller1.registerListeners();
  mock.emitTabCreated({ id: 60, windowId: 1, active: true, pendingUrl: 'https://www.linkedin.com/' });
  await controller1.flushQueue();
  assert.equal(mock.openTabs.size, 2);

  // Simulate service worker suspension at t=2s (memory timers and registered listeners wiped)
  await clock.advanceBy(2000, () => controller1.flushQueue());
  clock.clearAllWithoutRunning();
  mock.clearListeners();
  assert.equal(mock.openTabs.size, 2);

  // Controller 2 wakes up at t=2s and reconciles -> re-arms remaining 3s timer
  const controller2 = createBackgroundController(mock.chromeApi, clock);
  controller2.registerListeners();
  await controller2.reconcileSessions();

  // Refresh on LinkedIn tab after SW wake-up must NOT re-trigger
  mock.emitTabUpdated(60, { status: 'loading' }, { url: 'https://www.linkedin.com/' });
  await controller2.flushQueue();
  assert.equal(mock.createdEvents.length, 1);

  await clock.advanceBy(2900, () => controller2.flushQueue());
  assert.equal(mock.openTabs.size, 2);
  await clock.advanceBy(100, () => controller2.flushQueue());
  assert.equal(mock.openTabs.size, 1);
  assert.equal(mock.openTabs.has(60), true);

  // Now test wake-up AFTER timer expiry (e.g. SW suspended for 7s, then alarm or event wakes SW)
  mock.emitTabCreated({ id: 61, windowId: 1, active: true, pendingUrl: 'https://linkedin.com/' });
  await controller2.flushQueue();
  assert.equal(mock.openTabs.size, 3); // 60, 61, and newly created tab

  clock.clearAllWithoutRunning();
  mock.clearListeners();
  await clock.advanceBy(7000);

  const controller3 = createBackgroundController(mock.chromeApi, clock);
  controller3.registerListeners();
  await controller3.reconcileSessions();
  assert.equal(mock.openTabs.size, 2); // 60 and 61 remain; created tab closed immediately
});

test('fallback alarm closes session if triggered after suspension', async () => {
  const clock = createFakeClock();
  const mock = createMockChrome();
  await initializeDefaults(mock.chromeApi.storage.local);
  await addWebsite('https://example.com', mock.chromeApi.storage.local);

  const controller = createBackgroundController(mock.chromeApi, clock);
  controller.registerListeners();
  mock.emitTabCreated({ id: 70, windowId: 1, active: true, pendingUrl: 'https://www.linkedin.com/' });
  await controller.flushQueue();

  const alarmNames = [...mock.alarms.keys()];
  assert.equal(alarmNames.length, 1);
  assert.ok(alarmNames[0].startsWith(ALARM_PREFIX));

  clock.clearAllWithoutRunning();
  mock.emitAlarm(alarmNames[0]);
  await controller.flushQueue();
  assert.equal(mock.openTabs.size, 1);
  assert.equal(mock.openTabs.has(70), true);
});

test('theme preference persists light and dark modes', async () => {
  const { chromeApi } = createMockChrome();
  await initializeDefaults(chromeApi.storage.local);
  assert.equal((await getSettings(chromeApi.storage.local)).theme, 'light');
  await setTheme('dark', chromeApi.storage.local);
  assert.equal((await getSettings(chromeApi.storage.local)).theme, 'dark');
});

test('supports localhost, IPv4, and multi-site simultaneous opening without race conditions', async () => {
  const clock = createFakeClock();
  const mock = createMockChrome();
  await initializeDefaults(mock.chromeApi.storage.local);

  assert.equal((await addWebsite('http://localhost:3000/dashboard', mock.chromeApi.storage.local)).ok, true);
  assert.equal((await addWebsite('http://127.0.0.1:8080', mock.chromeApi.storage.local)).ok, true);
  assert.equal((await addWebsite('https://news.ycombinator.com', mock.chromeApi.storage.local)).ok, true);
  assert.equal((await addWebsite('https://github.com', mock.chromeApi.storage.local)).ok, true);

  const controller = createBackgroundController(mock.chromeApi, clock);
  controller.registerListeners();

  mock.emitTabCreated({ id: 80, windowId: 1, active: true, pendingUrl: 'https://www.linkedin.com/feed/' });
  await controller.flushQueue();

  assert.equal(mock.createdEvents.length, 4);
  assert.equal(mock.openTabs.size, 5);

  await clock.advanceBy(5000, () => controller.flushQueue());
  assert.equal(mock.openTabs.size, 1);
  assert.equal(mock.openTabs.has(80), true);
  assert.equal(mock.removedTabIds.length, 4);
});

test('manifest.json and all referenced extension assets exist and are valid', () => {
  const rootDir = path.resolve(import.meta.dirname, '..');
  const manifestPath = path.join(rootDir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  assert.equal(manifest.manifest_version, 3);
  assert.ok(manifest.permissions.includes('storage'));
  assert.ok(manifest.permissions.includes('alarms'));
  assert.ok(manifest.permissions.includes('tabs'));
  assert.equal(manifest.background.service_worker, 'background.js');
  assert.equal(manifest.background.type, 'module');
  assert.equal(manifest.action.default_popup, 'popup.html');

  const filesToCheck = [
    manifest.background.service_worker,
    manifest.action.default_popup,
    'popup.css',
    'popup.js',
    'storage.js',
    ...Object.values(manifest.icons),
    ...Object.values(manifest.action.default_icon)
  ];

  for (const relPath of filesToCheck) {
    const absPath = path.join(rootDir, relPath);
    assert.equal(fs.existsSync(absPath), true, `Expected file to exist: ${relPath}`);
  }
});

test('trigger website CRUD normalizes domains, prevents duplicates, and triggers on custom sites', async () => {
  const clock = createFakeClock();
  const mock = createMockChrome({ hostPermissionsOnly: false });
  await initializeDefaults(mock.chromeApi.storage.local);

  assert.equal(normalizeTriggerDomain('https://www.github.com/trending').domain, 'github.com');
  assert.equal(normalizeTriggerDomain('bad domain').valid, false);
  assert.equal(matchTriggerWebsite('https://www.github.com/explore', ['linkedin.com', 'github.com']), 'github.com');

  const dupLinkedIn = await addTriggerWebsite('https://www.linkedin.com/feed', mock.chromeApi.storage.local);
  assert.equal(dupLinkedIn.ok, false);

  const addGh = await addTriggerWebsite('https://www.github.com/issues', mock.chromeApi.storage.local);
  assert.equal(addGh.ok, true);
  assert.deepEqual(addGh.triggerWebsites, ['linkedin.com', 'github.com']);

  const addYt = await addTriggerWebsite('youtube.com', mock.chromeApi.storage.local);
  assert.equal(addYt.ok, true);
  assert.deepEqual(addYt.triggerWebsites, ['linkedin.com', 'github.com', 'youtube.com']);

  const editYt = await updateTriggerWebsite(2, 'https://news.ycombinator.com', mock.chromeApi.storage.local);
  assert.equal(editYt.ok, true);
  assert.deepEqual(editYt.triggerWebsites, ['linkedin.com', 'github.com', 'news.ycombinator.com']);

  const remHn = await removeTriggerWebsite(2, mock.chromeApi.storage.local);
  assert.equal(remHn.ok, true);
  assert.deepEqual(remHn.triggerWebsites, ['linkedin.com', 'github.com']);

  await addWebsite('https://example.com', mock.chromeApi.storage.local);

  const controller = createBackgroundController(mock.chromeApi, clock);
  controller.registerListeners();

  // Visiting github.com triggers automation
  mock.emitTabCreated({ id: 90, windowId: 1, active: true, pendingUrl: 'https://github.com/' });
  await controller.flushQueue();
  assert.equal(mock.createdEvents.length, 1);

  await clock.advanceBy(5000, () => controller.flushQueue());
  assert.equal(mock.openTabs.size, 1);

  // Navigating within github.com does NOT re-trigger
  mock.emitTabUpdated(90, { status: 'loading', url: 'https://github.com/explore' });
  await controller.flushQueue();
  assert.equal(mock.createdEvents.length, 1);

  // Navigating from github.com to linkedin.com in the same tab DOES trigger for linkedin.com
  mock.emitTabUpdated(90, { status: 'loading', url: 'https://www.linkedin.com/feed/' });
  await controller.flushQueue();
  assert.equal(mock.createdEvents.length, 2);

  await clock.advanceBy(5000, () => controller.flushQueue());
  assert.equal(mock.openTabs.size, 1);
});
