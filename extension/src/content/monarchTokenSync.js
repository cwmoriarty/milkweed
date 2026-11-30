/**
 * Content Script for app.monarch.com and app.monarchmoney.com.
 * Automatically detects the active Monarch session token from localStorage
 * (Redux persist:root or auth keys) and syncs it to extension storage.
 */

(function initMonarchTokenSync() {
  const browserAPI = globalThis.browser || globalThis.chrome;
  if (!browserAPI?.storage?.local) return;

  const TOKEN_KEYS = new Set([
    "token",
    "authtoken",
    "accesstoken",
    "access_token",
    "idtoken",
    "id_token",
    "sessiontoken",
    "jwt",
  ]);

  function findTokenDeep(obj, depth = 0) {
    if (!obj || depth > 5) return null;
    if (typeof obj === "string") {
      const trimmed = obj.trim();
      if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith('"') && trimmed.endsWith('"'))) {
        try {
          return findTokenDeep(JSON.parse(trimmed), depth + 1);
        } catch (_) {
          return null;
        }
      }
      return null;
    }
    if (typeof obj !== "object") return null;

    for (const [k, v] of Object.entries(obj)) {
      if (TOKEN_KEYS.has(k.toLowerCase()) && typeof v === "string") {
        const cand = v.trim();
        if (cand.length >= 20 && !cand.startsWith("http") && cand !== "null" && cand !== "undefined") {
          return cand;
        }
      }
    }
    for (const v of Object.values(obj)) {
      if (v && (typeof v === "object" || typeof v === "string")) {
        const found = findTokenDeep(v, depth + 1);
        if (found) return found;
      }
    }
    return null;
  }

  function extractTokenFromStore(store) {
    try {
      if (!store) return null;
      const persistRoot = store.getItem("persist:root");
      if (persistRoot) {
        const found = findTokenDeep(persistRoot, 0);
        if (found) return found;
      }

      for (let i = 0; i < store.length; i++) {
        const key = store.key(i);
        if (!key) continue;
        const raw = store.getItem(key);
        if (!raw) continue;
        const lowerKey = key.toLowerCase();
        if (lowerKey.includes("token") || lowerKey.includes("auth") || lowerKey.includes("session") || lowerKey.startsWith("persist:")) {
          const cleaned = raw.replace(/^"|"$/g, "").trim();
          if (cleaned.length >= 20 && !cleaned.startsWith("{") && !cleaned.startsWith("[") && !cleaned.startsWith("http")) {
            return cleaned;
          }
          const deep = findTokenDeep(raw, 0);
          if (deep) return deep;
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
