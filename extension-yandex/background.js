const CLIENT_ID_KEY = "videlClientId";
const DISPLAY_NAME_KEY = "videlDisplayName";
const API_BASE_KEY = "videlApiBaseUrl";
const DEFAULT_API_BASE = "https://videl.zalikus.org";
const DEFAULT_DISPLAY_NAME = "Yandex user";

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

function normalizeDisplayName(value) {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed.slice(0, 48) || DEFAULT_DISPLAY_NAME;
}

function createClientId() {
  if (globalThis.crypto?.randomUUID) {
    return globalThis.crypto.randomUUID();
  }
  return `videl-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function storageGet(area, keys) {
  return new Promise((resolve) => area.get(keys, resolve));
}

function storageSet(area, items) {
  return new Promise((resolve) => area.set(items, resolve));
}

function storageRemove(area, keys) {
  return new Promise((resolve) => area.remove(keys, resolve));
}

async function ensureSession() {
  const stored = await storageGet(chrome.storage.local, [CLIENT_ID_KEY, DISPLAY_NAME_KEY]);
  let clientId = typeof stored[CLIENT_ID_KEY] === "string" ? stored[CLIENT_ID_KEY].trim() : "";
  if (!clientId) {
    clientId = createClientId();
  }

  const displayName = normalizeDisplayName(stored[DISPLAY_NAME_KEY]);
  const profile = {
    userId: clientId,
    displayName,
    avatarUrl: "",
    email: "",
    refreshedAt: new Date().toISOString(),
  };

  await storageSet(chrome.storage.local, {
    [CLIENT_ID_KEY]: clientId,
    [DISPLAY_NAME_KEY]: displayName,
  });

  return { loggedIn: true, profile };
}

async function resetIdentity() {
  await storageRemove(chrome.storage.local, [CLIENT_ID_KEY]);
  return ensureSession();
}

async function getApiBaseUrl() {
  const stored = await storageGet(chrome.storage.sync, [API_BASE_KEY]);
  return normalizeApiBaseUrl(stored[API_BASE_KEY]);
}

async function requestWithSession(path, session, init = {}) {
  const apiBaseUrl = await getApiBaseUrl();
  const response = await fetch(`${apiBaseUrl}${path}`, {
    ...init,
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload.error || `HTTP ${response.status}`);
  }

  return { ok: true, session, data: payload };
}

async function recordView({ context }) {
  const session = await ensureSession();
  return requestWithSession("/api/v1/watch", session, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      clientId: session.profile?.userId,
      displayName: session.profile?.displayName,
      videoId: context.videoId,
      pageType: context.pageType,
      title: context.title,
      url: context.url,
      watchedAt: new Date().toISOString(),
    }),
  });
}

async function fetchStatus({ videoId }) {
  const session = await ensureSession();
  const result = await requestWithSession(
    `/api/v1/status?videoId=${encodeURIComponent(videoId)}&clientId=${encodeURIComponent(session.profile.userId)}`,
    session,
  );
  return { ok: true, status: result.data, session: result.session };
}

chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason !== "install") {
    return;
  }

  chrome.tabs.create({
    url: chrome.runtime.getURL("onboarding.html"),
  });
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    try {
      if (message?.type === "VIDEL_GET_SESSION") {
        const session = await ensureSession();
        sendResponse({ ok: true, session });
        return;
      }

      if (message?.type === "VIDEL_LOGIN") {
        const session = await ensureSession();
        sendResponse({ ok: true, session });
        return;
      }

      if (message?.type === "VIDEL_LOGOUT") {
        const session = await resetIdentity();
        sendResponse({ ok: true, session });
        return;
      }

      if (message?.type === "VIDEL_RECORD_VIEW") {
        const result = await recordView(message);
        sendResponse(result);
        return;
      }

      if (message?.type === "VIDEL_FETCH_STATUS") {
        const result = await fetchStatus(message);
        sendResponse(result);
        return;
      }

      if (message?.type === "VIDEL_SET_DISPLAY_NAME") {
        const displayName = normalizeDisplayName(message.displayName);
        await storageSet(chrome.storage.local, { [DISPLAY_NAME_KEY]: displayName });
        const session = await ensureSession();
        sendResponse({ ok: true, session });
        return;
      }

      sendResponse({ ok: false, error: "Unknown message" });
    } catch (error) {
      sendResponse({ ok: false, error: error.message || "Unexpected error" });
    }
  })();

  return true;
});
