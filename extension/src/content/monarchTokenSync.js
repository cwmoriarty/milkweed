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

  const ALLOWED_ORIGINS = new Set(["https://app.monarch.com", "https://app.monarchmoney.com"]);
  const pageOrigin = String(window.location?.origin || "");
  if (!ALLOWED_ORIGINS.has(pageOrigin)) return;

  const COOLDOWN_LS_KEY = "milkweed_monarch_cooldown_until";
  const COOLDOWN_STORAGE_KEY = "monarch_rate_limit_until";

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
  const PERSIST_AUTH_SLICES = new Set(["user", "auth", "session"]);
  const TOP_LEVEL_TOKEN_KEYS = new Set([
    "auth_token",
    "access_token",
    "id_token",
    "token",
    "monarch_token",
    "monarch_auth_token",
    "monarchtoken",
    "monarchauthtoken",
  ]);
  const NON_TOKEN_KEY_RE = /(?:device|uuid|csrf|xsrf|profile|prefs|cooldown|milkweed)/i;

  function getGraphqlEndpoint() {
    if (pageOrigin === "https://app.monarchmoney.com") {
      return "https://api.monarchmoney.com/graphql";
    }
    return "https://api.monarch.com/graphql";
  }

  function parseRetryAfterMs(headerVal, fallbackMs = 2500) {
    if (headerVal != null && headerVal !== "") {
      const sec = Number(headerVal);
      if (Number.isFinite(sec) && sec > 0) return Math.min(Math.max(Math.round(sec * 1000), 250), 60_000);
      const dt = Date.parse(String(headerVal));
      if (!Number.isNaN(dt) && dt > Date.now()) return Math.min(Math.max(dt - Date.now(), 250), 60_000);
    }
    return fallbackMs;
  }

  function writeMonotonicCooldown(untilMs) {
    if (!Number.isFinite(untilMs) || untilMs <= Date.now()) return;
    let merged = untilMs;
    try {
      const existingLs = Number(window.localStorage?.getItem?.(COOLDOWN_LS_KEY) || 0);
      if (Number.isFinite(existingLs) && existingLs > merged) merged = existingLs;
      window.localStorage?.setItem?.(COOLDOWN_LS_KEY, String(merged));
    } catch (_) {}
    try {
      Promise.resolve(browserAPI.storage.local.get?.(COOLDOWN_STORAGE_KEY))
        .then((res) => {
          const stored = Number(res?.[COOLDOWN_STORAGE_KEY] || 0);
          const next = Math.max(merged, Number.isFinite(stored) ? stored : 0);
          if (next > stored) {
            return browserAPI.storage.local.set({ [COOLDOWN_STORAGE_KEY]: next });
          }
        })
        .catch(() => {});
    } catch (_) {}
  }

  async function readSharedCooldownUntil() {
    let until = 0;
    try {
      const lsVal = Number(window.localStorage?.getItem?.(COOLDOWN_LS_KEY) || 0);
      if (Number.isFinite(lsVal) && lsVal > until) until = lsVal;
    } catch (_) {}
    try {
      const res = await browserAPI.storage.local.get?.(COOLDOWN_STORAGE_KEY);
      const stVal = Number(res?.[COOLDOWN_STORAGE_KEY] || 0);
      if (Number.isFinite(stVal) && stVal > until) until = stVal;
    } catch (_) {}
    return until;
  }

  // Bridge extension storage cooldowns into app.monarch.com localStorage monotonically
  try {
    browserAPI.storage?.onChanged?.addListener?.((changes, area) => {
      if (area && area !== "local") return;
      const next = Number(changes?.[COOLDOWN_STORAGE_KEY]?.newValue || 0);
      if (Number.isFinite(next) && next > Date.now()) {
        try {
          const cur = Number(window.localStorage?.getItem?.(COOLDOWN_LS_KEY) || 0);
          if (next > cur) window.localStorage?.setItem?.(COOLDOWN_LS_KEY, String(next));
        } catch (_) {}
      }
    });
  } catch (_) {}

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
      if (NON_TOKEN_KEY_RE.test(k)) continue;
      if (TOKEN_KEYS.has(k.toLowerCase()) && typeof v === "string") {
        const cand = v.trim();
        if (cand.length >= 20 && !cand.startsWith("http") && cand !== "null" && cand !== "undefined") {
          return cand;
        }
      }
    }
    for (const [k, v] of Object.entries(obj)) {
      if (NON_TOKEN_KEY_RE.test(k)) continue;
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
        try {
          const rootObj = JSON.parse(persistRoot);
          if (rootObj && typeof rootObj === "object") {
            for (const sliceName of PERSIST_AUTH_SLICES) {
              if (rootObj[sliceName]) {
                const found = findTokenDeep(rootObj[sliceName], 0);
                if (found) return found;
              }
            }
          }
        } catch (_) {}
      }

      for (let i = 0; i < store.length; i++) {
        const key = store.key(i);
        if (!key) continue;
        const lowerKey = key.toLowerCase();
        if (NON_TOKEN_KEY_RE.test(lowerKey)) continue;
        if (!TOP_LEVEL_TOKEN_KEYS.has(lowerKey)) continue;
        const raw = store.getItem(key);
        if (!raw) continue;
        const cleaned = raw.replace(/^"|"$/g, "").trim();
        if (cleaned.length >= 20 && !cleaned.startsWith("{") && !cleaned.startsWith("[") && !cleaned.startsWith("http")) {
          return cleaned;
        }
        const deep = findTokenDeep(raw, 0);
        if (deep) return deep;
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
    const firstSegment = "/" + String(window.location?.pathname || "").replace(/^\/+/, "").split("/")[0];
    const cookieNames = (document.cookie || "")
      .split(";")
      .map(p => p.trim().split("=")[0])
      .filter(n => n && /^(csrftoken|session|monarch)/i.test(n));

    return {
      injectedAt: new Date().toISOString(),
      origin: pageOrigin,
      routeRoot: firstSegment,
      hasAuthCookies: cookieNames.length > 0,
      extractedTokenFound: Boolean(token),
      extractedTokenLength: token ? token.length : 0,
    };
  }

  function isLoginOrAuthGateRoute() {
    const p = String(window.location?.pathname || "");
    return /^\/(?:login|signup|welcome|reset-password|logged-out)\b/i.test(p);
  }

  async function syncTokenIfPresent() {
    const token = extractTokenFromLocalStorage();
    try {
      const stored = await browserAPI.storage.local.get(["monarch_token", "debug_mode"]);
      if (stored?.debug_mode === true) {
        const diag = collectRedactedDiagnostics(token);
        await browserAPI.storage.local.set({ monarch_sync_diag: diag });
      }
      if (!token) {
        // Only clear a saved token / cached profile scope when explicitly on Monarch's signed-out login/welcome gate;
        // cookie-authenticated Monarch tabs (/dashboard, /transactions) omit localStorage tokens.
        if (isLoginOrAuthGateRoute()) {
          try { window.localStorage?.removeItem?.("milkweed_monarch_profile_id"); } catch (_) {}
          if (stored?.monarch_token) {
            await browserAPI.storage.local.remove?.("monarch_token");
          }
        }
        return null;
      }
      if (stored?.monarch_token !== token) {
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

  function isTrustedExtensionSender(sender) {
    if (!sender || typeof sender !== "object") return false;
    const runtimeId = browserAPI.runtime?.id;
    if (runtimeId && sender.id && sender.id !== runtimeId) return false;
    const rawUrl = String(sender.url || sender.origin || sender.tab?.url || "");
    if (rawUrl) {
      if (/^(?:https?|file|about|data|blob|ftp):/i.test(rawUrl)) return false;
      const extBase = String(browserAPI.runtime?.getURL?.("") || "").replace(/\/+$/, "");
      if (extBase) {
        const lowerRaw = rawUrl.toLowerCase();
        const lowerBase = extBase.toLowerCase();
        if (lowerRaw !== lowerBase && !lowerRaw.startsWith(`${lowerBase}/`)) return false;
      }
      return true;
    }
    if (!runtimeId || sender.id !== runtimeId) return false;
    if (sender.tab) return false;
    return true;
  }

  browserAPI.runtime?.onMessage?.addListener((message, sender, sendResponse) => {
    if (!isTrustedExtensionSender(sender)) return false;
    if (message?.type === "READ_MONARCH_TOKEN") {
      const token = extractTokenFromLocalStorage();
      if (token) {
        browserAPI.storage.local.set({ monarch_token: token }).catch?.(() => {});
      } else if (isLoginOrAuthGateRoute()) {
        browserAPI.storage.local.remove?.("monarch_token")?.catch?.(() => {});
      }
      sendResponse?.({ token });
      return false;
    }

    if (message?.type === "MONARCH_GQL_PROXY") {
      // Runs inside https://app.monarch.com or https://app.monarchmoney.com (same-site with API)
      // so Safari attaches HttpOnly SameSite=Lax `session_id` cookies automatically.
      const runProxy = async () => {
        const controller = typeof AbortController === "function" ? new AbortController() : null;
        const timer = controller ? setTimeout(() => controller.abort(), 25_000) : null;
        try {
          const headers = {
            "Accept": "application/json",
            "Content-Type": "application/json",
            "Client-Platform": "web",
            "Monarch-Client": "monarch-core-web-app-graphql",
          };
          const csrf = readDocumentCookie("csrftoken") || (typeof message.csrfToken === "string" ? message.csrfToken.trim() : "");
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

          // Respect shared 429 cooldown across storage.local and page localStorage
          try {
            const cooldownUntil = await readSharedCooldownUntil();
            const waitMs = cooldownUntil - Date.now();
            if (Number.isFinite(waitMs) && waitMs > 0) {
              await new Promise((r) => setTimeout(r, Math.min(waitMs, 8000)));
            }
          } catch (_) {}

          const resp = await fetch(getGraphqlEndpoint(), {
            method: "POST",
            credentials: "include",
            headers,
            body: JSON.stringify(payload),
            signal: controller?.signal,
          });
          const retryAfter = resp.headers?.get?.("retry-after") || null;
          if (resp.status === 429) {
            writeMonotonicCooldown(Date.now() + parseRetryAfterMs(retryAfter, 2500));
          }
          const text = await resp.text();
          return {
            ok: resp.ok,
            status: resp.status,
            statusText: resp.statusText,
            retryAfter,
            text,
            origin: pageOrigin,
            hadCsrf: Boolean(csrf),
          };
        } catch (err) {
          return {
            ok: false,
            status: 0,
            statusText: err?.name === "AbortError" ? "Request timed out" : (err?.message || String(err)),
            text: "",
            origin: pageOrigin,
            hadCsrf: Boolean(readDocumentCookie("csrftoken")),
          };
        } finally {
          if (timer) clearTimeout(timer);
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
