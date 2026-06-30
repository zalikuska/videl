const STORAGE_KEYS = {
  apiBaseUrl: "videlApiBaseUrl",
  displayName: "videlDisplayName",
};
const DEFAULT_API_BASE = "https://videl.zalikus.org";
const DEFAULT_DISPLAY_NAME = "Yandex user";

const apiBaseUrlInput = document.getElementById("apiBaseUrl");
const displayNameInput = document.getElementById("displayName");
const saveButton = document.getElementById("saveProfile");
const resetButton = document.getElementById("resetProfile");
const checkButton = document.getElementById("check");
const statusEl = document.getElementById("status");
const profileEl = document.getElementById("profile");
const profileNameEl = document.getElementById("profileName");
const profileSubtitleEl = document.getElementById("profileSubtitle");
const avatarEl = document.getElementById("avatar");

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

function setStatus(message, tone = "") {
  statusEl.textContent = message;
  statusEl.className = `status ${tone}`.trim();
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

async function loadSettings() {
  const result = await chrome.storage.sync.get([STORAGE_KEYS.apiBaseUrl, STORAGE_KEYS.displayName]);
  apiBaseUrlInput.value = normalizeApiBaseUrl(result[STORAGE_KEYS.apiBaseUrl]);
  displayNameInput.value = normalizeDisplayName(result[STORAGE_KEYS.displayName]);
}

async function loadSession() {
  const response = await sendMessage({ type: "VIDEL_GET_SESSION" });
  if (!response?.ok) {
    profileEl.hidden = true;
    setStatus(response?.error || "Не удалось получить профиль.", "error");
    return;
  }

  const session = response.session;
  profileEl.hidden = false;
  profileNameEl.textContent = session.profile?.displayName || DEFAULT_DISPLAY_NAME;
  profileSubtitleEl.textContent = `ID: ${String(session.profile?.userId || "").slice(0, 8)}...`;
  avatarEl.src = session.profile?.avatarUrl || "";
  avatarEl.alt = session.profile?.displayName || "Yandex avatar";
  setStatus("Профиль готов.", "ok");
}

async function saveSettings() {
  const apiBaseUrl = normalizeApiBaseUrl(apiBaseUrlInput.value);
  const displayName = normalizeDisplayName(displayNameInput.value);
  await chrome.storage.sync.set({
    [STORAGE_KEYS.apiBaseUrl]: apiBaseUrl,
    [STORAGE_KEYS.displayName]: displayName,
  });
  await sendMessage({ type: "VIDEL_SET_DISPLAY_NAME", displayName });
  setStatus("Сохранено.", "ok");
  await loadSession();
}

async function resetProfile() {
  const response = await sendMessage({ type: "VIDEL_LOGOUT" });
  if (!response?.ok) {
    setStatus(response?.error || "Не удалось сбросить профиль.", "error");
    return;
  }

  const session = response.session;
  displayNameInput.value = session.profile?.displayName || DEFAULT_DISPLAY_NAME;
  setStatus("ID сброшен.", "ok");
  await loadSession();
}

async function checkServer() {
  const baseUrl = normalizeApiBaseUrl(apiBaseUrlInput.value);
  try {
    const response = await fetch(`${baseUrl}/health`);
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    setStatus("Сервер отвечает.", "ok");
  } catch (error) {
    setStatus(`Сервер недоступен: ${error.message}`, "error");
  }
}

saveButton.addEventListener("click", saveSettings);
resetButton.addEventListener("click", resetProfile);
checkButton.addEventListener("click", checkServer);

async function init() {
  await loadSettings();
  await loadSession();
}

init();
