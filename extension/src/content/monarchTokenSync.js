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

  function collectRedactedDiagnostics(token) {
    const lsKeys = [];
    let persistRootSlices = null;
    try {
      for (let i = 0; i < window.localStorage.length; i++) {
        const k = window.localStorage.key(i);
        if (!k) continue;
        const v = window.localStorage.getItem(k) || "";
        lsKeys.push(`${k}(${v.length})`);
      }
      const pr = window.localStorage.getItem("persist:root");
      if (pr) {
        const rootObj = JSON.parse(pr);
        persistRootSlices = {};
        for (const [sk, sv] of Object.entries(rootObj)) {
          try {
            const parsed = typeof sv === "string" ? JSON.parse(sv) : sv;
            persistRootSlices[sk] = parsed && typeof parsed === "object" ? Object.keys(parsed).slice(0, 15) : typeof parsed;
          } catch (_) {
            persistRootSlices[sk] = `str(${String(sv).length})`;
          }
        }
      }
    } catch (e) {
      lsKeys.push(`err:${e?.message || e}`);
    }

    const ssKeys = [];
    try {
      for (let i = 0; i < window.sessionStorage.length; i++) {
        const k = window.sessionStorage.key(i);
        if (!k) continue;
        const v = window.sessionStorage.getItem(k) || "";
        ssKeys.push(`${k}(${v.length})`);
      }
    } catch (_) {}

    const cookieNames = (document.cookie || "")
      .split(";")
      .map(p => p.trim().split("=")[0])
      .filter(Boolean);

    return {
      injectedAt: new Date().toISOString(),
      origin: window.location.origin,
      pathname: window.location.pathname,
      localStorageKeys: lsKeys.slice(0, 40),
      persistRootSlices,
      sessionStorageKeys: ssKeys.slice(0, 20),
      documentCookieNames: cookieNames.slice(0, 30),
      extractedTokenFound: Boolean(token),
      extractedTokenLength: token ? token.length : 0,
      extractedTokenPrefix: token ? token.slice(0, 4) : null,
    };
  }

  async function syncTokenIfPresent() {
    const token = extractTokenFromLocalStorage();
    try {
      const diag = collectRedactedDiagnostics(token);
      await browserAPI.storage.local.set({ monarch_sync_diag: diag });
    } catch (_) {}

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
