/**
 * Content Script for app.monarchmoney.com.
 * Automatically detects the active Monarch Money session token from localStorage
 * (Redux persist:root) and syncs it to local extension storage for zero-copy auth.
 */

(function initMonarchTokenSync() {
  const browserAPI = globalThis.browser || globalThis.chrome;
  if (!browserAPI?.storage?.local) return;

  function extractTokenFromLocalStorage() {
    try {
      const persistRoot = window.localStorage.getItem("persist:root");
      if (persistRoot) {
        const rootObj = JSON.parse(persistRoot);
        for (const sliceKey of ["user", "auth", "session"]) {
          if (!rootObj[sliceKey]) continue;
          const slice =
            typeof rootObj[sliceKey] === "string"
              ? JSON.parse(rootObj[sliceKey])
              : rootObj[sliceKey];
          const cand = slice?.token || slice?.authToken || slice?.accessToken;
          if (typeof cand === "string" && cand.trim().length > 15) {
            return cand.trim();
          }
        }
      }

      for (const key of ["monarch_token", "token", "authToken", "mm_token"]) {
        const raw = window.localStorage.getItem(key);
        if (!raw) continue;
        const cleaned = raw.replace(/^"|"$/g, "").trim();
        if (cleaned.length > 15 && !cleaned.startsWith("{")) {
          return cleaned;
        }
      }
    } catch (_) {
      // Ignore storage access or JSON parse errors
    }
    return null;
  }

  async function syncTokenIfPresent() {
    const token = extractTokenFromLocalStorage();
    if (!token) return null;
    try {
      const existing = await browserAPI.storage.local.get("monarch_token");
      if (existing?.monarch_token !== token) {
        await browserAPI.storage.local.set({ monarch_token: token });
        browserAPI.runtime?.sendMessage?.({ type: "UPDATE_BADGE" });
      }
    } catch (_) {}
    return token;
  }

  syncTokenIfPresent();

  browserAPI.runtime?.onMessage?.addListener((message, _sender, sendResponse) => {
    if (message?.type === "READ_MONARCH_TOKEN") {
      const token = extractTokenFromLocalStorage();
      if (token) {
        browserAPI.storage.local.set({ monarch_token: token }).catch?.(() => {});
      }
      sendResponse?.({ token });
      return false;
    }
    return false;
  });
})();
