/**
 * Content Script for app.monarch.com and app.monarchmoney.com.
 * Automatically detects the active Monarch session token from localStorage
 * (Redux persist:root or auth keys) and syncs it to extension storage.
 */

(function initMonarchTokenSync() {
  const browserAPI = globalThis.browser || globalThis.chrome;
  if (!browserAPI?.storage?.local) return;

  function extractTokenFromStore(store) {
    try {
      const persistRoot = store.getItem("persist:root");
      if (persistRoot) {
        const rootObj = JSON.parse(persistRoot);
        const preferred = ["user", "auth", "session", ...Object.keys(rootObj)];
        const seen = new Set();
        for (const sliceKey of preferred) {
          if (seen.has(sliceKey) || !rootObj[sliceKey]) continue;
          seen.add(sliceKey);
          try {
            const slice =
              typeof rootObj[sliceKey] === "string"
                ? JSON.parse(rootObj[sliceKey])
                : rootObj[sliceKey];
            const cand = slice?.token || slice?.authToken || slice?.accessToken;
            if (typeof cand === "string" && cand.trim().length > 15) {
              return cand.trim();
            }
          } catch (_) {}
        }
      }

      for (const key of ["monarch_token", "token", "authToken", "accessToken", "mm_token"]) {
        const raw = store.getItem(key);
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

  function extractTokenFromLocalStorage() {
    return (
      extractTokenFromStore(window.localStorage) ||
      extractTokenFromStore(window.sessionStorage)
    );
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
  setTimeout(syncTokenIfPresent, 1500);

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
