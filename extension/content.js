const DEFAULT_API_BASE = "https://videl.zalikus.org";
const STORAGE_KEYS = {
  apiBaseUrl: "videlApiBaseUrl",
};

function normalizeApiBaseUrl(value) {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed) {
    return DEFAULT_API_BASE;
  }

  if (trimmed === "http://localhost:8787" || trimmed === "http://127.0.0.1:8787") {
    return DEFAULT_API_BASE;
  }

  return trimmed;
}

let currentContextKey = null;
let currentRequestToken = 0;
let currentWidgetHost = null;
let currentWidgetShadow = null;
let currentWidgetMount = null;
let currentWidgetAnchor = null;
let currentWidgetPlacement = null;
let currentExpanded = false;
let currentLoggedIn = false;
let homeWidgetStates = new Map();
let syncTimer = null;
let retryTimer = null;
let mainRetryAttempt = 0;
let homeRetryTimer = null;
let homeRetryAttempt = 0;

function storageGet(keys) {
  return new Promise((resolve) => {
    try {
      const area = chrome?.storage?.sync;
      if (!area?.get) {
        resolve({});
        return;
      }
      area.get(keys, (result) => {
        if (chrome.runtime?.lastError) {
          resolve({});
          return;
        }
        resolve(result || {});
      });
    } catch {
      resolve({});
    }
  });
}

async function getApiBaseUrl() {
  const result = await storageGet([STORAGE_KEYS.apiBaseUrl]);
  return normalizeApiBaseUrl(result[STORAGE_KEYS.apiBaseUrl]);
}

function sendMessage(message) {
  return new Promise((resolve) => {
    try {
      const runtime = chrome?.runtime;
      if (!runtime?.sendMessage) {
        resolve({ ok: false, error: "Extension runtime is unavailable." });
        return;
      }
      runtime.sendMessage(message, (response) => {
        if (runtime.lastError) {
          resolve({ ok: false, error: runtime.lastError.message });
          return;
        }
        resolve(response || { ok: false, error: "Empty response" });
      });
    } catch (error) {
      resolve({ ok: false, error: error?.message || "Extension runtime is unavailable." });
    }
  });
}

function getVideoContext() {
  const url = new URL(window.location.href);
  const host = url.hostname;
  const pathname = url.pathname;

  if (!host.includes("youtube.com")) {
    return null;
  }

  if (pathname === "/watch") {
    const videoId = url.searchParams.get("v");
    if (!videoId) {
      return null;
    }
    return {
      videoId,
      pageType: "watch",
      title: getDocumentTitle(),
      url: window.location.href,
    };
  }

  const shortsMatch = pathname.match(/^\/shorts\/([^/?#]+)/);
  if (shortsMatch) {
    return {
      videoId: shortsMatch[1],
      pageType: "shorts",
      title: getDocumentTitle(),
      url: window.location.href,
    };
  }

  return null;
}

function findHomeVideoContexts() {
  const pathname = window.location.pathname;
  const isWatch = pathname === "/watch";
  // Same selector everywhere — yt-lockup-view-model covers Shorts shelves on home/channel pages.
  const selector =
    "ytd-rich-item-renderer, ytd-rich-grid-media, ytd-video-renderer, ytd-grid-video-renderer, " +
    "ytd-compact-video-renderer, ytd-rich-shelf-renderer, yt-lockup-view-model";
  const roots = [];

  if (window.location.pathname === "/watch") {
    const secondaryInner = document.querySelector("#secondary-inner");
    const secondary = document.querySelector("#secondary");
    if (secondaryInner) {
      roots.push(secondaryInner);
    }
    if (secondary && secondary !== secondaryInner) {
      roots.push(secondary);
    }
  }

  if (!roots.length) {
    roots.push(document);
  }

  const cards = Array.from(
    new Set(
      roots.flatMap((root) => Array.from(root.querySelectorAll(selector))),
    ),
  );

  const contexts = [];
  for (const card of cards) {
    if (card.matches("ytd-video-preview")) {
      continue;
    }
    // Avoid double widgets: skip yt-lockup-view-model when a parent card element
    // also matches the selector (we'll attach to the parent instead).
    if (
      card.matches("yt-lockup-view-model") &&
      card.closest(
        "ytd-rich-item-renderer, ytd-rich-grid-media, ytd-video-renderer, " +
        "ytd-grid-video-renderer, ytd-compact-video-renderer",
      )
    ) {
      continue;
    }
    const rect = card.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      continue;
    }
    // Keep a one-screen buffer above and below the viewport so widgets are
    // ready before a card scrolls into view and aren't torn down on small
    // scrolls. The scroll listener re-syncs as the user moves down the feed.
    const viewportMargin = window.innerHeight;
    if (rect.bottom < -viewportMargin || rect.top > window.innerHeight + viewportMargin) {
      continue;
    }

    // Prefer a watch link; fall back to a shorts link (used in Shorts shelves).
    const link =
      card.querySelector(
        'a[href*="/watch?v="], a#thumbnail[href*="/watch?v="], ' +
        'a#video-title-link[href*="/watch?v="], a#video-title[href*="/watch?v="], ' +
        'a.yt-lockup-view-model-wiz__content-image[href*="/watch?v="]',
      ) ||
      card.querySelector(
        'a[href*="/shorts/"], a#thumbnail[href*="/shorts/"], ' +
        'a.yt-lockup-view-model-wiz__content-image[href*="/shorts/"]',
      );
    if (!link) {
      continue;
    }

    const href = link.getAttribute("href") || link.href || "";
    if (!href) {
      continue;
    }

    const videoUrl = new URL(href, window.location.origin);
    const videoId =
      videoUrl.searchParams.get("v") ||
      videoUrl.pathname.match(/^\/shorts\/([^/?#]+)/)?.[1];
    if (!videoId) {
      continue;
    }

    let layout = getFeedWidgetLayout(card);
    const authorAnchor = layout === "home" ? findHomeAuthorAnchor(card) : null;
    const statsAnchor = layout === "home" ? findHomeStatsAnchor(card) : null;

    // If we can't measure the positioning anchors (stats not loaded yet), fall
    // back to compact layout rather than skipping the card entirely. The widget
    // will appear below the card metadata and reposition on the next sync once
    // the stats text loads.
    if (layout === "home" && (!authorAnchor || !statsAnchor)) {
      layout = "compact";
    }

    const mount = findHomeCardMount(card, layout);
    if (!mount) {
      continue;
    }

    contexts.push({
      card,
      videoId,
      pageType: layout === "home" ? "home" : "feed",
      title: getCardTitle(card),
      url: videoUrl.href,
      mount,
      anchorTop: authorAnchor,
      anchorBottom: statsAnchor,
      layout,
    });
  }

  return contexts;
}

function getFeedWidgetLayout(card) {
  if (!card) {
    return "inline";
  }

  const pathname = window.location.pathname;

  if (pathname === "/watch" && card.closest("ytd-watch-next-secondary-results-renderer, #secondary, #secondary-inner, #related, ytd-item-section-renderer")) {
    return "compact";
  }

  if (card.matches("ytd-rich-item-renderer, ytd-rich-grid-media, ytd-rich-shelf-renderer")) {
    return "home";
  }

  if (card.matches("ytd-compact-video-renderer")) {
    return "compact";
  }

  // yt-lockup-view-model appears in Shorts shelves on home/channel pages
  // (compact card) and as standalone items on channel pages (home card).
  if (card.matches("yt-lockup-view-model")) {
    return card.closest("ytd-rich-shelf-renderer") ? "compact" : "home";
  }

  if (card.matches("ytd-video-renderer, ytd-grid-video-renderer")) {
    // On channel pages and search results these are grid/list cards — use home
    // layout so the badge floats on the right like on the main feed.
    return (pathname === "/" || isChannelPath(pathname) || pathname === "/results")
      ? "home"
      : "inline";
  }

  return pathname === "/" || isChannelPath(pathname) ? "home" : "inline";
}

function getCardTitle(card) {
  const title = card.querySelector("#video-title")?.textContent?.trim();
  if (title) {
    return title;
  }
  const linkTitle = card.querySelector('a#video-title-link')?.getAttribute("title")?.trim();
  if (linkTitle) {
    return linkTitle;
  }
  // yt-lockup-view-model uses yt-lockup-metadata-view-model with h3
  const lockupTitle = card.querySelector("yt-lockup-metadata-view-model h3")?.textContent?.trim();
  if (lockupTitle) {
    return lockupTitle;
  }
  return card.querySelector("h3")?.textContent?.trim() || document.title.trim();
}

function findHomeCardMount(card, layout = "inline") {
  if (layout === "home") {
    return (
      card.querySelector("#meta") ||
      card.querySelector("#details") ||
      card.querySelector("#info") ||
      card.querySelector("#byline-container") ||
      card.querySelector("ytd-video-meta-block") ||
      card.querySelector("#channel-info") ||
      card.querySelector("#dismissible") ||
      card
    );
  }

  if (layout === "compact") {
    return (
      card.querySelector("yt-lockup-metadata-view-model") ||
      card.querySelector("#details") ||
      card.querySelector("#meta") ||
      card.querySelector("#dismissible") ||
      card.querySelector("ytd-video-meta-block") ||
      card
    );
  }

  return (
    card.querySelector("#details") ||
    card.querySelector("#meta") ||
    card.querySelector("#info") ||
    card.querySelector("#description") ||
    card.querySelector("#byline-container") ||
    card.querySelector("ytd-video-meta-block") ||
    card.querySelector("#channel-info") ||
    card.querySelector("#dismissible") ||
    card
  );
}

function findHomeAuthorAnchor(card) {
  const explicit =
    card.querySelector('a[href*="/@"], a[href*="/channel/"], a[href*="/user/"]') ||
    card.querySelector("#channel-name") ||
    card.querySelector("#byline-container") ||
    card.querySelector("ytd-channel-name") ||
    card.querySelector("yt-content-metadata-view-model") ||
    card.querySelector("yt-decorated-avatar-view-model");
  if (explicit) {
    return explicit;
  }

  const metaBlock =
    card.querySelector("#meta") ||
    card.querySelector("#details") ||
    card.querySelector("#info") ||
    card.querySelector("#channel-info") ||
    card.querySelector("ytd-video-meta-block") ||
    card.querySelector("#dismissible");

  if (!metaBlock) {
    return null;
  }

  const candidates = Array.from(metaBlock.querySelectorAll("span, div, a, yt-formatted-string"));
  const textCandidate = candidates.find((element) => {
    const text = `${element.textContent || ""}`.trim();
    if (!text) {
      return false;
    }
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      return false;
    }
    return !/просмотр|views|минут|час|дней|год|years?|hours?|days?|ago|назад|зрител/i.test(text);
  });
  return textCandidate || metaBlock;
}

function findHomeStatsAnchor(card) {
  const candidates = Array.from(card.querySelectorAll("span, div, yt-formatted-string, a, p"));
  return (
    candidates.find((element) => {
      const text = `${element.textContent || ""}`.trim();
      if (!text) {
        return false;
      }
      if (!element.getBoundingClientRect) {
        return false;
      }
      const rect = element.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) {
        return false;
      }
      return /просмотр|views|всего|hours? ago|мин\. назад|час назад|дней назад|дн\. назад|years? ago|год назад|зрител/i.test(text);
    }) || null
  );
}

function getHomeStateKey(context) {
  return context.card;
}

function cleanupHomeWidgetState(state) {
  if (!state) {
    return;
  }
  clearHomeMountSpacing(state.mount);
  if (state.host) {
    state.host.remove();
  }
}

function findCompactInsertionAnchor(mount) {
  if (!mount) {
    return null;
  }
  return (
    mount.querySelector("h3") ||
    mount.querySelector("#video-title") ||
    mount.querySelector("a#video-title-link") ||
    mount.querySelector("a#video-title") ||
    mount.firstElementChild ||
    null
  );
}

function cleanupHomeWidgets() {
  for (const state of homeWidgetStates.values()) {
    cleanupHomeWidgetState(state);
  }
  homeWidgetStates = new Map();
}

function clearHomeRetryTimer() {
  if (homeRetryTimer) {
    clearTimeout(homeRetryTimer);
    homeRetryTimer = null;
  }
  homeRetryAttempt = 0;
}

function scheduleHomeRetry() {
  if (homeRetryTimer) {
    return;
  }

  const attempt = Math.max(1, homeRetryAttempt + 1);
  const delay = Math.min(500 * attempt, 3000);

  homeRetryTimer = setTimeout(async () => {
    homeRetryTimer = null;
    const pathname = window.location.pathname;
    if (!shouldRenderFeedWidgets(pathname)) {
      clearHomeRetryTimer();
      return;
    }

    const contexts = findHomeVideoContexts();
    if (!contexts.length) {
      homeRetryAttempt = attempt;
      if (attempt < 8) {
        scheduleHomeRetry();
      } else {
        clearHomeRetryTimer();
      }
      return;
    }

    clearHomeRetryTimer();
    await syncHomePage(true);
  }, delay);
}

function configureHomeHostLayout(host, layout = "inline") {
  if (!host) {
    return;
  }

  if (layout === "home") {
    host.style.display = "flex";
    host.style.alignItems = "center";
    host.style.justifyContent = "center";
    host.style.position = "absolute";
    host.style.top = "-9999px";
    host.style.bottom = "auto";
    host.style.right = "0";
    host.style.left = "auto";
    host.style.transform = "none";
    host.style.marginRight = "0";
    host.style.marginLeft = "0";
    host.style.pointerEvents = "none";
    host.style.opacity = "0";
    return;
  }

  if (layout === "compact") {
    host.style.display = "inline-flex";
    host.style.alignItems = "center";
    host.style.justifyContent = "flex-start";
    host.style.width = "max-content";
    host.style.maxWidth = "100%";
    host.style.position = "relative";
    host.style.top = "auto";
    host.style.bottom = "auto";
    host.style.right = "auto";
    host.style.left = "auto";
    host.style.transform = "none";
    host.style.marginTop = "6px";
    host.style.marginRight = "0";
    host.style.marginLeft = "0";
    host.style.pointerEvents = "auto";
    host.style.opacity = "1";
    return;
  }

  host.style.display = "block";
  host.style.alignItems = "center";
  host.style.justifyContent = "center";
  host.style.position = "relative";
  host.style.top = "auto";
  host.style.bottom = "auto";
  host.style.right = "auto";
  host.style.left = "auto";
  host.style.transform = "none";
  host.style.margin = "6px 0 0";
  host.style.width = "max-content";
  host.style.flex = "0 0 100%";
  host.style.alignSelf = "flex-start";
  host.style.pointerEvents = "auto";
  host.style.opacity = "1";
}

function attachHomeHost(state) {
  if (!state?.host || !state?.mount) {
    return;
  }

  if (state.context?.layout === "home") {
    if (state.host.parentElement !== state.mount) {
      state.mount.prepend(state.host);
    }
    return;
  }

  if (state.context?.layout === "compact") {
    if (state.host.parentElement !== state.mount) {
      state.mount.append(state.host);
    }
    return;
  }

  if (state.host.parentElement !== state.mount) {
    state.mount.append(state.host);
  }
}

function buildHomeWidgetHtml() {
  return `
    <style>
      :host {
        all: initial;
        display: block;
        position: relative;
        overflow: visible;
        white-space: normal;
        font-family: Inter, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      }
      * {
        box-sizing: border-box;
      }
      .trigger {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 0;
        padding: 0 2px;
        height: 30px;
        min-height: 30px;
        width: max-content;
        min-width: 0;
        border-radius: 999px;
        overflow: visible;
        border: 1px solid var(--videl-trigger-border, rgba(0, 0, 0, 0.12));
        background: var(--videl-trigger-bg, #fff);
        color: var(--videl-trigger-fg, #0f0f0f);
        cursor: pointer;
        line-height: 0;
      }
      .chips {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 2px;
        width: max-content;
        height: 100%;
        margin: 0;
        padding: 0;
        line-height: 0;
      }
      #avatarSlot,
      #firstAvatarSlot {
        display: inline-flex;
        width: 24px;
        height: 24px;
        min-width: 24px;
        min-height: 24px;
        align-items: center;
        justify-content: center;
        flex: 0 0 auto;
        overflow: hidden;
        border-radius: 50%;
        margin: 0;
        padding: 0;
        line-height: 0;
      }
      .count {
        display: grid;
        place-items: center;
        width: 24px;
        height: 24px;
        border-radius: 50%;
        background: var(--videl-chip-bg, rgba(0, 0, 0, 0.04));
        color: var(--videl-chip-fg, #0f0f0f);
        font-size: 9px;
        font-weight: 900;
        line-height: 1;
        border: 1px solid var(--videl-chip-border, rgba(0, 0, 0, 0.08));
        margin: 0;
        padding: 0;
      }
      .empty-pill {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        min-width: 52px;
        height: 30px;
        padding: 0 12px;
        border-radius: 999px;
        background: var(--videl-chip-bg, rgba(0, 0, 0, 0.04));
        color: var(--videl-chip-fg, #0f0f0f);
        font-size: 12px;
        font-weight: 900;
        line-height: 1;
        border: 1px solid var(--videl-chip-border, rgba(0, 0, 0, 0.08));
        white-space: nowrap;
      }
      .empty-trigger {
        display: none;
        align-items: center;
        justify-content: center;
        min-width: 52px;
        height: 30px;
        padding: 0 12px;
        border-radius: 999px;
        background: var(--videl-chip-bg, rgba(0, 0, 0, 0.04));
        color: var(--videl-chip-fg, #0f0f0f);
        font-size: 12px;
        font-weight: 900;
        line-height: 1;
        border: none;
        white-space: nowrap;
      }
      .trigger.empty #avatarSlot,
      .trigger.empty .count {
        display: none;
      }
      .trigger.empty {
        border: none;
        background: transparent;
        box-shadow: none;
        padding: 0;
      }
      .trigger.empty .empty-trigger {
        display: inline-flex;
      }
      .popover {
        position: absolute;
        right: 0;
        top: calc(100% + 10px);
        width: min(300px, calc(100vw - 20px));
        max-width: calc(100vw - 20px);
        padding: 12px;
        border-radius: 16px;
        color: var(--videl-popover-fg, #0f0f0f);
        background: var(--videl-popover-bg, #fff);
        border: 1px solid var(--videl-popover-border, rgba(0, 0, 0, 0.12));
        box-shadow: var(--videl-popover-shadow, 0 16px 40px rgba(0, 0, 0, 0.12));
        display: none;
        z-index: 2147483647;
      }
      :host([data-placement="home"]) .popover {
        top: 50%;
        right: calc(100% + 10px);
        bottom: auto;
        left: auto;
        transform: translateY(-50%);
      }
      .popover.open {
        display: block;
      }
      .popover-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        margin-bottom: 10px;
      }
      .popover-title {
        display: grid;
        gap: 2px;
        min-width: 0;
      }
      .popover-title strong {
        font-size: 13px;
        white-space: normal;
        overflow-wrap: anywhere;
      }
      .popover-title span,
      .install-note,
      .meta-title,
      .meta-subtitle,
      .name {
        white-space: normal;
        overflow-wrap: anywhere;
      }
      .popover-title span {
        font-size: 11px;
        color: var(--videl-subtle-fg, rgba(15, 15, 15, 0.62));
      }
      .button {
        appearance: none;
        border: 1px solid var(--videl-button-border, rgba(0, 0, 0, 0.12));
        border-radius: 999px;
        padding: 9px 16px;
        font-weight: 800;
        font-size: 13px;
        cursor: pointer;
        background: var(--videl-button-bg, #f1f1f1);
        color: var(--videl-button-fg, #0f0f0f);
      }
      .button.secondary {
        background: var(--videl-secondary-bg, #f1f1f1);
        color: var(--videl-secondary-fg, #0f0f0f);
      }
      .button.ghost {
        background: transparent;
        color: var(--videl-ghost-fg, #0f0f0f);
        border: 1px solid var(--videl-ghost-border, rgba(0, 0, 0, 0.12));
      }
      .stack {
        display: grid;
        gap: 12px;
      }
      .row {
        display: flex;
        align-items: center;
        gap: 12px;
      }
      .meta {
        flex: 1;
        min-width: 0;
      }
      .meta-title {
        font-size: 13px;
        font-weight: 700;
        line-height: 1.3;
      }
      .meta-subtitle {
        margin-top: 2px;
        font-size: 12px;
        color: var(--videl-subtle-fg-2, rgba(15, 15, 15, 0.78));
      }
      .actions {
        display: flex;
        gap: 8px;
        flex-wrap: wrap;
      }
      .empty {
        font-size: 13px;
        line-height: 1.45;
        color: var(--videl-subtle-fg-2, rgba(15, 15, 15, 0.78));
      }
      .list {
        margin-top: 10px;
        display: none;
        border-top: 1px solid var(--videl-divider, rgba(0, 0, 0, 0.08));
        padding-top: 10px;
        max-height: 260px;
        overflow: auto;
      }
      .popover.expanded .list {
        display: grid;
        gap: 8px;
      }
      .item {
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 8px 0;
      }
      .item > div:first-child {
        flex: 0 0 auto;
        width: 32px;
        height: 32px;
      }
      .item + .item {
        border-top: 1px solid var(--videl-divider-soft, rgba(0, 0, 0, 0.06));
      }
      .badge {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        margin-left: 6px;
        font-size: 10px;
        font-weight: 800;
        letter-spacing: 0.06em;
        text-transform: uppercase;
        color: #93c5fd;
      }
      @media (max-width: 640px) {
        .popover {
          left: 0;
          right: auto;
          width: min(92vw, 340px);
        }
      }
    </style>
    <button class="trigger empty" id="trigger" type="button" aria-label="Никто еще не смотрел" title="Никто еще не смотрел">
      <span class="chips">
        <span id="avatarSlot"></span>
        <span class="count" id="countPill" hidden>+0</span>
        <span class="empty-trigger" id="emptyTriggerPill">Никто</span>
      </span>
    </button>
    <div class="popover" id="popover">
      <div class="popover-header">
        <div class="popover-title">
          <strong id="heading">Видели</strong>
          <span id="subtitle">Кто уже смотрел это видео</span>
        </div>
        <button class="button ghost" id="authButton" type="button">Обновить аккаунт</button>
      </div>
      <div class="stack" id="content">
        <div class="auth-box" id="authBox" hidden>
          <div class="install-note">
            Расширение автоматически читает аккаунт из профиля Chrome. Просто откройте браузер под нужным аккаунтом.
          </div>
          <div class="actions">
            <button class="button primary" id="loginButton" type="button">Обновить аккаунт</button>
          </div>
        </div>
        <div id="viewerBox" hidden>
          <div class="row">
            <div id="firstAvatarSlot"></div>
            <div class="meta">
              <div class="meta-title" id="firstLine">Первым просмотрел: ...</div>
              <div class="meta-subtitle" id="secondLine">Сейчас подгружаем список.</div>
            </div>
          </div>
          <div class="actions" style="margin-top: 8px;">
            <button class="button secondary" id="toggleButton" type="button">Показать список</button>
          </div>
          <div class="list" id="viewerList"></div>
        </div>
        <div class="empty" id="emptyState" hidden><span class="empty-pill">Никто</span></div>
      </div>
    </div>
  `;
}

function withHomeWidgetState(state, callback) {
  const previous = {
    currentWidgetHost,
    currentWidgetShadow,
    currentWidgetMount,
    currentWidgetAnchor,
    currentWidgetPlacement,
    currentExpanded,
    currentLoggedIn,
  };

  currentWidgetHost = state.host;
  currentWidgetShadow = state.shadow;
  currentWidgetMount = state.mount;
  currentWidgetAnchor = null;
  currentWidgetPlacement = "home";
  currentExpanded = state.expanded;
  currentLoggedIn = state.loggedIn;

  try {
    return callback();
  } finally {
    state.expanded = currentExpanded;
    state.loggedIn = currentLoggedIn;
    currentWidgetHost = previous.currentWidgetHost;
    currentWidgetShadow = previous.currentWidgetShadow;
    currentWidgetMount = previous.currentWidgetMount;
    currentWidgetAnchor = previous.currentWidgetAnchor;
    currentWidgetPlacement = previous.currentWidgetPlacement;
    currentExpanded = previous.currentExpanded;
    currentLoggedIn = previous.currentLoggedIn;
  }
}

function createHomeWidgetState(context) {
  const host = document.createElement("div");
  host.className = "videl-host";
  host.style.zIndex = "2147483647";
  configureHomeHostLayout(host, context.layout);

  const shadow = host.attachShadow({ mode: "open" });
  host.dataset.placement = context.layout === "home" ? "home" : context.layout === "compact" ? "compact" : "inline";
  shadow.innerHTML = buildHomeWidgetHtml();
  applyThemePalette(shadow);

  const state = {
    context,
    host,
    shadow,
    mount: context.mount,
    expanded: false,
    loggedIn: false,
    requestToken: 0,
  };

  shadow.getElementById("loginButton").addEventListener("click", async () => {
    await loginHome(state);
  });
  shadow.getElementById("authButton").addEventListener("click", async () => {
    await loginHome(state);
  });
  shadow.getElementById("toggleButton").addEventListener("click", () => {
    state.expanded = !state.expanded;
    withHomeWidgetState(state, () => renderExpandedState());
  });
  shadow.getElementById("trigger").addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    state.expanded = !state.expanded;
    withHomeWidgetState(state, () => renderExpandedState());
  });

  if (state.mount && getComputedStyle(state.mount).position === "static") {
    state.mount.style.position = "relative";
  }
  requestAnimationFrame(() => {
    syncTriggerSizing(shadow, state.mount);
    attachHomeHost(state);
    positionHomeWidget(state);
  });
  setTimeout(() => {
    syncTriggerSizing(shadow, state.mount);
    attachHomeHost(state);
    positionHomeWidget(state);
  }, 120);
  return state;
}

function updateHomeWidgetMount(state, context) {
  if (
    state.mount === context.mount &&
    state.context.videoId === context.videoId &&
    state.context.layout === context.layout
  ) {
    return;
  }
  clearHomeMountSpacing(state.mount);
  state.mount = context.mount;
  state.context = context;
  configureHomeHostLayout(state.host, context.layout);
  if (state.mount && getComputedStyle(state.mount).position === "static") {
    state.mount.style.position = "relative";
  }
  positionHomeWidget(state);
}

function renderHomeLoginState(state) {
  withHomeWidgetState(state, () => renderLoginState(state.shadow));
}

function renderHomeExpandedState(state) {
  withHomeWidgetState(state, () => renderExpandedState());
}

function renderHomeViewerState(state, data, currentUser) {
  withHomeWidgetState(state, () => renderViewerState(state.shadow, data, currentUser));
}

function syncHomeTriggerSizing(state) {
  if (!state?.shadow || !state?.mount) {
    return;
  }
  withHomeWidgetState(state, () => syncTriggerSizing(state.shadow, state.mount));
  positionHomeWidget(state);
}

function positionHomeWidget(state) {
  if (!state?.host || !state?.mount) {
    return;
  }
  if (state.context?.layout === "compact") {
    state.host.style.display = "block";
    state.host.style.alignItems = "center";
    state.host.style.justifyContent = "center";
    state.host.style.width = "max-content";
    state.host.style.maxWidth = "100%";
    state.host.style.position = "relative";
    state.host.style.top = "auto";
    state.host.style.right = "auto";
    state.host.style.left = "auto";
    state.host.style.bottom = "auto";
    state.host.style.transform = "none";
    state.host.style.opacity = "1";
    state.host.style.pointerEvents = "auto";
    state.host.style.zIndex = "2147483647";
    state.host.style.marginTop = "4px";
    state.host.style.marginRight = "0";
    state.host.style.marginLeft = "0";
    attachHomeHost(state);
    return;
  }

  if (state.context?.layout === "inline") {
    state.host.style.position = "relative";
    state.host.style.top = "auto";
    state.host.style.bottom = "auto";
    state.host.style.right = "auto";
    state.host.style.left = "auto";
    state.host.style.transform = "none";
    state.host.style.opacity = "1";
    state.host.style.marginTop = "6px";
    state.host.style.marginRight = "0";
    state.host.style.marginLeft = "0";
    attachHomeHost(state);
    return;
  }

  const cardRect = state.mount.getBoundingClientRect();
  if (!cardRect || cardRect.height <= 0) {
    // Card not laid out yet — retry on the next frame instead of leaving the
    // widget hidden off-screen (configureHomeHostLayout parked it at -9999px).
    // Bail out if the card detached so we don't spin forever.
    if (state.host.isConnected && state.mount.isConnected) {
      requestAnimationFrame(() => positionHomeWidget(state));
    }
    return;
  }

  const topRect = state.context?.anchorTop?.getBoundingClientRect?.();
  const bottomRect = state.context?.anchorBottom?.getBoundingClientRect?.();
  const hostRect = state.host.getBoundingClientRect();
  const hostHeight = hostRect.height || 32;
  const maxTop = Math.max(0, cardRect.height - hostHeight);

  let top;
  if (topRect && bottomRect && (topRect.height > 0 || bottomRect.height > 0)) {
    const midY = ((topRect.top + bottomRect.bottom) / 2) - cardRect.top;
    top = Math.min(Math.max(0, midY - hostHeight / 2), maxTop);
  } else {
    // Anchors not measurable — center vertically so the badge is still visible.
    top = Math.max(0, (cardRect.height - hostHeight) / 2);
  }

  state.host.style.top = `${top}px`;
  state.host.style.bottom = "auto";
  state.host.style.right = "0";
  state.host.style.left = "auto";
  state.host.style.transform = "none";
  state.host.style.opacity = "1";
  state.host.style.pointerEvents = "auto";
}

async function loginHome(state) {
  const response = await sendMessage({ type: "VIDEL_LOGIN" });
  if (!response?.ok) {
    withHomeWidgetState(state, () => {
      const subtitle = state.shadow.getElementById("subtitle");
      subtitle.textContent = response?.error || "Не удалось обновить аккаунт.";
    });
    return;
  }
  await reportAndRenderHome(state.context, state);
}

async function reportAndRenderHome(context, state) {
  const requestToken = ++state.requestToken;
  const apiBaseUrl = await getApiBaseUrl();
  const session = await loadSession();

  if (requestToken !== state.requestToken) {
    return;
  }

  if (!session.loggedIn) {
    renderHomeLoginState(state);
    return;
  }

  const statusResponse = await sendMessage({
    type: "VIDEL_FETCH_STATUS",
    apiBaseUrl,
    videoId: context.videoId,
  });

  if (requestToken !== state.requestToken) {
    return;
  }

  if (!statusResponse?.ok) {
    withHomeWidgetState(state, () => {
      const subtitle = state.shadow.getElementById("subtitle");
      subtitle.textContent = statusResponse?.error || "Не удалось загрузить список просмотров.";
    });
    return;
  }

  renderHomeViewerState(state, statusResponse.status, session.profile);
}

async function syncHomePage(forceRefresh = false) {
  const contexts = findHomeVideoContexts();
  if (!contexts.length) {
    cleanupHomeWidgets();
    const pathname = window.location.pathname;
    const feedWidgetsEnabled = shouldRenderFeedWidgets(pathname);
    if (pathname === "/" || feedWidgetsEnabled) {
      scheduleHomeRetry();
    }
    return;
  }

  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  clearHomeRetryTimer();

  const activeCards = new Set();
  for (const context of contexts) {
    const key = getHomeStateKey(context);
    activeCards.add(key);
    let state = homeWidgetStates.get(key);
    if (!state) {
      state = createHomeWidgetState(context);
      homeWidgetStates.set(key, state);
    } else {
      updateHomeWidgetMount(state, context);
    }

    const contextKey = `${context.pageType}:${context.videoId}`;
    if (state.contextKey === contextKey && !forceRefresh && state.host?.isConnected) {
      positionHomeWidget(state);
      continue;
    }

    state.contextKey = contextKey;
    await reportAndRenderHome(context, state);
    syncHomeTriggerSizing(state);
  }

  for (const [key, state] of homeWidgetStates.entries()) {
    if (!activeCards.has(key)) {
      cleanupHomeWidgetState(state);
      homeWidgetStates.delete(key);
    }
  }
}

function clearHomeMountSpacing(mount) {
  if (!mount) {
    return;
  }
  mount.style.paddingRight = "";
  delete mount.dataset.videlHomeSpacing;
}

function isChannelPath(pathname) {
  return (
    pathname.startsWith("/@") ||
    pathname.startsWith("/channel/") ||
    pathname.startsWith("/c/") ||
    pathname.startsWith("/user/")
  );
}

function shouldRenderFeedWidgets(pathname) {
  return (
    pathname === "/" ||
    pathname === "/watch" ||
    pathname === "/results" ||
    pathname.startsWith("/feed/") ||
    isChannelPath(pathname)
  );
}

function getDocumentTitle() {
  const title = document.querySelector("h1 yt-formatted-string")?.textContent?.trim();
  if (title) {
    return title;
  }
  return document.title.replace(/\s+-\s+YouTube\s*$/i, "").trim();
}

function isVisible(element) {
  if (!element?.getBoundingClientRect) {
    return false;
  }
  const rect = element.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function findActionBarMount() {
  // There can be several #top-level-buttons-computed on a watch page (hidden
  // engagement panels, etc.). querySelector would grab the first — often an
  // invisible one — so the badge ends up mounted where nobody can see it.
  // Scope to the primary watch metadata and require the container to be visible.
  const scopes = [
    document.querySelector("ytd-watch-metadata"),
    document.querySelector("#above-the-fold"),
    document.querySelector("#primary-inner"),
    document,
  ].filter(Boolean);

  for (const scope of scopes) {
    const candidates = Array.from(scope.querySelectorAll("#top-level-buttons-computed"));
    const visible = candidates.find((element) => isVisible(element));
    if (visible) {
      return visible;
    }
  }

  // Fallback: anchor to whatever container holds the like/dislike button,
  // which is always present in the watch action row.
  const like = document.querySelector(
    "ytd-watch-metadata segmented-like-dislike-button-view-model, " +
      "ytd-watch-metadata ytd-segmented-like-dislike-button-renderer, " +
      "ytd-watch-metadata like-button-view-model",
  );
  if (like && isVisible(like)) {
    return like.closest("#top-level-buttons-computed") || like.parentElement;
  }

  return null;
}

function findActiveShortRoot() {
  const active = document.querySelector("ytd-reel-video-renderer[is-active]");
  if (active) {
    return active;
  }

  // No [is-active] flag yet — pick the reel currently filling the viewport.
  const reels = Array.from(document.querySelectorAll("ytd-reel-video-renderer"));
  const middle = window.innerHeight / 2;
  const visible = reels.find((reel) => {
    const rect = reel.getBoundingClientRect();
    return rect.height > 0 && rect.top <= middle && rect.bottom >= middle;
  });

  return visible || document.querySelector("ytd-shorts") || null;
}

function findHorizontalRowAncestor(element, maxDepth = 6) {
  let node = element;
  for (let depth = 0; node && depth < maxDepth; depth += 1) {
    const parent = node.parentElement;
    if (!parent) {
      break;
    }
    const style = getComputedStyle(parent);
    const isFlex = style.display === "flex" || style.display === "inline-flex";
    const isRow = !style.flexDirection.startsWith("column");
    if (isFlex && isRow) {
      const rect = parent.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        return parent;
      }
    }
    node = parent;
  }
  return null;
}

function findShortsChannelRow(root) {
  // Pass 1: subscribe or membership button present.
  // Climb from the button to its nearest horizontal flex row.
  const subscribeEl =
    root.querySelector("ytd-subscribe-button-renderer") ||
    root.querySelector("yt-subscribe-button-view-model") ||
    root.querySelector("#subscribe-button") ||
    root.querySelector("ytd-sponsorships-button-renderer") ||
    root.querySelector("#sponsor-button");

  if (subscribeEl && isVisible(subscribeEl)) {
    const row = findHorizontalRowAncestor(subscribeEl);
    if (row && isVisible(row)) {
      return row;
    }
  }

  // Pass 2: user is already subscribed — button is gone entirely.
  // Find the channel bar by its permanent landmark: the channel avatar/link.
  const channelLink = root.querySelector(
    'a[href*="/@"], a[href*="/channel/"], a[href*="/user/"]',
  );
  if (channelLink) {
    const row = findHorizontalRowAncestor(channelLink, 8);
    if (row && isVisible(row)) {
      return row;
    }
    // If no flex row was found, use the nearest named container.
    const container = channelLink.closest(
      "#channel-info, #info-bar, ytd-reel-player-header-renderer, ytd-reel-player-overlay-renderer",
    );
    if (container && isVisible(container)) {
      return container;
    }
  }

  return null;
}

function findShortsSubscribePlacement() {
  const activeRoot = findActiveShortRoot();
  const roots = [];
  if (activeRoot) {
    roots.push(activeRoot);
  }

  // The channel bar sometimes lives in a sibling overlay/header element.
  const scope = activeRoot || document;
  for (const selector of ["ytd-reel-player-overlay-renderer", "ytd-reel-player-header-renderer"]) {
    const el = scope.querySelector?.(selector) || (activeRoot ? null : document.querySelector(selector));
    if (el && !roots.includes(el)) {
      roots.push(el);
    }
  }

  for (const root of roots) {
    const row = findShortsChannelRow(root);
    if (row) {
      return { anchor: null, mount: row };
    }
  }

  return null;
}

function getPanelPlacement(context) {
  if (context?.pageType === "home" && context.mount) {
    return {
      mode: "home",
      anchor: null,
      mount: context.mount,
      insertAfterAnchor: false,
    };
  }

  if (context?.pageType === "shorts") {
    const shortsPlacement = findShortsSubscribePlacement();
    if (shortsPlacement) {
      return {
        mode: "shorts",
        anchor: shortsPlacement.anchor,
        mount: shortsPlacement.mount,
        // If we have an explicit anchor (fallback path), insert after it;
        // otherwise append to the row so the badge survives subscribe-button
        // DOM swaps that happen when the user subscribes/unsubscribes.
        insertAfterAnchor: Boolean(shortsPlacement.anchor),
      };
    }
    // Never fall back to the watch action bar on Shorts — the badge must sit
    // next to the subscribe button only. Returning null triggers a retry.
    return null;
  }

  const mount = findActionBarMount();
  if (mount) {
    return {
      mode: "watch",
      anchor: null,
      mount,
      insertAfterAnchor: false,
    };
  }

  return null;
}

function ensurePanel(context) {
  const placement = getPanelPlacement(context);
  if (!placement) {
    return null;
  }
  const { anchor, mount, mode, insertAfterAnchor } = placement;

  if (
    currentWidgetHost &&
    currentWidgetMount === mount &&
    currentWidgetAnchor === anchor &&
    currentWidgetPlacement === mode
  ) {
    if (!currentWidgetHost.isConnected) {
      if (insertAfterAnchor && anchor?.isConnected) {
        anchor.insertAdjacentElement("afterend", currentWidgetHost);
      } else if (mode === "shorts") {
        mount.append(currentWidgetHost);
      } else {
        mount.prepend(currentWidgetHost);
      }
    }
    return currentWidgetShadow;
  }

  if (currentWidgetHost) {
    clearHomeMountSpacing(currentWidgetMount);
    currentWidgetHost.remove();
    currentWidgetHost = null;
    currentWidgetShadow = null;
    currentWidgetMount = null;
    currentWidgetAnchor = null;
    currentWidgetPlacement = null;
  }

  const host = document.createElement("div");
  host.className = "videl-host";
  host.style.display = "inline-flex";
  host.style.alignItems = "center";
  host.style.marginRight = insertAfterAnchor ? "0" : "8px";
  host.style.marginLeft = insertAfterAnchor ? "8px" : "0";
  host.style.verticalAlign = "middle";
  host.style.position = mode === "home" ? "absolute" : "relative";
  if (mode === "shorts") {
    // Center within the channel-bar flex row regardless of its align-items.
    host.style.alignSelf = "center";
    host.style.flex = "0 0 auto";
  }
  if (mode === "home") {
    if (mount) {
      const mountStyle = getComputedStyle(mount);
      if (mountStyle.position === "static") {
        mount.style.position = "relative";
      }
    }
    host.style.display = "flex";
    host.style.alignItems = "center";
    host.style.justifyContent = "center";
    host.style.top = "0";
    host.style.bottom = "0";
    host.style.right = "0";
    host.style.transform = "none";
    host.style.marginRight = "0";
    host.style.marginLeft = "0";
    host.style.pointerEvents = "none";
  }
  host.style.zIndex = "2147483647";
  host.style.pointerEvents = "auto";
  const shadow = host.attachShadow({ mode: "open" });
  host.dataset.placement = mode;
  shadow.innerHTML = `
    <style>
      :host {
        all: initial;
        display: block;
        position: relative;
        overflow: visible;
        white-space: normal;
        font-family: Inter, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      }
      * {
        box-sizing: border-box;
      }
      .trigger {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 0;
        padding: 0 2px;
        height: var(--videl-trigger-height, 32px);
        min-height: var(--videl-trigger-height, 32px);
        width: max-content;
        min-width: 0;
        border-radius: 999px;
        overflow: visible;
        border: 1px solid var(--videl-trigger-border, rgba(0, 0, 0, 0.12));
        background: var(--videl-trigger-bg, #fff);
        color: var(--videl-trigger-fg, #0f0f0f);
        cursor: pointer;
        box-shadow: var(--videl-trigger-shadow, none);
        transition: transform 120ms ease, background-color 120ms ease, border-color 120ms ease, color 120ms ease;
        line-height: 0;
      }
      .chips {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: var(--videl-chip-gap, 3px);
        width: max-content;
        height: 100%;
        margin: 0;
        padding: 0;
        line-height: 0;
      }
      .trigger:hover {
        transform: translateY(-1px);
        background: var(--videl-trigger-hover-bg, #f5f5f5);
      }
      .avatar {
        width: 100%;
        height: 100%;
        border-radius: 50%;
        box-sizing: border-box;
        flex: 0 0 auto;
        object-fit: cover;
        background: linear-gradient(135deg, #2563eb, #7c3aed);
        border: 1px solid rgba(255, 255, 255, 0.14);
      }
      .avatar-fallback {
        display: grid;
        place-items: center;
        width: 100%;
        height: 100%;
        border-radius: 50%;
        box-sizing: border-box;
        font-size: 10px;
        font-weight: 800;
        color: #fff;
        background: linear-gradient(135deg, #2563eb, #7c3aed);
      }
      #avatarSlot,
      #firstAvatarSlot {
        display: inline-flex;
        width: var(--videl-chip-size, 27px);
        height: var(--videl-chip-size, 27px);
        min-width: var(--videl-chip-size, 27px);
        min-height: var(--videl-chip-size, 27px);
        align-items: center;
        justify-content: center;
        flex: 0 0 auto;
        overflow: hidden;
        border-radius: 50%;
        margin: 0;
        padding: 0;
        line-height: 0;
      }
      .count {
        display: grid;
        place-items: center;
        width: var(--videl-chip-size, 27px);
        height: var(--videl-chip-size, 27px);
        border-radius: 50%;
        background: var(--videl-chip-bg, rgba(0, 0, 0, 0.04));
        color: var(--videl-chip-fg, #0f0f0f);
        font-size: calc(var(--videl-chip-size, 27px) * 0.36);
        font-weight: 900;
        line-height: 1;
        border: 1px solid var(--videl-chip-border, rgba(0, 0, 0, 0.08));
        margin-top: 0;
        margin-bottom: 0;
        margin-left: 0;
        margin-right: 0;
        padding: 0;
      }
      .top {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
      }
      .eyebrow {
        font-size: 11px;
        font-weight: 800;
        letter-spacing: 0.16em;
        text-transform: uppercase;
        color: var(--videl-subtle-fg, rgba(15, 15, 15, 0.62));
        margin-bottom: 4px;
      }
      .title {
        font-size: 15px;
        font-weight: 800;
        line-height: 1.2;
      }
      .subtitle {
        margin-top: 4px;
        font-size: 12px;
        line-height: 1.35;
        color: var(--videl-subtle-fg-2, rgba(15, 15, 15, 0.78));
      }
      .stack {
        display: grid;
        gap: 12px;
      }
      .row {
        display: flex;
        align-items: center;
        gap: 12px;
      }
      .avatar {
        border-radius: 50%;
        flex: 0 0 auto;
        object-fit: cover;
        background: linear-gradient(135deg, #2563eb, #7c3aed);
        border: 1px solid var(--videl-avatar-border, rgba(0, 0, 0, 0.08));
      }
      .avatar-fallback {
        display: grid;
        place-items: center;
        border-radius: 50%;
        font-size: 14px;
        font-weight: 800;
        color: var(--videl-avatar-fg, #fff);
        background: linear-gradient(135deg, #2563eb, #7c3aed);
      }
      .meta {
        flex: 1;
        min-width: 0;
      }
      .meta-title {
        font-size: 13px;
        font-weight: 700;
        line-height: 1.3;
      }
      .meta-subtitle {
        margin-top: 2px;
        font-size: 12px;
        color: var(--videl-subtle-fg-2, rgba(15, 15, 15, 0.78));
      }
      .actions {
        display: flex;
        gap: 8px;
        flex-wrap: wrap;
      }
      .button {
        appearance: none;
        border: 1px solid var(--videl-button-border, rgba(0, 0, 0, 0.12));
        border-radius: 999px;
        padding: 9px 16px;
        font-weight: 800;
        font-size: 13px;
        cursor: pointer;
        transition: transform 120ms ease, opacity 120ms ease;
        background: var(--videl-button-bg, #f1f1f1);
        color: var(--videl-button-fg, #0f0f0f);
      }
      .button:hover {
        transform: translateY(-1px);
        background: var(--videl-button-hover-bg, #e8e8e8);
      }
      .button.primary {
        background: var(--videl-button-bg, #f1f1f1);
        color: var(--videl-button-fg, #0f0f0f);
      }
      .button.secondary {
        background: var(--videl-secondary-bg, #f1f1f1);
        color: var(--videl-secondary-fg, #0f0f0f);
      }
      .button.ghost {
        background: var(--videl-ghost-bg, transparent);
        color: var(--videl-ghost-fg, #0f0f0f);
        border: 1px solid var(--videl-ghost-border, rgba(0, 0, 0, 0.12));
      }
      .list {
        margin-top: 10px;
        display: none;
        border-top: 1px solid var(--videl-divider, rgba(0, 0, 0, 0.08));
        padding-top: 10px;
        max-height: 260px;
        overflow: auto;
      }
      .popover.expanded .list {
        display: grid;
        gap: 8px;
      }
      .item {
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 8px 0;
      }
      .item > div:first-child {
        flex: 0 0 auto;
        width: 32px;
        height: 32px;
      }
      .item + .item {
        border-top: 1px solid var(--videl-divider-soft, rgba(0, 0, 0, 0.06));
      }
      .name {
        font-size: 13px;
        font-weight: 700;
        line-height: 1.25;
      }
      .badge {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        margin-left: 6px;
        font-size: 10px;
        font-weight: 800;
        letter-spacing: 0.06em;
        text-transform: uppercase;
        color: #93c5fd;
      }
      .empty {
        font-size: 13px;
        line-height: 1.45;
        color: var(--videl-subtle-fg-2, rgba(15, 15, 15, 0.78));
      }
      .popover {
        position: absolute;
        right: 0;
        top: calc(100% + 10px);
        width: min(340px, calc(100vw - 20px));
        max-width: calc(100vw - 20px);
        padding: 12px;
        border-radius: 16px;
        color: var(--videl-popover-fg, #0f0f0f);
        background: var(--videl-popover-bg, #fff);
        border: 1px solid var(--videl-popover-border, rgba(0, 0, 0, 0.12));
        box-shadow: var(--videl-popover-shadow, 0 16px 40px rgba(0, 0, 0, 0.12));
        display: none;
      }
      :host([data-placement="shorts"]) .popover {
        top: auto;
        bottom: calc(100% + 10px);
        left: auto;
        right: 0;
        width: min(280px, calc(100vw - 20px));
      }
      :host([data-placement="home"]) .popover {
        top: 50%;
        right: calc(100% + 10px);
        bottom: auto;
        left: auto;
        transform: translateY(-50%);
        width: min(300px, calc(100vw - 24px));
      }
      .popover.open {
        display: block;
      }
      .popover-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        margin-bottom: 10px;
      }
      .popover-title {
        display: grid;
        gap: 2px;
        min-width: 0;
      }
      .popover-title strong {
        font-size: 13px;
        white-space: normal;
        overflow-wrap: anywhere;
      }
      .popover-title span {
        font-size: 11px;
        color: var(--videl-subtle-fg, rgba(15, 15, 15, 0.62));
        white-space: normal;
        overflow-wrap: anywhere;
      }
      .install-note,
      .meta-title,
      .meta-subtitle,
      .name {
        white-space: normal;
        overflow-wrap: anywhere;
      }
      .auth-box {
        display: grid;
        gap: 10px;
      }
      .install-note {
        font-size: 12px;
        line-height: 1.45;
        color: var(--videl-subtle-fg-2, rgba(15, 15, 15, 0.78));
      }
      @media (max-width: 640px) {
        :host {
          width: auto;
        }
        .popover {
          right: auto;
          left: 0;
          width: min(92vw, 340px);
        }
      }
    </style>
    <button class="trigger" id="trigger" type="button" aria-label="Videl viewers">
      <span class="chips">
        <span id="avatarSlot"></span>
        <span class="count" id="countPill">+0</span>
      </span>
    </button>
    <div class="popover" id="popover">
      <div class="popover-header">
        <div class="popover-title">
          <strong id="heading">Видели</strong>
          <span id="subtitle">Кто уже смотрел это видео</span>
        </div>
        <button class="button ghost" id="authButton" type="button">Обновить аккаунт</button>
      </div>

      <div class="stack" id="content">
        <div class="auth-box" id="authBox" hidden>
          <div class="install-note">
            Расширение автоматически читает аккаунт из профиля Chrome. Просто откройте браузер под нужным аккаунтом.
          </div>
          <div class="actions">
            <button class="button primary" id="loginButton" type="button">Обновить аккаунт</button>
          </div>
        </div>

        <div id="viewerBox" hidden>
          <div class="row">
            <div id="firstAvatarSlot"></div>
            <div class="meta">
              <div class="meta-title" id="firstLine">Первым просмотрел: ...</div>
              <div class="meta-subtitle" id="secondLine">Сейчас подгружаем список.</div>
            </div>
          </div>
          <div class="actions" style="margin-top: 8px;">
            <button class="button secondary" id="toggleButton" type="button">Показать список</button>
          </div>
          <div class="list" id="viewerList"></div>
        </div>

        <div class="empty" id="emptyState" hidden>Пока никто из пользователей расширения не отметил это видео.</div>
      </div>
    </div>
  `;
  applyThemePalette(shadow);

  if (insertAfterAnchor && anchor?.isConnected) {
    anchor.insertAdjacentElement("afterend", host);
  } else if (mode === "shorts") {
    // Append to the channel-bar row so the badge sits after the subscribe/bell
    // button and doesn't get evicted when YouTube swaps that button's DOM.
    mount.append(host);
  } else {
    mount.prepend(host);
  }
  if (mode === "home") {
    host.style.pointerEvents = "auto";
  }
  currentWidgetHost = host;
  currentWidgetShadow = shadow;
  currentWidgetMount = mount;
  currentWidgetAnchor = anchor;
  currentWidgetPlacement = mode;
  requestAnimationFrame(() => syncTriggerSizing(shadow, mount));
  setTimeout(() => syncTriggerSizing(shadow, mount), 120);

  shadow.getElementById("loginButton").addEventListener("click", async () => {
    await login();
  });
  shadow.getElementById("authButton").addEventListener("click", async () => {
    await login();
  });
  shadow.getElementById("toggleButton").addEventListener("click", () => {
    currentExpanded = !currentExpanded;
    renderExpandedState();
  });
  shadow.getElementById("trigger").addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    currentExpanded = !currentExpanded;
    renderExpandedState();
  });

  return shadow;
}

function clearNode(node) {
  while (node.firstChild) {
    node.removeChild(node.firstChild);
  }
}

function isYoutubeDarkTheme() {
  return document.documentElement.hasAttribute("dark") || document.body?.hasAttribute("dark");
}

function applyThemePalette(shadow) {
  const host = shadow?.host;
  if (!host) {
    return;
  }

  const dark = isYoutubeDarkTheme();
  const palette = dark
    ? {
        "--videl-trigger-bg": "#272727",
        "--videl-trigger-hover-bg": "#3f3f3f",
        "--videl-trigger-border": "rgba(255, 255, 255, 0.10)",
        "--videl-trigger-fg": "#f1f1f1",
        "--videl-trigger-shadow": "none",
        "--videl-chip-bg": "#303030",
        "--videl-chip-border": "rgba(255, 255, 255, 0.08)",
        "--videl-chip-fg": "#f1f1f1",
        "--videl-avatar-border": "rgba(255, 255, 255, 0.08)",
        "--videl-avatar-fg": "#fff",
        "--videl-secondary-bg": "#303030",
        "--videl-secondary-fg": "#f1f1f1",
        "--videl-button-bg": "#303030",
        "--videl-button-hover-bg": "#3f3f3f",
        "--videl-button-border": "rgba(255, 255, 255, 0.10)",
        "--videl-button-fg": "#f1f1f1",
        "--videl-ghost-fg": "#f1f1f1",
        "--videl-ghost-bg": "transparent",
        "--videl-ghost-border": "rgba(255, 255, 255, 0.12)",
        "--videl-divider": "rgba(255, 255, 255, 0.10)",
        "--videl-divider-soft": "rgba(255, 255, 255, 0.06)",
        "--videl-popover-bg": "#212121",
        "--videl-popover-border": "rgba(255, 255, 255, 0.10)",
        "--videl-popover-fg": "#f1f1f1",
        "--videl-popover-shadow": "0 16px 40px rgba(0, 0, 0, 0.24)",
        "--videl-subtle-fg": "rgba(255, 255, 255, 0.70)",
        "--videl-subtle-fg-2": "rgba(255, 255, 255, 0.78)",
      }
    : {
        "--videl-trigger-bg": "#f1f1f1",
        "--videl-trigger-hover-bg": "#e8e8e8",
        "--videl-trigger-border": "rgba(0, 0, 0, 0.12)",
        "--videl-trigger-fg": "#0f0f0f",
        "--videl-trigger-shadow": "none",
        "--videl-chip-bg": "#f5f5f5",
        "--videl-chip-border": "rgba(0, 0, 0, 0.06)",
        "--videl-chip-fg": "#0f0f0f",
        "--videl-avatar-border": "rgba(0, 0, 0, 0.06)",
        "--videl-avatar-fg": "#fff",
        "--videl-secondary-bg": "#f5f5f5",
        "--videl-secondary-fg": "#0f0f0f",
        "--videl-button-bg": "#f1f1f1",
        "--videl-button-hover-bg": "#e8e8e8",
        "--videl-button-border": "rgba(0, 0, 0, 0.12)",
        "--videl-button-fg": "#0f0f0f",
        "--videl-ghost-fg": "#0f0f0f",
        "--videl-ghost-bg": "transparent",
        "--videl-ghost-border": "rgba(0, 0, 0, 0.12)",
        "--videl-divider": "rgba(0, 0, 0, 0.08)",
        "--videl-divider-soft": "rgba(0, 0, 0, 0.06)",
        "--videl-popover-bg": "#ffffff",
        "--videl-popover-border": "rgba(0, 0, 0, 0.12)",
        "--videl-popover-fg": "#0f0f0f",
        "--videl-popover-shadow": "0 16px 40px rgba(0, 0, 0, 0.12)",
        "--videl-subtle-fg": "rgba(15, 15, 15, 0.62)",
        "--videl-subtle-fg-2": "rgba(15, 15, 15, 0.78)",
      };

  for (const [key, value] of Object.entries(palette)) {
    host.style.setProperty(key, value);
  }
}

function renderAvatar(parent, profile, size = 44) {
  clearNode(parent);
  const hasExplicitSize = Number.isFinite(size);
  const resolvedSize = hasExplicitSize
    ? size
    : Math.max(20, Math.round(parseFloat(getComputedStyle(parent).width) || 24));

  if (hasExplicitSize) {
    parent.style.width = `${resolvedSize}px`;
    parent.style.height = `${resolvedSize}px`;
    parent.style.minWidth = `${resolvedSize}px`;
    parent.style.minHeight = `${resolvedSize}px`;
  }
  parent.style.overflow = "hidden";
  parent.style.display = "inline-flex";
  parent.style.alignItems = "center";
  parent.style.justifyContent = "center";
  parent.style.borderRadius = "50%";

  if (profile?.avatarUrl) {
    const img = document.createElement("img");
    img.src = profile.avatarUrl;
    img.alt = profile.displayName || "Chrome avatar";
    img.className = "avatar";
    img.style.width = "100%";
    img.style.height = "100%";
    img.style.display = "block";
    parent.appendChild(img);
    return;
  }

  const fallback = document.createElement("div");
  fallback.className = "avatar-fallback";
  fallback.style.width = "100%";
  fallback.style.height = "100%";
  fallback.style.display = "grid";
  fallback.style.placeItems = "center";
  fallback.style.fontSize = `${Math.max(9, Math.round(resolvedSize * 0.45))}px`;
  fallback.textContent = initialsFromName(profile?.displayName || "G");
  parent.appendChild(fallback);
}

function initialsFromName(name) {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part.charAt(0).toUpperCase())
    .join("") || "G";
}

function renderLoginState(shadow) {
  currentLoggedIn = false;
  currentExpanded = false;
  const authBox = shadow.getElementById("authBox");
  const viewerBox = shadow.getElementById("viewerBox");
  const emptyState = shadow.getElementById("emptyState");
  const trigger = shadow.getElementById("trigger");
  const popover = shadow.getElementById("popover");
  authBox.hidden = false;
  viewerBox.hidden = true;
  emptyState.hidden = true;
  trigger.title = "Videl: аккаунт не найден";
  shadow.getElementById("authButton").textContent = "Обновить аккаунт";
  shadow.getElementById("heading").textContent = "Аккаунт не найден";
  shadow.getElementById("subtitle").textContent = "Откройте Chrome под нужным аккаунтом.";
  popover.classList.toggle("open", currentExpanded);
  renderExpandedState();
}

function renderExpandedState() {
  if (!currentWidgetShadow) {
    return;
  }
  const popover = currentWidgetShadow.getElementById("popover");
  const toggleButton = currentWidgetShadow.getElementById("toggleButton");
  if (!popover || !toggleButton) {
    return;
  }
  popover.classList.toggle("open", currentExpanded);
  popover.classList.toggle("expanded", currentExpanded);
  toggleButton.textContent = currentExpanded ? "Скрыть список" : "Показать список";
}

function renderViewerState(shadow, data, currentUser) {
  currentLoggedIn = true;
  const authBox = shadow.getElementById("authBox");
  const viewerBox = shadow.getElementById("viewerBox");
  const emptyState = shadow.getElementById("emptyState");
  const avatarSlot = shadow.getElementById("avatarSlot");
  const firstAvatarSlot = shadow.getElementById("firstAvatarSlot");
  const firstLine = shadow.getElementById("firstLine");
  const secondLine = shadow.getElementById("secondLine");
  const countPill = shadow.getElementById("countPill");
  const emptyTriggerPill = shadow.getElementById("emptyTriggerPill");
  const viewerList = shadow.getElementById("viewerList");
  const trigger = shadow.getElementById("trigger");
  const popover = shadow.getElementById("popover");

  authBox.hidden = true;
  viewerBox.hidden = false;
  emptyState.hidden = false;

  trigger.title = "Videl: " + (data.uniqueViewers || 0) + " viewers";
  shadow.getElementById("authButton").textContent = "Обновить аккаунт";
  shadow.getElementById("heading").textContent = "Видели";
  shadow.getElementById("subtitle").textContent = "Аватар первого просмотревшего, общий счетчик и раскрываемый список.";

  const viewers = Array.isArray(data.viewers) ? data.viewers : [];
  const firstViewer = viewers[0] || null;
  const othersCount = Math.max(0, viewers.length - 1);

  if (!viewers.length) {
    viewerBox.hidden = true;
    emptyState.hidden = false;
    clearNode(avatarSlot);
    clearNode(firstAvatarSlot);
    countPill.hidden = true;
    emptyTriggerPill.hidden = false;
    trigger.classList.add("empty");
    trigger.title = "Никто еще не смотрел";
    trigger.setAttribute("aria-label", "Никто еще не смотрел");
    shadow.getElementById("heading").textContent = "Никто";
    shadow.getElementById("subtitle").textContent = "Пока никто из пользователей расширения не отметил это видео.";
    currentExpanded = false;
    renderExpandedState();
    return;
  }

  emptyState.hidden = true;
  trigger.classList.remove("empty");
  countPill.hidden = false;
  if (emptyTriggerPill) {
    emptyTriggerPill.hidden = true;
  }
  trigger.setAttribute("aria-label", "Videl viewers");
  renderAvatar(avatarSlot, firstViewer, 27);
  renderAvatar(firstAvatarSlot, firstViewer, 44);

  const firstName = firstViewer?.displayName || "неизвестный пользователь";
  const firstWatchedAt = firstViewer?.watchedAt || firstViewer?.firstSeenAt;
  const firstTime = firstWatchedAt ? formatRelativeTime(firstWatchedAt) : null;
  firstLine.textContent = `Первым просмотрел: ${firstName}`;

  const currentUserWatched = Boolean(data.currentUserWatched);
  const extraLabel = othersCount === 1 ? "ещё 1 человек" : `ещё ${othersCount} человек`;
  const whenPart = firstTime ? `${firstTime}` : null;
  const countPart = currentUserWatched
    ? othersCount > 0 ? `Вы и ${extraLabel}.` : "Только вы."
    : othersCount > 0
      ? `Вы и ${extraLabel}.`
      : "Пока только один пользователь расширения.";
  secondLine.textContent = whenPart ? `${whenPart} · ${countPart}` : countPart;

  countPill.textContent = `+${othersCount}`;

  clearNode(viewerList);
  for (const [index, viewer] of viewers.entries()) {
    const item = document.createElement("div");
    item.className = "item";

    const itemAvatar = document.createElement("div");
    renderAvatar(itemAvatar, viewer, 32);

    const itemMeta = document.createElement("div");
    itemMeta.className = "meta";

    const name = document.createElement("div");
    name.className = "name";
    name.textContent = viewer.displayName || "Пользователь Chrome";

    if (viewer.userId === currentUser?.userId) {
      const badge = document.createElement("span");
      badge.className = "badge";
      badge.textContent = "Вы";
      name.appendChild(badge);
    }

    const meta = document.createElement("div");
    meta.className = "meta-subtitle";
    const viewerTime = formatRelativeTime(viewer.watchedAt || viewer.firstSeenAt);
    meta.textContent = index === 0
      ? `Первым · ${viewerTime}`
      : `Отметил(а) ${viewerTime}`;

    itemMeta.appendChild(name);
    itemMeta.appendChild(meta);

    item.appendChild(itemAvatar);
    item.appendChild(itemMeta);
    viewerList.appendChild(item);
  }

  renderExpandedState();
  popover.classList.toggle("open", currentExpanded);
}

function syncTriggerSizing(shadow, mount) {
  const host = shadow?.host;
  const trigger = shadow?.getElementById("trigger");
  if (!host || !trigger || !mount) {
    return;
  }
  applyThemePalette(shadow);

  if (host.dataset.placement === "home" || host.dataset.placement === "inline" || host.dataset.placement === "compact") {
    const height = 30;
    const chipSize = 24;
    const gap = 2;

    host.style.setProperty("--videl-trigger-height", `${height}px`);
    host.style.setProperty("--videl-chip-size", `${chipSize}px`);
    host.style.setProperty("--videl-chip-gap", `${gap}px`);

    trigger.style.paddingLeft = "2px";
    trigger.style.paddingRight = "2px";
    return;
  }

  const referenceButton = Array.from(mount.querySelectorAll("button")).find((button) => {
    const rect = button.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  });

  const measuredHeight = referenceButton?.getBoundingClientRect().height;
  const referenceHeight = Math.round(measuredHeight || 36);
  const height = Math.max(32, referenceHeight - 2);
  const chipSize = Math.max(27, height - 5);
  const gap = 3;
  const width = Math.max(54, Math.round(chipSize * 2 + gap + 8));

  host.style.setProperty("--videl-trigger-height", `${height}px`);
  host.style.setProperty("--videl-trigger-width", `${width}px`);
  host.style.setProperty("--videl-chip-size", `${chipSize}px`);
  host.style.setProperty("--videl-chip-gap", `${gap}px`);

  trigger.style.paddingLeft = "2px";
  trigger.style.paddingRight = "2px";
}

function formatRelativeTime(value) {
  const timestamp = Date.parse(value);
  if (Number.isNaN(timestamp)) {
    return "недавно";
  }
  const date = new Date(timestamp);
  const delta = Date.now() - timestamp;
  const minutes = Math.max(1, Math.round(delta / 60000));
  if (minutes < 60) {
    return `${minutes} мин. назад`;
  }
  const hours = Math.round(minutes / 60);
  if (hours < 24) {
    return `${hours} ч. назад`;
  }
  const days = Math.round(hours / 24);
  if (days < 7) {
    return `${days} дн. назад`;
  }
  // Older than a week — show an absolute date so it's actually meaningful.
  const sameYear = date.getFullYear() === new Date().getFullYear();
  return date.toLocaleDateString("ru-RU", {
    day: "numeric",
    month: "short",
    year: sameYear ? undefined : "numeric",
  });
}

async function login() {
  const response = await sendMessage({ type: "VIDEL_LOGIN" });
  if (!response?.ok) {
    if (currentWidgetShadow) {
      const subtitle = currentWidgetShadow.getElementById("subtitle");
      subtitle.textContent = response?.error || "Не удалось обновить аккаунт.";
    }
    return;
  }
  await syncCurrentPage(true);
}

async function loadSession() {
  const response = await sendMessage({ type: "VIDEL_GET_SESSION" });
  return response?.ok ? response.session : { loggedIn: false };
}

async function reportAndRender(context) {
  const requestToken = ++currentRequestToken;
  const contextKey = `${context.pageType}:${context.videoId}`;
  const apiBaseUrl = await getApiBaseUrl();
  const session = await loadSession();

  if (contextKey !== currentContextKey) {
    return;
  }

  const shadow = ensurePanel(context);
  if (!shadow) {
    return;
  }
  if (!session.loggedIn) {
    renderLoginState(shadow);
    return;
  }

  shadow.getElementById("authButton").textContent = "Обновить аккаунт";

  const recordResponse = await sendMessage({
    type: "VIDEL_RECORD_VIEW",
    apiBaseUrl,
    context,
  });

  if (contextKey !== currentContextKey) {
    return;
  }

  if (!recordResponse?.ok) {
    const subtitle = shadow.getElementById("subtitle");
    subtitle.textContent = recordResponse?.error || "Не удалось сохранить просмотр. Показываю текущий статус.";
  }

  const statusResponse = await sendMessage({
    type: "VIDEL_FETCH_STATUS",
    apiBaseUrl,
    videoId: context.videoId,
  });

  if (contextKey !== currentContextKey) {
    return;
  }

  if (!statusResponse?.ok) {
    const subtitle = shadow.getElementById("subtitle");
    subtitle.textContent = statusResponse?.error || "Не удалось загрузить список просмотров.";
    return;
  }

  renderViewerState(shadow, statusResponse.status, session.profile);
}

function hidePanel() {
  if (currentWidgetHost) {
    clearHomeMountSpacing(currentWidgetMount);
    currentWidgetHost.remove();
    currentWidgetHost = null;
    currentWidgetShadow = null;
    currentWidgetMount = null;
    currentWidgetAnchor = null;
    currentWidgetPlacement = null;
    currentExpanded = false;
  }
  if (syncTimer) {
    clearTimeout(syncTimer);
    syncTimer = null;
  }
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
}

async function syncCurrentPage(forceRefresh = false) {
  const pathname = window.location.pathname;
  const feedWidgetsEnabled = shouldRenderFeedWidgets(pathname);

  // Home page and channel pages: only feed widgets, no main panel.
  if (pathname === "/" || isChannelPath(pathname)) {
    currentContextKey = null;
    currentRequestToken += 1;
    hidePanel();
    await syncHomePage(forceRefresh);
    return;
  }

  if (homeWidgetStates.size && !feedWidgetsEnabled) {
    cleanupHomeWidgets();
    clearHomeRetryTimer();
  }

  const context = getVideoContext();
  if (!context) {
    currentContextKey = null;
    currentRequestToken += 1;
    hidePanel();
    if (feedWidgetsEnabled) {
      await syncHomePage(forceRefresh);
    }
    return;
  }

  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }

  const contextKey = `${context.pageType}:${context.videoId}`;
  const shouldRefreshMainPanel = !(contextKey === currentContextKey && !forceRefresh && currentWidgetHost?.isConnected);

  if (shouldRefreshMainPanel) {
    currentContextKey = contextKey;
    const shadow = ensurePanel(context);
    if (shadow) {
      mainRetryAttempt = 0;
      requestAnimationFrame(() => syncTriggerSizing(shadow, currentWidgetMount));
    } else {
      if (retryTimer) {
        clearTimeout(retryTimer);
      }
      // Retry fast at first (anchor usually appears within a frame or two),
      // then back off so we don't busy-loop if it never shows.
      mainRetryAttempt = Math.min(mainRetryAttempt + 1, 6);
      const retryDelay = Math.min(150 * mainRetryAttempt, 1000);
      retryTimer = setTimeout(() => syncCurrentPage(true), retryDelay);
      if (feedWidgetsEnabled) {
        await syncHomePage(forceRefresh);
      }
      return;
    }
    await reportAndRender(context);
  }

  if (feedWidgetsEnabled) {
    await syncHomePage(forceRefresh);
    if (pathname !== "/" && !homeWidgetStates.size) {
      scheduleHomeRetry();
    }
  } else if (homeWidgetStates.size) {
    cleanupHomeWidgets();
    clearHomeRetryTimer();
  }
}

const SYNC_MAX_WAIT = 1200;
let syncFirstScheduledAt = 0;
let syncPendingForce = false;

function scheduleSync(forceRefresh = false, delay = 180) {
  const now = Date.now();
  syncPendingForce = syncPendingForce || forceRefresh;

  if (!syncTimer) {
    syncFirstScheduledAt = now;
  } else {
    clearTimeout(syncTimer);
  }

  // YouTube mutates the DOM constantly, which would otherwise keep pushing the
  // debounce out forever. Cap the total wait so a sync always runs.
  const waited = now - syncFirstScheduledAt;
  const effectiveDelay = Math.max(0, Math.min(delay, SYNC_MAX_WAIT - waited));

  syncTimer = setTimeout(() => {
    syncTimer = null;
    syncFirstScheduledAt = 0;
    const force = syncPendingForce;
    syncPendingForce = false;
    syncCurrentPage(force);
  }, effectiveDelay);
}

function hookSpaNavigation() {
  const pushState = history.pushState;
  const replaceState = history.replaceState;

  history.pushState = function (...args) {
    const result = pushState.apply(this, args);
    window.dispatchEvent(new Event("locationchange"));
    return result;
  };

  history.replaceState = function (...args) {
    const result = replaceState.apply(this, args);
    window.dispatchEvent(new Event("locationchange"));
    return result;
  };

  window.addEventListener("popstate", () => window.dispatchEvent(new Event("locationchange")));
  window.addEventListener("locationchange", () => {
    scheduleSync(false, 120);
  });
  document.addEventListener("yt-navigate-finish", () => {
    scheduleSync(true, 60);
  });
  document.addEventListener("yt-page-data-updated", () => {
    scheduleSync(true, 60);
  });
}

function hookOutsideClickClose() {
  document.addEventListener(
    "pointerdown",
    (event) => {
      let handled = false;
      if (currentExpanded && currentWidgetHost && !currentWidgetHost.contains(event.target)) {
        currentExpanded = false;
        renderExpandedState();
        handled = true;
      }

      for (const state of homeWidgetStates.values()) {
        if (!state.expanded || state.host.contains(event.target)) {
          continue;
        }
        state.expanded = false;
        withHomeWidgetState(state, () => renderExpandedState());
        handled = true;
      }

      if (handled) {
        return;
      }
    },
    true,
  );

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") {
      return;
    }
    if (currentExpanded) {
      currentExpanded = false;
      renderExpandedState();
    }
    for (const state of homeWidgetStates.values()) {
      if (!state.expanded) {
        continue;
      }
      state.expanded = false;
      withHomeWidgetState(state, () => renderExpandedState());
    }
  });
}

function hasRelevantMutation(mutations) {
  for (const mutation of mutations) {
    const target = mutation.target;
    // Ignore anything happening inside one of our own widgets.
    if (target instanceof Element && target.closest?.(".videl-host")) {
      continue;
    }

    let touchedNodes = false;
    let onlyOurNodes = true;
    for (const node of mutation.addedNodes) {
      touchedNodes = true;
      if (!(node instanceof Element) || !node.classList?.contains("videl-host")) {
        onlyOurNodes = false;
        break;
      }
    }
    if (onlyOurNodes) {
      for (const node of mutation.removedNodes) {
        touchedNodes = true;
        if (!(node instanceof Element) || !node.classList?.contains("videl-host")) {
          onlyOurNodes = false;
          break;
        }
      }
    }

    // Added/removed nodes were exclusively our widgets — not a real YouTube change.
    if (touchedNodes && onlyOurNodes) {
      continue;
    }

    return true;
  }
  return false;
}

let scrollTimer = null;

function hookScrollAndResize() {
  window.addEventListener(
    "scroll",
    () => {
      if (scrollTimer) {
        return;
      }
      scrollTimer = setTimeout(() => {
        scrollTimer = null;
        if (shouldRenderFeedWidgets(window.location.pathname)) {
          scheduleSync(false, 0);
        }
      }, 200);
    },
    { passive: true, capture: true },
  );

  window.addEventListener("resize", () => {
    scheduleSync(false, 200);
  });
}

function observeDom() {
  const observer = new MutationObserver((mutations) => {
    if (!hasRelevantMutation(mutations)) {
      return;
    }
    scheduleSync(false, 250);
  });
  const root = document.body || document.documentElement;
  if (root) {
    observer.observe(root, {
      childList: true,
      subtree: true,
    });
  }

  const themeObserver = new MutationObserver(() => {
    if (currentWidgetShadow) {
      applyThemePalette(currentWidgetShadow);
    }
    for (const state of homeWidgetStates.values()) {
      applyThemePalette(state.shadow);
    }
  });
  themeObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["dark"],
  });
}

hookSpaNavigation();
hookOutsideClickClose();
hookScrollAndResize();
observeDom();
syncCurrentPage();
