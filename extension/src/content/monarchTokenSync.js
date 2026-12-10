/**
 * Content Script for app.monarch.com and app.monarchmoney.com.
 * Automatically detects the active Monarch session token from localStorage
 * (Redux persist:root or auth keys) and syncs it to extension storage.
 */

(function initMonarchTokenSync() {
  if (globalThis.__milkweedMonarchTokenSyncLoaded) return;
  globalThis.__milkweedMonarchTokenSyncLoaded = true;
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
        const isMonarchKey =
          lowerKey.startsWith("monarch") ||
          lowerKey === "persist:root" ||
          lowerKey === "auth_token" ||
          lowerKey === "access_token" ||
          lowerKey === "token";
        if (isMonarchKey) {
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
      }
    } catch (_) {}
    return token;
  }

  syncTokenIfPresent();
  setTimeout(syncTokenIfPresent, 1500);

  function readDocumentCookie(name) {
    const prefix = `${name}=`;
    for (const part of (document.cookie || "").split(";")) {
      const trimmed = part.trim();
      if (trimmed.startsWith(prefix)) {
        return decodeURIComponent(trimmed.slice(prefix.length));
      }
    }
    return null;
  }

  browserAPI.runtime?.onMessage?.addListener((message, sender, sendResponse) => {
    if (sender?.id && browserAPI.runtime?.id && sender.id !== browserAPI.runtime.id) return false;
    if (sender?.tab) return false;
    if (message?.type === "READ_MONARCH_TOKEN") {
      const token = extractTokenFromLocalStorage();
      if (token) {
        browserAPI.storage.local.set({ monarch_token: token }).catch?.(() => {});
      }
      sendResponse?.({ token });
      return false;
    }

    if (message?.type === "MONARCH_GQL_PROXY") {
      // Runs inside https://app.monarch.com (same-site with api.monarch.com) so Safari
      // attaches HttpOnly SameSite=Lax `session_id` cookies automatically.
      const runProxy = async () => {
        try {
          const headers = {
            "Accept": "application/json",
            "Content-Type": "application/json",
            "Client-Platform": "web",
          };
          const csrf = readDocumentCookie("csrftoken");
          if (csrf) headers["X-CSRFToken"] = csrf;
          const deviceUuid = readDocumentCookie("monarchDeviceUUID");
          if (deviceUuid) headers["device-uuid"] = deviceUuid;
          if (message.authHeader) headers["Authorization"] = message.authHeader;

          const payload = {
            query: message.query,
            variables: message.variables || {},
          };
          if (message.operationName) {
            payload.operationName = message.operationName;
          }

          // Respect shared 429 cooldown before sending proxy GraphQL requests
          try {
            const cooldownUntil = Number(window.localStorage?.getItem?.("milkweed_monarch_cooldown_until") || 0);
            const waitMs = cooldownUntil - Date.now();
            if (Number.isFinite(waitMs) && waitMs > 0) {
              await new Promise((r) => setTimeout(r, Math.min(waitMs, 8000)));
            }
          } catch (_) {}

          const resp = await fetch("https://api.monarch.com/graphql", {
            method: "POST",
            credentials: "include",
            headers,
            body: JSON.stringify(payload),
          });
          const retryAfter = resp.headers?.get?.("retry-after") || null;
          if (resp.status === 429) {
            try {
              const sec = Number(retryAfter);
              const pauseMs = Number.isFinite(sec) && sec > 0 ? Math.min(sec * 1000, 12000) : 2500;
              const until = Date.now() + pauseMs;
              window.localStorage?.setItem?.("milkweed_monarch_cooldown_until", String(until));
            } catch (_) {}
          }
          const text = await resp.text();
          return {
            ok: resp.ok,
            status: resp.status,
            statusText: resp.statusText,
            retryAfter,
            text,
            origin: window.location.origin,
            hadCsrf: Boolean(csrf),
          };
        } catch (err) {
          return {
            ok: false,
            status: 0,
            statusText: err?.message || String(err),
            text: "",
            origin: window.location.origin,
            hadCsrf: Boolean(readDocumentCookie("csrftoken")),
          };
        }
      };

      // Safari & Firefox require returning a Promise from browser.runtime.onMessage;
      // Chrome uses sendResponse + return true.
      if (typeof globalThis.browser !== "undefined") {
        return runProxy();
      }
      runProxy().then((res) => sendResponse?.(res));
      return true;
    }

    return false;
  });
})();
