/**
 * storage.js
 * Reusable local storage operations, URL/domain validation, and schema defaults
 * for the Auto Tab Opener & Auto-Closer Chrome extension.
 */

export const DEFAULT_DURATION_SECONDS = 5;
export const MIN_DURATION_SECONDS = 1;
export const MAX_DURATION_SECONDS = 600;
export const DEFAULT_TRIGGER_WEBSITES = Object.freeze(['linkedin.com']);

export const STORAGE_KEYS = Object.freeze({
  ENABLED: 'enabled',
  TRIGGER_WEBSITES: 'triggerWebsites',
  WEBSITES: 'websites',
  DURATION_SECONDS: 'durationSeconds',
  THEME: 'theme',
  ACTIVE_SESSIONS: 'activeSessions',
  TRIGGER_TAB_IDS: 'triggerTabIds'
});

export const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  triggerWebsites: [...DEFAULT_TRIGGER_WEBSITES],
  websites: [],
  durationSeconds: DEFAULT_DURATION_SECONDS,
  theme: 'light'
});

// Simple async mutex to serialize read-modify-write operations in the same context.
let storageQueue = Promise.resolve();

/**
 * Serializes asynchronous storage read-modify-write operations to prevent race conditions.
 * @template T
 * @param {() => Promise<T>} task
 * @returns {Promise<T>}
 */
export function withStorageLock(task) {
  const next = storageQueue.then(task, task);
  storageQueue = next.catch(() => {});
  return next;
}

/**
 * Validates and normalizes a user-entered URL.
 * Only http:// and https:// URLs with a valid hostname are accepted.
 * @param {string} rawInput
 * @returns {{ valid: boolean, url?: string, error?: string }}
 */
export function normalizeAndValidateUrl(rawInput) {
  if (typeof rawInput !== 'string') {
    return { valid: false, error: 'Please enter a valid URL.' };
  }

  const trimmed = rawInput.trim();
  if (!trimmed) {
    return { valid: false, error: 'Website URL cannot be empty.' };
  }

  if (/\s/.test(trimmed)) {
    return { valid: false, error: 'URL cannot contain spaces.' };
  }

  const hasScheme = /^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(trimmed);
  const candidate = hasScheme ? trimmed : `https://${trimmed}`;

  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return { valid: false, error: 'Please enter a valid website URL (e.g. https://example.com).' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { valid: false, error: 'Only http:// and https:// URLs are supported.' };
  }

  const host = parsed.hostname.toLowerCase();
  if (!host) {
    return { valid: false, error: 'URL must include a valid domain name.' };
  }

  const isLocalhost = host === 'localhost';
  const isBracketedIpv6 = host.startsWith('[') && host.endsWith(']');
  const hasDotDomain = host.includes('.') && !host.startsWith('.') && !host.endsWith('.') && !host.includes('..');

  if (!isLocalhost && !isBracketedIpv6 && !hasDotDomain) {
    return { valid: false, error: 'Please enter a complete domain name (e.g. example.com).' };
  }

  return { valid: true, url: parsed.href };
}

/**
 * Validates and normalizes a trigger website into a canonical domain (e.g. 'linkedin.com', 'github.com').
 * Strips leading 'www.' so both apex and www. subdomains match automatically.
 * @param {string} rawInput
 * @returns {{ valid: boolean, domain?: string, error?: string }}
 */
export function normalizeTriggerDomain(rawInput) {
  const urlCheck = normalizeAndValidateUrl(rawInput);
  if (!urlCheck.valid) {
    return { valid: false, error: urlCheck.error };
  }

  const parsed = new URL(urlCheck.url);
  const domain = parsed.host.toLowerCase().replace(/^www\./, '');
  if (!domain) {
    return { valid: false, error: 'Please enter a valid trigger domain.' };
  }

  return { valid: true, domain };
}

/**
 * Checks whether a URL matches any configured trigger website domain.
 * Returns the matched normalized trigger domain or null.
 * @param {string | undefined | null} rawUrl
 * @param {string[]} triggerWebsites
 * @returns {string | null}
 */
export function matchTriggerWebsite(rawUrl, triggerWebsites = DEFAULT_TRIGGER_WEBSITES) {
  if (typeof rawUrl !== 'string' || !rawUrl || !Array.isArray(triggerWebsites) || triggerWebsites.length === 0) {
    return null;
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }

  const normalizedHost = parsed.host.toLowerCase().replace(/^www\./, '');
  const normalizedHostname = parsed.hostname.toLowerCase().replace(/^www\./, '');

  for (const trigger of triggerWebsites) {
    if (typeof trigger !== 'string') {
      continue;
    }
    const cleanTrigger = trigger.toLowerCase().replace(/^www\./, '');
    if (cleanTrigger && (cleanTrigger === normalizedHost || cleanTrigger === normalizedHostname)) {
      return cleanTrigger;
    }
  }

  return null;
}

/**
 * Checks whether a URL belongs to linkedin.com or www.linkedin.com.
 * @param {string | undefined | null} rawUrl
 * @returns {boolean}
 */
export function isLinkedInUrl(rawUrl) {
  return matchTriggerWebsite(rawUrl, ['linkedin.com']) !== null;
}

/**
 * Validates and clamps a timer duration in seconds.
 * @param {number | string} value
 * @returns {{ valid: boolean, seconds?: number, error?: string }}
 */
export function validateDurationSeconds(value) {
  const num = typeof value === 'string' ? Number(value.trim()) : Number(value);
  if (!Number.isFinite(num)) {
    return { valid: false, error: 'Duration must be a valid number.' };
  }
  const rounded = Math.round(num * 10) / 10;
  if (rounded < MIN_DURATION_SECONDS || rounded > MAX_DURATION_SECONDS) {
    return {
      valid: false,
      error: `Duration must be between ${MIN_DURATION_SECONDS} and ${MAX_DURATION_SECONDS} seconds.`
    };
  }
  return { valid: true, seconds: rounded };
}

/**
 * Ensures initial defaults exist in chrome.storage.local on first install or upgrade.
 * @param {typeof chrome.storage.local} storageArea
 */
export async function initializeDefaults(storageArea = chrome.storage.local) {
  return withStorageLock(async () => {
    const existing = await storageArea.get([
      STORAGE_KEYS.ENABLED,
      STORAGE_KEYS.TRIGGER_WEBSITES,
      STORAGE_KEYS.WEBSITES,
      STORAGE_KEYS.DURATION_SECONDS,
      STORAGE_KEYS.THEME,
      STORAGE_KEYS.ACTIVE_SESSIONS,
      STORAGE_KEYS.TRIGGER_TAB_IDS
    ]);

    const patch = {};
    if (typeof existing[STORAGE_KEYS.ENABLED] !== 'boolean') {
      patch[STORAGE_KEYS.ENABLED] = DEFAULT_SETTINGS.enabled;
    }
    if (!Array.isArray(existing[STORAGE_KEYS.TRIGGER_WEBSITES])) {
      patch[STORAGE_KEYS.TRIGGER_WEBSITES] = [...DEFAULT_TRIGGER_WEBSITES];
    }
    if (!Array.isArray(existing[STORAGE_KEYS.WEBSITES])) {
      patch[STORAGE_KEYS.WEBSITES] = [...DEFAULT_SETTINGS.websites];
    }
    if (typeof existing[STORAGE_KEYS.DURATION_SECONDS] !== 'number' || !Number.isFinite(existing[STORAGE_KEYS.DURATION_SECONDS])) {
      patch[STORAGE_KEYS.DURATION_SECONDS] = DEFAULT_SETTINGS.durationSeconds;
    }
    if (existing[STORAGE_KEYS.THEME] !== 'light' && existing[STORAGE_KEYS.THEME] !== 'dark') {
      patch[STORAGE_KEYS.THEME] = DEFAULT_SETTINGS.theme;
    }
    if (!existing[STORAGE_KEYS.ACTIVE_SESSIONS] || typeof existing[STORAGE_KEYS.ACTIVE_SESSIONS] !== 'object') {
      patch[STORAGE_KEYS.ACTIVE_SESSIONS] = {};
    }
    if (!existing[STORAGE_KEYS.TRIGGER_TAB_IDS] || typeof existing[STORAGE_KEYS.TRIGGER_TAB_IDS] !== 'object') {
      patch[STORAGE_KEYS.TRIGGER_TAB_IDS] = {};
    }

    if (Object.keys(patch).length > 0) {
      await storageArea.set(patch);
    }

    return {
      enabled: patch[STORAGE_KEYS.ENABLED] ?? existing[STORAGE_KEYS.ENABLED],
      triggerWebsites: patch[STORAGE_KEYS.TRIGGER_WEBSITES] ?? existing[STORAGE_KEYS.TRIGGER_WEBSITES],
      websites: patch[STORAGE_KEYS.WEBSITES] ?? existing[STORAGE_KEYS.WEBSITES],
      durationSeconds: patch[STORAGE_KEYS.DURATION_SECONDS] ?? existing[STORAGE_KEYS.DURATION_SECONDS],
      theme: patch[STORAGE_KEYS.THEME] ?? existing[STORAGE_KEYS.THEME]
    };
  });
}

/**
 * Reads user-facing settings from chrome.storage.local.
 * @param {typeof chrome.storage.local} storageArea
 */
export async function getSettings(storageArea = chrome.storage.local) {
  const data = await storageArea.get([
    STORAGE_KEYS.ENABLED,
    STORAGE_KEYS.TRIGGER_WEBSITES,
    STORAGE_KEYS.WEBSITES,
    STORAGE_KEYS.DURATION_SECONDS,
    STORAGE_KEYS.THEME
  ]);

  const rawDuration = data[STORAGE_KEYS.DURATION_SECONDS];
  const durationCheck = validateDurationSeconds(rawDuration);

  return {
    enabled: typeof data[STORAGE_KEYS.ENABLED] === 'boolean' ? data[STORAGE_KEYS.ENABLED] : DEFAULT_SETTINGS.enabled,
    triggerWebsites: Array.isArray(data[STORAGE_KEYS.TRIGGER_WEBSITES])
      ? data[STORAGE_KEYS.TRIGGER_WEBSITES].filter((item) => typeof item === 'string')
      : [...DEFAULT_TRIGGER_WEBSITES],
    websites: Array.isArray(data[STORAGE_KEYS.WEBSITES])
      ? data[STORAGE_KEYS.WEBSITES].filter((item) => typeof item === 'string')
      : [...DEFAULT_SETTINGS.websites],
    durationSeconds: durationCheck.valid ? durationCheck.seconds : DEFAULT_DURATION_SECONDS,
    theme: data[STORAGE_KEYS.THEME] === 'dark' ? 'dark' : 'light'
  };
}

/**
 * Updates the automation enabled flag.
 * @param {boolean} enabled
 * @param {typeof chrome.storage.local} storageArea
 */
export async function setEnabled(enabled, storageArea = chrome.storage.local) {
  return withStorageLock(async () => {
    const value = Boolean(enabled);
    await storageArea.set({ [STORAGE_KEYS.ENABLED]: value });
    return value;
  });
}

/**
 * Updates the popup theme ('light' or 'dark').
 * @param {'light' | 'dark'} theme
 * @param {typeof chrome.storage.local} storageArea
 */
export async function setTheme(theme, storageArea = chrome.storage.local) {
  return withStorageLock(async () => {
    const value = theme === 'dark' ? 'dark' : 'light';
    await storageArea.set({ [STORAGE_KEYS.THEME]: value });
    return value;
  });
}

/**
 * Saves a validated custom duration in seconds.
 * @param {number | string} seconds
 * @param {typeof chrome.storage.local} storageArea
 */
export async function setDurationSeconds(seconds, storageArea = chrome.storage.local) {
  const validation = validateDurationSeconds(seconds);
  if (!validation.valid) {
    return { ok: false, error: validation.error };
  }

  return withStorageLock(async () => {
    await storageArea.set({ [STORAGE_KEYS.DURATION_SECONDS]: validation.seconds });
    return { ok: true, durationSeconds: validation.seconds };
  });
}

/**
 * Resets the timer duration to the default (5 seconds).
 * @param {typeof chrome.storage.local} storageArea
 */
export async function resetDurationSeconds(storageArea = chrome.storage.local) {
  return withStorageLock(async () => {
    await storageArea.set({ [STORAGE_KEYS.DURATION_SECONDS]: DEFAULT_DURATION_SECONDS });
    return { ok: true, durationSeconds: DEFAULT_DURATION_SECONDS };
  });
}

/**
 * Adds a validated, non-duplicate trigger domain to storage.
 * @param {string} rawInput
 * @param {typeof chrome.storage.local} storageArea
 */
export async function addTriggerWebsite(rawInput, storageArea = chrome.storage.local) {
  const validation = normalizeTriggerDomain(rawInput);
  if (!validation.valid) {
    return { ok: false, error: validation.error };
  }

  return withStorageLock(async () => {
    const { triggerWebsites } = await getSettings(storageArea);
    if (triggerWebsites.includes(validation.domain)) {
      return { ok: false, error: 'This trigger website is already in your list.' };
    }

    const updated = [...triggerWebsites, validation.domain];
    await storageArea.set({ [STORAGE_KEYS.TRIGGER_WEBSITES]: updated });
    return { ok: true, domain: validation.domain, triggerWebsites: updated };
  });
}

/**
 * Updates an existing trigger website domain at the specified index.
 * @param {number} index
 * @param {string} rawInput
 * @param {typeof chrome.storage.local} storageArea
 */
export async function updateTriggerWebsite(index, rawInput, storageArea = chrome.storage.local) {
  const validation = normalizeTriggerDomain(rawInput);
  if (!validation.valid) {
    return { ok: false, error: validation.error };
  }

  return withStorageLock(async () => {
    const { triggerWebsites } = await getSettings(storageArea);
    if (!Number.isInteger(index) || index < 0 || index >= triggerWebsites.length) {
      return { ok: false, error: 'Trigger website entry not found.' };
    }

    const duplicateIndex = triggerWebsites.indexOf(validation.domain);
    if (duplicateIndex !== -1 && duplicateIndex !== index) {
      return { ok: false, error: 'Another entry already uses this trigger website.' };
    }

    const updated = [...triggerWebsites];
    updated[index] = validation.domain;
    await storageArea.set({ [STORAGE_KEYS.TRIGGER_WEBSITES]: updated });
    return { ok: true, domain: validation.domain, triggerWebsites: updated };
  });
}

/**
 * Removes a trigger website domain at the specified index.
 * @param {number} index
 * @param {typeof chrome.storage.local} storageArea
 */
export async function removeTriggerWebsite(index, storageArea = chrome.storage.local) {
  return withStorageLock(async () => {
    const { triggerWebsites } = await getSettings(storageArea);
    if (!Number.isInteger(index) || index < 0 || index >= triggerWebsites.length) {
      return { ok: false, error: 'Trigger website entry not found.' };
    }

    const updated = triggerWebsites.filter((_, i) => i !== index);
    await storageArea.set({ [STORAGE_KEYS.TRIGGER_WEBSITES]: updated });
    return { ok: true, triggerWebsites: updated };
  });
}

/**
 * Adds a validated, non-duplicate website URL to storage.
 * @param {string} rawUrl
 * @param {typeof chrome.storage.local} storageArea
 */
export async function addWebsite(rawUrl, storageArea = chrome.storage.local) {
  const validation = normalizeAndValidateUrl(rawUrl);
  if (!validation.valid) {
    return { ok: false, error: validation.error };
  }

  return withStorageLock(async () => {
    const { websites } = await getSettings(storageArea);
    if (websites.includes(validation.url)) {
      return { ok: false, error: 'This website is already in your list.' };
    }

    const updated = [...websites, validation.url];
    await storageArea.set({ [STORAGE_KEYS.WEBSITES]: updated });
    return { ok: true, url: validation.url, websites: updated };
  });
}

/**
 * Updates an existing website URL at the specified index, preventing invalid or duplicate URLs.
 * @param {number} index
 * @param {string} rawUrl
 * @param {typeof chrome.storage.local} storageArea
 */
export async function updateWebsite(index, rawUrl, storageArea = chrome.storage.local) {
  const validation = normalizeAndValidateUrl(rawUrl);
  if (!validation.valid) {
    return { ok: false, error: validation.error };
  }

  return withStorageLock(async () => {
    const { websites } = await getSettings(storageArea);
    if (!Number.isInteger(index) || index < 0 || index >= websites.length) {
      return { ok: false, error: 'Website entry not found.' };
    }

    const duplicateIndex = websites.indexOf(validation.url);
    if (duplicateIndex !== -1 && duplicateIndex !== index) {
      return { ok: false, error: 'Another entry already uses this URL.' };
    }

    const updated = [...websites];
    updated[index] = validation.url;
    await storageArea.set({ [STORAGE_KEYS.WEBSITES]: updated });
    return { ok: true, url: validation.url, websites: updated };
  });
}

/**
 * Removes a website URL at the specified index.
 * @param {number} index
 * @param {typeof chrome.storage.local} storageArea
 */
export async function removeWebsite(index, storageArea = chrome.storage.local) {
  return withStorageLock(async () => {
    const { websites } = await getSettings(storageArea);
    if (!Number.isInteger(index) || index < 0 || index >= websites.length) {
      return { ok: false, error: 'Website entry not found.' };
    }

    const updated = websites.filter((_, i) => i !== index);
    await storageArea.set({ [STORAGE_KEYS.WEBSITES]: updated });
    return { ok: true, websites: updated };
  });
}

/**
 * Reads runtime session and tab tracking state.
 * @param {typeof chrome.storage.local} storageArea
 */
export async function getRuntimeState(storageArea = chrome.storage.local) {
  const data = await storageArea.get([
    STORAGE_KEYS.ACTIVE_SESSIONS,
    STORAGE_KEYS.TRIGGER_TAB_IDS
  ]);

  return {
    activeSessions:
      data[STORAGE_KEYS.ACTIVE_SESSIONS] && typeof data[STORAGE_KEYS.ACTIVE_SESSIONS] === 'object'
        ? data[STORAGE_KEYS.ACTIVE_SESSIONS]
        : {},
    triggerTabIds:
      data[STORAGE_KEYS.TRIGGER_TAB_IDS] && typeof data[STORAGE_KEYS.TRIGGER_TAB_IDS] === 'object'
        ? data[STORAGE_KEYS.TRIGGER_TAB_IDS]
        : {}
  };
}
