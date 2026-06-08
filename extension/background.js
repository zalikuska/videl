const PROFILE_KEY = "videlGoogleProfile";
const API_BASE_KEY = "videlApiBaseUrl";
const DEFAULT_API_BASE = "https://videl.zalikus.org";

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

function storageGet(area, keys) {
  return new Promise((resolve) => area.get(keys, resolve));
}

function storageSet(area, items) {
  return new Promise((resolve) => area.set(items, resolve));
}

function storageRemove(area, keys) {
  return new Promise((resolve) => area.remove(keys, resolve));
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
  const profile = normalizeProfile(profileInfo);

  if (!profile) {
    return { loggedIn: false, profile: null };
  }

  const cached = {
    ...profile,
    refreshedAt: new Date().toISOString(),
  };
  await storageSet(chrome.storage.local, { [PROFILE_KEY]: cached });

  return { loggedIn: true, profile: cached };
}

async function logout() {
  await storageRemove(chrome.storage.local, [PROFILE_KEY]);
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
