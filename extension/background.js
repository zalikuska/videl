const PROFILE_KEY = "videlGoogleProfile";
const CLIENT_ID_KEY = "videlClientId";
const DISPLAY_NAME_KEY = "videlDisplayName";
const API_BASE_KEY = "videlApiBaseUrl";
const DEFAULT_API_BASE = "https://videl.zalikus.org";
const DEFAULT_DISPLAY_NAME = "Chrome user";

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

function normalizeProfile(profileInfo) {
  const email = typeof profileInfo?.email === "string" ? profileInfo.email.trim() : "";
  const userId = typeof profileInfo?.id === "string" ? profileInfo.id.trim() : "";

  if (!email && !userId) {
    return null;
  }

  return {
    userId: userId || email,
    displayName: email || userId || "Chrome user",
    avatarUrl: "",
    email,
  };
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
  return new Promise((resolve) => {
    try {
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

function storageSet(area, items) {
  return new Promise((resolve) => {
    try {
      if (!area?.set) {
        resolve();
        return;
      }
      area.set(items, () => {
        resolve();
      });
    } catch {
      resolve();
    }
  });
}

function storageRemove(area, keys) {
  return new Promise((resolve) => {
    try {
      if (!area?.remove) {
        resolve();
        return;
      }
      area.remove(keys, () => {
        resolve();
      });
    } catch {
      resolve();
    }
  });
}

function getProfileUserInfo() {
  return new Promise((resolve) => {
    chrome.identity.getProfileUserInfo({ accountStatus: "ANY" }, (profileInfo) => {
      if (chrome.runtime.lastError) {
        resolve({ email: "", id: "" });
        return;
      }
      resolve(profileInfo || { email: "", id: "" });
    });
  });
}

async function ensureSession() {
  const profileInfo = await getProfileUserInfo();
  const chromeProfile = normalizeProfile(profileInfo);

  if (chromeProfile) {
    const cached = {
      ...chromeProfile,
      refreshedAt: new Date().toISOString(),
    };
    await storageSet(chrome.storage.local, { [PROFILE_KEY]: cached });
    return { loggedIn: true, profile: cached, source: "chrome" };
  }

  const stored = await storageGet(chrome.storage.local, [CLIENT_ID_KEY, DISPLAY_NAME_KEY, PROFILE_KEY]);
  let clientId = typeof stored[CLIENT_ID_KEY] === "string" ? stored[CLIENT_ID_KEY].trim() : "";
  if (!clientId) {
    const cachedProfile = stored[PROFILE_KEY];
    clientId = typeof cachedProfile?.userId === "string" ? cachedProfile.userId.trim() : "";
  }

  if (!clientId) {
    clientId = createClientId();
  }

  const displayNameFromStorage = typeof stored[DISPLAY_NAME_KEY] === "string" ? stored[DISPLAY_NAME_KEY] : "";
  const cachedProfile = stored[PROFILE_KEY];
  const displayName = normalizeDisplayName(displayNameFromStorage || cachedProfile?.displayName);
  const fallbackProfile = {
    userId: clientId,
    displayName,
    avatarUrl: "",
    email: "",
    refreshedAt: new Date().toISOString(),
  };

  await storageSet(chrome.storage.local, {
    [CLIENT_ID_KEY]: clientId,
    [DISPLAY_NAME_KEY]: displayName,
    [PROFILE_KEY]: fallbackProfile,
  });

  return { loggedIn: true, profile: fallbackProfile, source: "local" };
}

async function logout() {
  await storageRemove(chrome.storage.local, [PROFILE_KEY, CLIENT_ID_KEY, DISPLAY_NAME_KEY]);
}

async function getApiBaseUrl() {
  const stored = await storageGet(chrome.storage.sync, [API_BASE_KEY]);
  return normalizeApiBaseUrl(stored[API_BASE_KEY]);
}

async function requestWithSession(path, session, init = {}) {
  if (!session.loggedIn) {
    return { ok: false, requiresLogin: true, error: "Chrome profile account not found." };
  }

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
  if (!session.loggedIn) {
    return { ok: false, requiresLogin: true, error: "Chrome profile account not found." };
  }
  const result = await requestWithSession(
    `/api/v1/status?videoId=${encodeURIComponent(videoId)}&clientId=${encodeURIComponent(session.profile.userId)}`,
    session,
  );
  return { ok: true, status: result.data, session: result.session };
}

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
        await logout();
        sendResponse({ ok: true });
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

      sendResponse({ ok: false, error: "Unknown message" });
    } catch (error) {
      sendResponse({ ok: false, error: error.message || "Unexpected error" });
    }
  })();

  return true;
});
