# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm run build      # produce videl-extension.zip and videl-yandex-extension.zip
npm run server     # start the local API on http://localhost:8787
node --check <file> # syntax-check any JS file before shipping
```

There are no tests and no linter configured. After every edit to `extension/content.js` run `node --check extension/content.js` before building.

After editing `extension/content.js` always mirror it to `extension-yandex/content.js`:
```bash
cp extension/content.js extension-yandex/content.js
```
Then rebuild with `npm run build`. Both steps are required — the Yandex build overrides everything except `content.js`.

To reload the extension during development load `extension/` as an unpacked extension in Chrome (`chrome://extensions` → "Load unpacked"), then click the reload icon after each build.

## Architecture

### Two browser targets, one content script

```
extension/          ← Chrome source (canonical)
  manifest.json     uses chrome.identity / identity.email for Google profile
  background.js     service worker: session management, API calls
  content.js        injected into every youtube.com page
  popup.{html,js}   extension popup: shows session, API URL setting

extension-yandex/   ← Yandex Browser overrides
  manifest.json     no identity permission; anonymous UUID-based identity
  background.js     same message protocol, but uses local UUID instead of Google profile
  popup.{html,js}   Yandex-specific UI strings
  content.js        ← ALWAYS COPIED FROM extension/content.js by build script

scripts/build.mjs   stages extension/ then overlays yandex overrides, zips both
server.js           standalone Node.js HTTP API (no framework); stores data in data/views.json
```

The key asymmetry: Chrome build authenticates via `chrome.identity.getProfileUserInfo` (real Google account); Yandex build generates a random UUID stored in `chrome.storage.local`. The message protocol (`VIDEL_*`) between content script and background is identical in both.

### Message flow

`content.js` never calls the API directly. All network happens in `background.js`:

```
content.js  →  chrome.runtime.sendMessage(VIDEL_*)  →  background.js  →  fetch(API)
```

Messages: `VIDEL_GET_SESSION`, `VIDEL_LOGIN`, `VIDEL_LOGOUT`, `VIDEL_RECORD_VIEW`, `VIDEL_FETCH_STATUS`.

`VIDEL_RECORD_VIEW` is sent once per video navigation (watch/shorts). `VIDEL_FETCH_STATUS` is sent to get the full viewer list for display.

### content.js widget lifecycle

content.js runs as a content script and owns all DOM insertion. Key globals:

- `currentWidgetHost/Shadow/Mount/Anchor/Placement` — the single main panel (watch page / shorts)
- `homeWidgetStates: Map<Element, State>` — one entry per visible feed card (home, channel, results)

**Main panel** (watch + shorts): `syncCurrentPage` → `ensurePanel` → creates a Shadow DOM host, inserts into `#top-level-buttons-computed` (watch) or the Shorts channel-bar row (shorts).

**Feed widgets** (home / channel pages / results / watch sidebar): `syncHomePage` → `findHomeVideoContexts` → per-card `createHomeWidgetState`. Each card gets its own Shadow DOM host positioned absolutely on the card (layout `"home"`), inline below metadata (layout `"compact"`), or appended to a metadata container (layout `"inline"`).

Layout selection in `getFeedWidgetLayout`:
- `"home"` — absolute-positioned badge on right side of card; requires `anchorTop`/`anchorBottom` for vertical centering via `positionHomeWidget`. Falls back to `"compact"` when anchors can't be measured.
- `"compact"` — `inline-flex` block appended below card title; used for sidebar cards, Shorts-shelf items (`yt-lockup-view-model` inside `ytd-rich-shelf-renderer`).
- `"inline"` — block with `margin-top` appended to mount; fallback.

**Navigation**: YouTube is a SPA. `hookSpaNavigation` patches `history.pushState/replaceState`, listens for `yt-navigate-finish` and `yt-page-data-updated`. All trigger `scheduleSync` which debounces with a 1200ms max-wait cap to survive YouTube's continuous DOM mutations.

**MutationObserver**: `observeDom` watches for DOM changes but filters out mutations that only touch `.videl-host` nodes (our own widgets) to break the feedback loop.

**Scroll**: `hookScrollAndResize` triggers a throttled re-sync on scroll so feed cards scrolled into view get widgets. Buffer of one viewport height above/below is kept to pre-render cards before they're visible.

### API (server.js)

Two endpoints, no auth:

- `POST /api/v1/watch` — body: `{ clientId, displayName, videoId, pageType, title, url, watchedAt }`. Upserts viewer; persists to `data/views.json`.
- `GET  /api/v1/status?videoId=&clientId=` — returns viewer list for that video, marks whether `currentUserWatched`.

`data/views.json` is gitignored. The server hot-reads it on startup and persists on every write.

Production API is at `https://videl.zalikus.org` (hardcoded as `DEFAULT_API_BASE`). The popup lets users override the URL via `chrome.storage.sync` (`videlApiBaseUrl`). `localhost:8787` and `127.0.0.1:8787` are normalised away to the production URL in both background and content scripts.

### Storage keys

| Key | Storage | Used by |
|-----|---------|---------|
| `videlGoogleProfile` | local | Chrome background — cached Google profile |
| `videlClientId` | local | Both — fallback/Yandex UUID |
| `videlDisplayName` | local | Both — display name |
| `videlApiBaseUrl` | sync | Both — API base URL override |
