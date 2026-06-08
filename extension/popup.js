const STORAGE_KEY = "videlApiBaseUrl";
const DEFAULT_API_BASE = "http://localhost:8787";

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
  const result = await chrome.storage.sync.get([STORAGE_KEY]);
  apiBaseUrlInput.value = result[STORAGE_KEY] || DEFAULT_API_BASE;
}

async function loadSession() {
  const response = await sendMessage({ type: "VIDEL_GET_SESSION" });
  if (!response?.ok) {
    profileEl.hidden = true;
    setStatus(response?.error || "Не удалось получить статус входа.", "error");
    return;
  }

  const session = response.session;
  if (!session?.loggedIn) {
    profileEl.hidden = true;
    profileNameEl.textContent = "Не выполнен вход";
    profileSubtitleEl.textContent = "Нажмите «Войти через Google».";
    setStatus("Вход не выполнен.");
    return;
  }

  profileEl.hidden = false;
  profileNameEl.textContent = session.profile?.displayName || "Google user";
  profileSubtitleEl.textContent = session.profile?.email || "Аккаунт Google подключен";
  avatarEl.src = session.profile?.avatarUrl || "";
  avatarEl.alt = session.profile?.displayName || "Google avatar";
  setStatus("Вы вошли и готовы к просмотру.", "ok");
}

async function saveSettings() {
  const value = apiBaseUrlInput.value.trim() || DEFAULT_API_BASE;
  await chrome.storage.sync.set({ [STORAGE_KEY]: value });
  setStatus("Сохранено.", "ok");
}

async function checkServer() {
  const baseUrl = apiBaseUrlInput.value.trim() || DEFAULT_API_BASE;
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
    setStatus(response?.error || "Не удалось войти.", "error");
    return;
  }
  await loadSession();
}

async function logout() {
  const response = await sendMessage({ type: "VIDEL_LOGOUT" });
  if (!response?.ok) {
    setStatus(response?.error || "Не удалось выйти.", "error");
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
