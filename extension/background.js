const PROFILE_KEY = "videlGoogleProfile";
const API_BASE_KEY = "videlApiBaseUrl";

function storageGet(area, keys) {
  return new Promise((resolve) => area.get(keys, resolve));
}

function storageSet(area, items) {
  return new Promise((resolve) => area.set(items, resolve));
}

function storageRemove(area, keys) {
  return new Promise((resolve) => area.remove(keys, resolve));
}

function getAuthToken(interactive) {
  return new Promise((resolve) => {
    chrome.identity.getAuthToken({ interactive }, (token) => {
      if (chrome.runtime.lastError) {
        resolve("");
        return;
      }
      resolve(token || "");
    });
  });
}

async function fetchGoogleProfile(accessToken) {
  const response = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  });

  if (!response.ok) {
    throw new Error("Google authentication failed");
  }

  const data = await response.json();
  if (!data || !data.id) {
    throw new Error("Google profile is incomplete");
  }

  return {
    userId: String(data.id),
    displayName: typeof data.name === "string" && data.name.trim() ? data.name.trim() : (typeof data.email === "string" ? data.email : "Google user"),
    avatarUrl: typeof data.picture === "string" ? data.picture : "",
    email: typeof data.email === "string" ? data.email : "",
  };
}

async function ensureSession(interactive = false) {
  const accessToken = await getAuthToken(interactive);
  if (!accessToken) {
    return { loggedIn: false, profile: null, accessToken: "" };
  }

  const stored = await storageGet(chrome.storage.local, [PROFILE_KEY]);
  let profile = stored[PROFILE_KEY];
  if (!profile || profile.accessTokenHint !== accessToken) {
    profile = {
      ...(await fetchGoogleProfile(accessToken)),
      accessTokenHint: accessToken,
      refreshedAt: new Date().toISOString(),
    };
    await storageSet(chrome.storage.local, { [PROFILE_KEY]: profile });
  }

  return { loggedIn: true, profile, accessToken };
}

async function logout() {
  const stored = await storageGet(chrome.storage.local, [PROFILE_KEY]);
  const token = stored[PROFILE_KEY]?.accessTokenHint || "";
  if (token) {
    await new Promise((resolve) => {
      chrome.identity.removeCachedAuthToken({ token }, () => resolve());
    });
  }
  await storageRemove(chrome.storage.local, [PROFILE_KEY]);
}

async function getApiBaseUrl() {
  const stored = await storageGet(chrome.storage.sync, [API_BASE_KEY]);
  return stored[API_BASE_KEY] || "http://localhost:8787";
}

async function recordView({ apiBaseUrl, context }) {
  const session = await ensureSession(false);
  if (!session.loggedIn) {
    return { ok: false, requiresLogin: true, error: "You need to sign in with Google first." };
  }

  const response = await fetch(`${apiBaseUrl || (await getApiBaseUrl())}/api/v1/watch`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${session.accessToken}`,
    },
    body: JSON.stringify({
      videoId: context.videoId,
      pageType: context.pageType,
      title: context.title,
      url: context.url,
      watchedAt: new Date().toISOString(),
    }),
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload.error || `HTTP ${response.status}`);
  }
  return { ok: true, data: payload };
}

async function fetchStatus({ apiBaseUrl, videoId }) {
  const session = await ensureSession(false);
  if (!session.loggedIn) {
    return { ok: false, requiresLogin: true, error: "You need to sign in with Google first." };
  }

  const response = await fetch(
    `${apiBaseUrl || (await getApiBaseUrl())}/api/v1/status?videoId=${encodeURIComponent(videoId)}`,
    {
      headers: {
        Authorization: `Bearer ${session.accessToken}`,
      },
    },
  );

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload.error || `HTTP ${response.status}`);
  }
  return { ok: true, status: payload };
}

chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === "install") {
    chrome.tabs.create({
      url: chrome.runtime.getURL("onboarding.html"),
    });
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    try {
      if (message?.type === "VIDEL_GET_SESSION") {
        const session = await ensureSession(false);
        sendResponse({ ok: true, session });
        return;
      }

      if (message?.type === "VIDEL_LOGIN") {
        const session = await ensureSession(true);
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
