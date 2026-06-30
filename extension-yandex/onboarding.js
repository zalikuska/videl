const loginButton = document.getElementById("login");
const openPopupButton = document.getElementById("openPopup");
const statusEl = document.getElementById("status");
const profileEl = document.getElementById("profile");
const profileNameEl = document.getElementById("profileName");
const profileSubtitleEl = document.getElementById("profileSubtitle");
const avatarEl = document.getElementById("avatar");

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

function setStatus(text) {
  statusEl.textContent = text;
}

async function refreshSession() {
  const response = await sendMessage({ type: "VIDEL_GET_SESSION" });
  if (!response?.ok) {
    profileEl.hidden = true;
    setStatus(response?.error || "Не удалось получить профиль.");
    return;
  }

  profileEl.hidden = false;
  profileNameEl.textContent = response.session.profile?.displayName || "Yandex user";
  profileSubtitleEl.textContent = `ID: ${String(response.session.profile?.userId || "").slice(0, 8)}...`;
  avatarEl.src = response.session.profile?.avatarUrl || "";
  avatarEl.alt = response.session.profile?.displayName || "Yandex avatar";
  setStatus("Готово. Профиль определен.");
}

async function login() {
  const response = await sendMessage({ type: "VIDEL_LOGIN" });
  if (!response?.ok) {
    setStatus(response?.error || "Не удалось обновить профиль.");
    return;
  }
  await refreshSession();
}

loginButton.addEventListener("click", login);
openPopupButton.addEventListener("click", () => {
  chrome.tabs.create({
    url: chrome.runtime.getURL("popup.html"),
  });
});

refreshSession();
