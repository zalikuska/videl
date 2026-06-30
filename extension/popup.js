const STORAGE_KEY = "videlApiBaseUrl";
const DEFAULT_API_BASE = "https://videl.zalikus.org";

const apiBaseUrlInput = document.getElementById("apiBaseUrl");
const saveButton = document.getElementById("save");
const checkButton = document.getElementById("check");
const loginButton = document.getElementById("login");
const logoutButton = document.getElementById("logout");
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
  try {
    const result = await chrome.storage.sync.get([STORAGE_KEY]);
    apiBaseUrlInput.value = normalizeApiBaseUrl(result[STORAGE_KEY]);
  } catch {
    apiBaseUrlInput.value = DEFAULT_API_BASE;
  }
}

async function loadSession() {
  const response = await sendMessage({ type: "VIDEL_GET_SESSION" });
  if (!response?.ok) {
    profileEl.hidden = true;
    setStatus(response?.error || "Не удалось определить аккаунт Chrome.", "error");
    return;
  }

  const session = response.session;
  if (!session?.loggedIn) {
    profileEl.hidden = true;
    profileNameEl.textContent = "Аккаунт не найден";
    profileSubtitleEl.textContent = "Войдите в Chrome под нужным аккаунтом, и расширение подхватит его автоматически.";
    setStatus("Аккаунт Chrome не найден.");
    return;
  }

  profileEl.hidden = false;
  profileNameEl.textContent = session.profile?.displayName || "Chrome user";
  profileSubtitleEl.textContent = session.profile?.email || "Аккаунт Chrome подключен";
  avatarEl.src = session.profile?.avatarUrl || "";
  avatarEl.alt = session.profile?.displayName || "Chrome avatar";
  setStatus("Аккаунт определен и готов к просмотру.", "ok");
}

async function saveSettings() {
  const value = normalizeApiBaseUrl(apiBaseUrlInput.value);
  try {
    await chrome.storage.sync.set({ [STORAGE_KEY]: value });
  } catch {
    // Keep the UI responsive even if sync storage is unavailable.
  }
  setStatus("Сохранено.", "ok");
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

async function login() {
  const response = await sendMessage({ type: "VIDEL_LOGIN" });
  if (!response?.ok) {
    setStatus(response?.error || "Не удалось обновить аккаунт.", "error");
    return;
  }
  await loadSession();
}

async function logout() {
  const response = await sendMessage({ type: "VIDEL_LOGOUT" });
  if (!response?.ok) {
    setStatus(response?.error || "Не удалось очистить кеш.", "error");
    return;
  }
  await loadSession();
}

saveButton.addEventListener("click", saveSettings);
checkButton.addEventListener("click", checkServer);
loginButton.addEventListener("click", login);
logoutButton.addEventListener("click", logout);

async function init() {
  await loadSettings();
  await loadSession();
}

init();
