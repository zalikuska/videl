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

let currentVideoId = null;
let currentRequestToken = 0;
let currentWidgetHost = null;
let currentWidgetShadow = null;
let currentWidgetMount = null;
let currentExpanded = false;
let currentLoggedIn = false;

function storageGet(keys) {
  return new Promise((resolve) => {
    const area = chrome?.storage?.sync;
    if (!area?.get) {
      resolve({});
      return;
    }
    area.get(keys, resolve);
  });
}

async function getApiBaseUrl() {
  const result = await storageGet([STORAGE_KEYS.apiBaseUrl]);
  return normalizeApiBaseUrl(result[STORAGE_KEYS.apiBaseUrl]);
}

function sendMessage(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, (response) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
        return;
      }
      resolve(response || { ok: false, error: "Empty response" });
    });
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

function getDocumentTitle() {
  const title = document.querySelector("h1 yt-formatted-string")?.textContent?.trim();
  if (title) {
    return title;
  }
  return document.title.replace(/\s+-\s+YouTube\s*$/i, "").trim();
}

function findActionBarMount() {
  const selectors = [
    "#top-level-buttons-computed",
    "ytd-menu-renderer #top-level-buttons-computed",
    "#actions #top-level-buttons-computed",
  ];

  for (const selector of selectors) {
    const mount = document.querySelector(selector);
    if (mount) {
      return mount;
    }
  }

  return null;
}

function ensurePanel() {
  const mount = findActionBarMount();
  if (currentWidgetHost && currentWidgetMount === mount) {
    if (!currentWidgetHost.isConnected) {
      mount.prepend(currentWidgetHost);
    }
    return currentWidgetShadow;
  }

  if (!mount) {
    return null;
  }

  if (currentWidgetHost) {
    currentWidgetHost.remove();
    currentWidgetHost = null;
    currentWidgetShadow = null;
    currentWidgetMount = null;
  }

  const host = document.createElement("div");
  host.className = "videl-host";
  host.style.display = "inline-flex";
  host.style.alignItems = "center";
  host.style.marginRight = "8px";
  host.style.position = "relative";
  host.style.zIndex = "2147483647";
  host.style.pointerEvents = "auto";
  const shadow = host.attachShadow({ mode: "open" });
  shadow.innerHTML = `
    <style>
      :host {
        all: initial;
        display: block;
        position: relative;
        overflow: visible;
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
      .panel.expanded .list {
        display: grid;
        gap: 8px;
      }
      .item {
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 8px 0;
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
        padding: 12px;
        border-radius: 16px;
        color: var(--videl-popover-fg, #0f0f0f);
        background: var(--videl-popover-bg, #fff);
        border: 1px solid var(--videl-popover-border, rgba(0, 0, 0, 0.12));
        box-shadow: var(--videl-popover-shadow, 0 16px 40px rgba(0, 0, 0, 0.12));
        display: none;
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
      }
      .popover-title strong {
        font-size: 13px;
      }
      .popover-title span {
        font-size: 11px;
        color: var(--videl-subtle-fg, rgba(15, 15, 15, 0.62));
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

  mount.prepend(host);
  currentWidgetHost = host;
  currentWidgetShadow = shadow;
  currentWidgetMount = mount;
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
        "--videl-chip-border": "#000000",
        "--videl-chip-fg": "#f1f1f1",
        "--videl-avatar-border": "#000000",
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
        "--videl-chip-border": "#000000",
        "--videl-chip-fg": "#0f0f0f",
        "--videl-avatar-border": "#000000",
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
    currentExpanded = false;
    renderExpandedState();
    return;
  }

  emptyState.hidden = true;
  renderAvatar(avatarSlot, firstViewer, 27);
  renderAvatar(firstAvatarSlot, firstViewer, 44);

  const firstName = firstViewer?.displayName || "неизвестный пользователь";
  firstLine.textContent = `Первым просмотрел: ${firstName}`;

  const currentUserWatched = Boolean(data.currentUserWatched);
  const extraLabel = othersCount === 1 ? "еще 1 человек" : `еще ${othersCount} человек`;
  secondLine.textContent = currentUserWatched
    ? `Вы тоже в списке. ${othersCount > 0 ? extraLabel : "Больше никого пока нет."}`
    : othersCount > 0
      ? `В списке ${viewers.length} человек, ${extraLabel}.`
      : "Вы пока единственный пользователь расширения, кто отметил это видео.";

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
    meta.textContent = index === 0 ? "Первым отметил это видео" : `Отметил(а) ${formatRelativeTime(viewer.watchedAt)}`;

    itemMeta.appendChild(name);
    itemMeta.appendChild(meta);

    item.appendChild(itemAvatar.firstChild || itemAvatar);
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
  return `${days} дн. назад`;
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
  const apiBaseUrl = await getApiBaseUrl();
  const session = await loadSession();

  if (requestToken !== currentRequestToken) {
    return;
  }

  const shadow = ensurePanel();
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

  if (requestToken !== currentRequestToken) {
    return;
  }

  if (!recordResponse?.ok) {
    const subtitle = shadow.getElementById("subtitle");
    subtitle.textContent = recordResponse?.error || "Не удалось сохранить просмотр.";
    return;
  }

  const statusResponse = await sendMessage({
    type: "VIDEL_FETCH_STATUS",
    apiBaseUrl,
    videoId: context.videoId,
  });

  if (requestToken !== currentRequestToken) {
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
    currentWidgetHost.remove();
    currentWidgetHost = null;
    currentWidgetShadow = null;
    currentWidgetMount = null;
    currentExpanded = false;
  }
}

async function syncCurrentPage(forceRefresh = false) {
  const context = getVideoContext();
  if (!context) {
    currentVideoId = null;
    currentRequestToken += 1;
    hidePanel();
    return;
  }

  if (context.videoId === currentVideoId && !forceRefresh && currentWidgetHost?.isConnected) {
    return;
  }

  currentVideoId = context.videoId;
  const shadow = ensurePanel();
  if (shadow) {
    requestAnimationFrame(() => syncTriggerSizing(shadow, currentWidgetMount));
  }
  await reportAndRender(context);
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
    syncCurrentPage();
  });
  document.addEventListener("yt-navigate-finish", () => {
    syncCurrentPage(true);
  });
  document.addEventListener("yt-page-data-updated", () => {
    syncCurrentPage(true);
  });
}

function hookOutsideClickClose() {
  document.addEventListener(
    "pointerdown",
    (event) => {
      if (!currentExpanded || !currentWidgetHost) {
        return;
      }
      if (currentWidgetHost.contains(event.target)) {
        return;
      }
      currentExpanded = false;
      renderExpandedState();
    },
    true,
  );

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !currentExpanded) {
      return;
    }
    currentExpanded = false;
    renderExpandedState();
  });
}

function observeDom() {
  const observer = new MutationObserver(() => {
    syncCurrentPage();
  });
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
  });

  const themeObserver = new MutationObserver(() => {
    if (currentWidgetShadow) {
      applyThemePalette(currentWidgetShadow);
    }
  });
  themeObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["dark"],
  });
}

hookSpaNavigation();
hookOutsideClickClose();
observeDom();
syncCurrentPage();
