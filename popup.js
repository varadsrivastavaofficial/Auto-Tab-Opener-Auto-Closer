import {
  DEFAULT_DURATION_SECONDS,
  STORAGE_KEYS,
  addTriggerWebsite,
  addWebsite,
  getRuntimeState,
  getSettings,
  initializeDefaults,
  removeTriggerWebsite,
  removeWebsite,
  resetDurationSeconds,
  setDurationSeconds,
  setEnabled,
  setTheme,
  updateTriggerWebsite,
  updateWebsite
} from './storage.js';

const elements = {
  root: document.documentElement,
  statusPill: document.getElementById('statusPill'),
  statusLabel: document.getElementById('statusLabel'),
  themeToggle: document.getElementById('themeToggle'),
  automationToggle: document.getElementById('automationToggle'),
  triggerCount: document.getElementById('triggerCount'),
  addTriggerForm: document.getElementById('addTriggerForm'),
  triggerInput: document.getElementById('triggerInput'),
  triggerFeedback: document.getElementById('triggerFeedback'),
  triggerList: document.getElementById('triggerList'),
  triggerEmptyState: document.getElementById('triggerEmptyState'),
  websiteCount: document.getElementById('websiteCount'),
  addWebsiteForm: document.getElementById('addWebsiteForm'),
  websiteInput: document.getElementById('websiteInput'),
  websiteFeedback: document.getElementById('websiteFeedback'),
  websiteList: document.getElementById('websiteList'),
  emptyState: document.getElementById('emptyState'),
  timerForm: document.getElementById('timerForm'),
  durationInput: document.getElementById('durationInput'),
  resetTimerBtn: document.getElementById('resetTimerBtn'),
  timerFeedback: document.getElementById('timerFeedback')
};

const state = {
  enabled: true,
  triggerWebsites: [],
  websites: [],
  durationSeconds: DEFAULT_DURATION_SECONDS,
  theme: 'light',
  activeSessions: {},
  editingTriggerIndex: null,
  editingWebsiteIndex: null
};

let countdownIntervalId = null;
const feedbackTimers = new Map();

function showFeedback(el, message, type) {
  el.textContent = message;
  el.classList.remove('is-error', 'is-success');
  if (!message) {
    return;
  }
  el.classList.add(type === 'error' ? 'is-error' : 'is-success');
}

function showTimedFeedback(el, message, type, key) {
  if (feedbackTimers.has(key)) {
    clearTimeout(feedbackTimers.get(key));
  }

  showFeedback(el, message, type);

  if (type === 'success') {
    const id = setTimeout(() => {
      showFeedback(el, '', 'success');
      feedbackTimers.delete(key);
    }, 2500);
    feedbackTimers.set(key, id);
  }
}

function applyTheme(theme) {
  const normalized = theme === 'dark' ? 'dark' : 'light';
  state.theme = normalized;
  elements.root.dataset.theme = normalized;
  elements.themeToggle.setAttribute(
    'aria-label',
    normalized === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'
  );
}

function formatHost(rawUrl) {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./, '');
  } catch {
    return rawUrl;
  }
}

function createSvgIcon(paths, className = '') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  if (className) {
    svg.setAttribute('class', className);
  }
  for (const d of paths) {
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', d);
    svg.appendChild(path);
  }
  return svg;
}

function renderStatus() {
  const activeList = Object.values(state.activeSessions || {}).filter(
    (s) => s && (s.status === 'opening' || s.status === 'scheduled')
  );

  if (activeList.length > 0) {
    const session = activeList[0];
    const remainingMs = Math.max(0, (session.closeAt || Date.now()) - Date.now());
    const remainingSec = Math.ceil(remainingMs / 1000);
    elements.statusPill.dataset.state = 'running';
    elements.statusLabel.textContent =
      session.status === 'opening'
        ? 'Opening tabs...'
        : `Closing in ${remainingSec}s`;

    if (!countdownIntervalId) {
      countdownIntervalId = setInterval(renderStatus, 250);
    }
    return;
  }

  if (countdownIntervalId) {
    clearInterval(countdownIntervalId);
    countdownIntervalId = null;
  }

  if (state.enabled) {
    elements.statusPill.dataset.state = 'active';
    elements.statusLabel.textContent = 'Automation Active';
  } else {
    elements.statusPill.dataset.state = 'paused';
    elements.statusLabel.textContent = 'Automation Paused';
  }
}

/**
 * Shared list renderer for both Trigger Websites and Saved Websites sections.
 */
function renderEditableList({
  items,
  listEl,
  countEl,
  emptyEl,
  feedbackEl,
  feedbackKey,
  editingIndexKey,
  inputType,
  iconPaths,
  getPrimaryText,
  getSecondaryText,
  onUpdate,
  onRemove,
  onRender
}) {
  countEl.textContent = String(items.length);
  listEl.replaceChildren();

  if (items.length === 0) {
    emptyEl.hidden = false;
    return;
  }

  emptyEl.hidden = true;

  items.forEach((itemValue, index) => {
    const li = document.createElement('li');
    li.className = 'website-item';

    if (state[editingIndexKey] === index) {
      const editRow = document.createElement('div');
      editRow.className = 'edit-row';

      const editInput = document.createElement('input');
      editInput.type = inputType;
      editInput.className = 'input edit-input';
      editInput.value = itemValue;
      editInput.setAttribute('aria-label', 'Edit entry');

      const saveBtn = document.createElement('button');
      saveBtn.type = 'button';
      saveBtn.className = 'action-btn save';
      saveBtn.title = 'Save';
      saveBtn.setAttribute('aria-label', 'Save');
      saveBtn.appendChild(createSvgIcon(['M20 6 9 17l-5-5']));

      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'action-btn';
      cancelBtn.title = 'Cancel editing';
      cancelBtn.setAttribute('aria-label', 'Cancel editing');
      cancelBtn.appendChild(createSvgIcon(['M18 6 6 18', 'M6 6l12 12']));

      const commitEdit = async () => {
        const result = await onUpdate(index, editInput.value);
        if (!result.ok) {
          showTimedFeedback(feedbackEl, result.error, 'error', feedbackKey);
          editInput.focus();
          return;
        }
        state[editingIndexKey] = null;
        showTimedFeedback(feedbackEl, 'Updated.', 'success', feedbackKey);
        onRender();
      };

      const cancelEdit = () => {
        state[editingIndexKey] = null;
        showFeedback(feedbackEl, '', 'success');
        onRender();
      };

      saveBtn.addEventListener('click', commitEdit);
      cancelBtn.addEventListener('click', cancelEdit);
      editInput.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          commitEdit();
        } else if (event.key === 'Escape') {
          event.preventDefault();
          cancelEdit();
        }
      });

      editRow.append(editInput, saveBtn, cancelBtn);
      li.appendChild(editRow);
      listEl.appendChild(li);
      queueMicrotask(() => {
        editInput.focus();
        editInput.select();
      });
      return;
    }

    const meta = document.createElement('div');
    meta.className = 'website-meta';

    const iconSvg = createSvgIcon(iconPaths, 'site-globe');
    const textWrap = document.createElement('div');
    textWrap.className = 'site-text';

    const primarySpan = document.createElement('span');
    primarySpan.className = 'site-host';
    primarySpan.textContent = getPrimaryText(itemValue);
    primarySpan.title = itemValue;

    textWrap.appendChild(primarySpan);

    const secondaryText = getSecondaryText ? getSecondaryText(itemValue) : '';
    if (secondaryText) {
      const secondarySpan = document.createElement('span');
      secondarySpan.className = 'site-url';
      secondarySpan.textContent = secondaryText;
      secondarySpan.title = itemValue;
      textWrap.appendChild(secondarySpan);
    }

    meta.append(iconSvg, textWrap);

    const actions = document.createElement('div');
    actions.className = 'item-actions';

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'action-btn';
    editBtn.title = 'Edit';
    editBtn.setAttribute('aria-label', `Edit ${itemValue}`);
    editBtn.appendChild(
      createSvgIcon([
        'M12 20h9',
        'M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z'
      ])
    );
    editBtn.addEventListener('click', () => {
      state[editingIndexKey] = index;
      showFeedback(feedbackEl, '', 'success');
      onRender();
    });

    const deleteBtn = document.createElement('button');
    deleteBtn.type = 'button';
    deleteBtn.className = 'action-btn delete';
    deleteBtn.title = 'Remove';
    deleteBtn.setAttribute('aria-label', `Remove ${itemValue}`);
    deleteBtn.appendChild(
      createSvgIcon([
        'M3 6h18',
        'M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6',
        'M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2'
      ])
    );
    deleteBtn.addEventListener('click', async () => {
      const result = await onRemove(index);
      if (!result.ok) {
        showTimedFeedback(feedbackEl, result.error, 'error', feedbackKey);
        return;
      }
      if (state[editingIndexKey] !== null) {
        if (state[editingIndexKey] === index) {
          state[editingIndexKey] = null;
        } else if (state[editingIndexKey] > index) {
          state[editingIndexKey] -= 1;
        }
      }
      showTimedFeedback(feedbackEl, 'Removed.', 'success', feedbackKey);
      onRender();
    });

    actions.append(editBtn, deleteBtn);
    li.append(meta, actions);
    listEl.appendChild(li);
  });
}

function renderTriggers() {
  renderEditableList({
    items: state.triggerWebsites,
    listEl: elements.triggerList,
    countEl: elements.triggerCount,
    emptyEl: elements.triggerEmptyState,
    feedbackEl: elements.triggerFeedback,
    feedbackKey: 'trigger',
    editingIndexKey: 'editingTriggerIndex',
    inputType: 'text',
    iconPaths: ['M13 2 3 14h9l-1 8 10-12h-9l1-8z'],
    getPrimaryText: (domain) => domain,
    getSecondaryText: (domain) => `Matches ${domain} & www.${domain}`,
    onUpdate: async (index, value) => {
      const res = await updateTriggerWebsite(index, value);
      if (res.ok) state.triggerWebsites = res.triggerWebsites;
      return res;
    },
    onRemove: async (index) => {
      const res = await removeTriggerWebsite(index);
      if (res.ok) state.triggerWebsites = res.triggerWebsites;
      return res;
    },
    onRender: renderTriggers
  });
}

function renderWebsites() {
  renderEditableList({
    items: state.websites,
    listEl: elements.websiteList,
    countEl: elements.websiteCount,
    emptyEl: elements.emptyState,
    feedbackEl: elements.websiteFeedback,
    feedbackKey: 'website',
    editingIndexKey: 'editingWebsiteIndex',
    inputType: 'url',
    iconPaths: [
      'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20z',
      'M2 12h20',
      'M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z'
    ],
    getPrimaryText: formatHost,
    getSecondaryText: (url) => url,
    onUpdate: async (index, value) => {
      const res = await updateWebsite(index, value);
      if (res.ok) state.websites = res.websites;
      return res;
    },
    onRemove: async (index) => {
      const res = await removeWebsite(index);
      if (res.ok) state.websites = res.websites;
      return res;
    },
    onRender: renderWebsites
  });
}

function renderTimer() {
  elements.durationInput.value = String(state.durationSeconds);
  elements.resetTimerBtn.disabled = state.durationSeconds === DEFAULT_DURATION_SECONDS;
}

function bindEvents() {
  elements.automationToggle.addEventListener('change', async (event) => {
    const nextEnabled = Boolean(event.target.checked);
    state.enabled = await setEnabled(nextEnabled);
    renderStatus();
  });

  elements.themeToggle.addEventListener('click', async () => {
    const nextTheme = state.theme === 'dark' ? 'light' : 'dark';
    applyTheme(nextTheme);
    await setTheme(nextTheme);
  });

  elements.addTriggerForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const result = await addTriggerWebsite(elements.triggerInput.value);
    if (!result.ok) {
      showTimedFeedback(elements.triggerFeedback, result.error, 'error', 'trigger');
      elements.triggerInput.focus();
      return;
    }

    state.triggerWebsites = result.triggerWebsites;
    state.editingTriggerIndex = null;
    elements.triggerInput.value = '';
    showTimedFeedback(elements.triggerFeedback, 'Trigger website added.', 'success', 'trigger');
    renderTriggers();
  });

  elements.addWebsiteForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const result = await addWebsite(elements.websiteInput.value);
    if (!result.ok) {
      showTimedFeedback(elements.websiteFeedback, result.error, 'error', 'website');
      elements.websiteInput.focus();
      return;
    }

    state.websites = result.websites;
    state.editingWebsiteIndex = null;
    elements.websiteInput.value = '';
    showTimedFeedback(elements.websiteFeedback, 'Website added.', 'success', 'website');
    renderWebsites();
  });

  elements.timerForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const result = await setDurationSeconds(elements.durationInput.value);
    if (!result.ok) {
      showTimedFeedback(elements.timerFeedback, result.error, 'error', 'timer');
      elements.durationInput.focus();
      return;
    }

    state.durationSeconds = result.durationSeconds;
    renderTimer();
    showTimedFeedback(
      elements.timerFeedback,
      `Timer saved (${result.durationSeconds}s).`,
      'success',
      'timer'
    );
  });

  elements.resetTimerBtn.addEventListener('click', async () => {
    const result = await resetDurationSeconds();
    state.durationSeconds = result.durationSeconds;
    renderTimer();
    showTimedFeedback(
      elements.timerFeedback,
      `Timer reset to ${DEFAULT_DURATION_SECONDS}s.`,
      'success',
      'timer'
    );
  });

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local') {
      return;
    }
    if (changes[STORAGE_KEYS.ENABLED]) {
      state.enabled = Boolean(changes[STORAGE_KEYS.ENABLED].newValue);
      elements.automationToggle.checked = state.enabled;
      renderStatus();
    }
    if (changes[STORAGE_KEYS.TRIGGER_WEBSITES]) {
      state.triggerWebsites = Array.isArray(changes[STORAGE_KEYS.TRIGGER_WEBSITES].newValue)
        ? changes[STORAGE_KEYS.TRIGGER_WEBSITES].newValue
        : [];
      renderTriggers();
    }
    if (changes[STORAGE_KEYS.WEBSITES]) {
      state.websites = Array.isArray(changes[STORAGE_KEYS.WEBSITES].newValue)
        ? changes[STORAGE_KEYS.WEBSITES].newValue
        : [];
      renderWebsites();
    }
    if (changes[STORAGE_KEYS.DURATION_SECONDS]) {
      state.durationSeconds = changes[STORAGE_KEYS.DURATION_SECONDS].newValue ?? DEFAULT_DURATION_SECONDS;
      renderTimer();
    }
    if (changes[STORAGE_KEYS.THEME]) {
      applyTheme(changes[STORAGE_KEYS.THEME].newValue);
    }
    if (changes[STORAGE_KEYS.ACTIVE_SESSIONS]) {
      state.activeSessions = changes[STORAGE_KEYS.ACTIVE_SESSIONS].newValue || {};
      renderStatus();
    }
  });
}

async function init() {
  await initializeDefaults();
  const [settings, runtime] = await Promise.all([getSettings(), getRuntimeState()]);

  state.enabled = settings.enabled;
  state.triggerWebsites = settings.triggerWebsites;
  state.websites = settings.websites;
  state.durationSeconds = settings.durationSeconds;
  state.activeSessions = runtime.activeSessions;

  applyTheme(settings.theme);
  elements.automationToggle.checked = state.enabled;

  renderStatus();
  renderTriggers();
  renderWebsites();
  renderTimer();
  bindEvents();
}

init();
