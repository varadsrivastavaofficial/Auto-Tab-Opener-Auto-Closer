# Auto Tab Opener & Auto-Closer

A lightweight **Google Chrome / Brave Extension (Manifest V3)** built with HTML, CSS, and Vanilla JavaScript. Whenever you open or navigate to any configured trigger website (default: `linkedin.com`), it automatically opens your saved websites in background tabs, keeps your active tab open, and automatically closes only the extension-created tabs after a configurable timer (5 seconds by default).

## Why This Exists

Paid cron-job and URL-pinging services can be expensive and unreliable—especially when you just need a simple way to wake up free-tier backends, trigger webhook/keep-alive endpoints, or ping status URLs. This extension turns your normal browsing habits (like opening LinkedIn or GitHub) into a **free, reliable, local alternative**: it silently loads your target URLs in background tabs for a few seconds and cleans them up automatically, with no subscriptions, rate limits, or third-party servers.

## Features

- **Custom Trigger Websites:** Pre-configured with `linkedin.com` (matches both `linkedin.com` and `www.linkedin.com`). Add, edit, or remove any trigger domain (e.g., `github.com`, `youtube.com`, `x.com`) directly from the popup.
- **Smart Navigation Detection:** Ignores page refreshes, internal SPA navigation, tab switching, and concurrent trigger tabs during an active session.
- **Safe Tab Management:** Opens saved URLs in background tabs (`active: false`), never closes your trigger tab or pre-existing tabs, and handles manual closure of either the trigger tab or background tabs safely.
- **Service Worker Resilience:** Active sessions (`createdTabIds`, `closeAt`) and trigger tab IDs are persisted in `chrome.storage.local` and reconciled on service worker startup/wake-up alongside a `chrome.alarms` safety net.
- **Website Management:** Add, inline-edit, and remove target URLs with automatic `https://` normalization, URL validation, and duplicate prevention.
- **Custom Auto-Close Timer:** Set any duration from `1` to `600` seconds (default `5` seconds) with a one-click reset.
- **Modern UI & Themes:** Minimalist card layout with Light and Dark mode, automation toggle switch, and live status indicator (`Automation Active`, `Automation Paused`, or live countdown).

## Privacy & Permissions

- Uses only `storage`, `alarms`, and `tabs` permissions.
- All settings and state remain locally in `chrome.storage.local`.
- Zero external network requests, analytics, or browsing history collection.

## Project Structure

```text
├── manifest.json           # Manifest V3 configuration and permissions
├── background.js           # Service worker for trigger detection, tab opening, & timers
├── storage.js              # Local storage CRUD, URL/domain validation, and defaults
├── popup.html              # Extension popup markup
├── popup.css               # Minimalist light/dark theme styling
├── popup.js                # Popup controller for triggers, websites, timer, theme, & status
├── icons/                  # Extension icons (16, 32, 48, 128px)
├── tests/
│   └── extension.test.mjs  # Automated unit & integration tests (Node.js built-in test runner)
├── package.json            # Module config and test script (zero external dependencies)
├── .gitignore
├── LICENSE                 # MIT License
└── README.md
```

## Installation (Developer Mode)

1. Clone or download this repository.
2. Open **Chrome** (`chrome://extensions`) or **Brave** (`brave://extensions`).
3. Enable **Developer mode** (toggle in the top-right corner).
4. Click **Load unpacked** and select the project folder.
5. (Optional) Pin **Auto Tab Opener & Auto-Closer** from the Extensions toolbar menu.

## Usage

1. Click the extension icon in your browser toolbar.
2. Under **Trigger Websites**, `linkedin.com` is configured by default. Add any other domains that should trigger the automation (e.g., `github.com`).
3. Under **Saved Websites**, add the URLs you want to auto-open in background tabs (e.g., `https://example.com`).
4. Adjust the **Auto-Close Timer** (default `5` seconds) and click **Save**, or click **Reset** to restore `5` seconds.
5. Visit any configured trigger website in a new tab — your saved sites open in background tabs and close automatically after the timer expires.

## Running Tests

Requires Node.js 18+ (zero external dependencies):

```bash
npm test
```

Or directly:

```bash
node --test tests/extension.test.mjs
```

## License

[MIT](LICENSE)
