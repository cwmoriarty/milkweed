/**
 * Same-Site Fetch & Session Proxy Content Script for Target, Walmart, and Costco.
 * Allows browser extensions to include SameSite=Lax / HttpOnly session cookies
 * and read SPA session state (such as Costco's localStorage idToken/clientID)
 * from an already-open retailer tab after host permission has been granted.
 */

(function initRetailerSameSiteProxy() {
  if (globalThis.__milkweedRetailerProxyLoaded) return;
  globalThis.__milkweedRetailerProxyLoaded = true;

  const browserAPI = globalThis.browser || globalThis.chrome;
  if (!browserAPI?.runtime?.onMessage) return;

  const ALLOWED_ROOTS = ["target.com", "walmart.com", "costco.com"];
  const JWT_RE = /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

  function getMatchedRoot(hostname) {
    const host = String(hostname || "").toLowerCase();
    return ALLOWED_ROOTS.find(root => host === root || host.endsWith(`.${root}`)) || null;
  }

  function isHttpsPage() {
    const loc = globalThis.location;
    if (!loc) return false;
    if (loc.protocol) return loc.protocol === "https:";
    if (loc.href) return String(loc.href).startsWith("https://");
    return false;
  }

  function isAllowedRetailerPath(root, pathname) {
    const p = String(pathname || "");
    if (root === "target.com") {
      return (
        p.startsWith("/post_orders") ||
        p.startsWith("/guest_order_aggregations") ||
        p.startsWith("/guest_profile") ||
        p === "/orders" ||
        p.startsWith("/orders/")
      );
    }
    if (root === "walmart.com") {
      return p.startsWith("/orchestra/") || p === "/orders" || p.startsWith("/orders/");
    }
    if (root === "costco.com") {
      return p.startsWith("/ebusiness/order/v1/orders/graphql");
    }
    return false;
  }

  function isJwtFresh(token) {
    const clean = String(token || "").trim().replace(/^"|"$/g, "");
    if (!JWT_RE.test(clean)) return false;
    try {
      const payloadB64 = clean.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
      const padded = payloadB64 + "=".repeat((4 - (payloadB64.length % 4)) % 4);
      const payload = JSON.parse(atob(padded));
      if (typeof payload?.exp === "number") {
        return payload.exp * 1000 > Date.now() + 30_000;
      }
      return true;
    } catch (_) {
      return true;
    }
  }

  const COSTCO_MSAL_TOKEN_URL =
    "https://signin.costco.com/e0714dd4-784d-46d6-a278-3e29553483eb/b2c_1a_sso_wcs_signup_signin_201/oauth2/v2.0/token";
  const COSTCO_DEFAULT_MSAL_CLIENT_ID = "a3a5186b-7c89-4b4c-93a8-dd604e930757";

  function extractCostcoSessionOnce() {
    let idToken = null;
    let clientID = null;
    let warehouseNumber = null;
    let refreshToken = null;
    let msalClientId = null;
    let accountEmail = null;

    const stores = [];
    try { if (globalThis.localStorage) stores.push(globalThis.localStorage); } catch (_) {}
    try { if (globalThis.sessionStorage) stores.push(globalThis.sessionStorage); } catch (_) {}

    const directTokenKeys = ["idToken", "id_token", "costco_id_token", "accessToken", "access_token"];
    const directRefreshKeys = ["refreshToken", "refresh_token", "costco_refresh_token"];
    const directClientKeys = [
      "clientID",
      "clientId",
      "costco_client_id",
      "wcs_client_id",
      "C_WCS_CLIENT_ID",
      "WC_CLIENT_ID",
    ];

    for (const store of stores) {
      for (const key of directTokenKeys) {
        try {
          const rawVal = store.getItem(key);
          const cleanVal = rawVal ? rawVal.trim().replace(/^"|"$/g, "") : "";
          if (cleanVal.length > 20 && JWT_RE.test(cleanVal) && isJwtFresh(cleanVal)) {
            idToken = idToken || cleanVal;
          }
        } catch (_) {}
      }
      for (const key of directRefreshKeys) {
        try {
          const val = store.getItem(key);
          if (val && val.length > 20) {
            refreshToken = refreshToken || val.replace(/^"|"$/g, "");
          }
        } catch (_) {}
      }
      for (const key of directClientKeys) {
        try {
          const val = store.getItem(key);
          if (val && val.length >= 8) {
            clientID = clientID || val.replace(/^"|"$/g, "");
          }
        } catch (_) {}
      }
      try {
        const wh = store.getItem("warehouseNumber") || store.getItem("deliveryWarehouseNumber");
        if (wh && /^\d{1,6}$/.test(wh.replace(/^"|"$/g, ""))) {
          warehouseNumber = warehouseNumber || wh.replace(/^"|"$/g, "");
        }
      } catch (_) {}
    }

    // Fallback: scan all storage entries for MSAL / Azure AD B2C / OIDC tokens (including RefreshToken) and clientID
    if (!idToken || !clientID || !refreshToken) {
      let fallbackJwt = null;
      for (const store of stores) {
        let len = 0;
        try { len = store.length; } catch (_) { len = 0; }
        for (let i = 0; i < len; i++) {
          let key = "";
          let raw = "";
          try {
            key = store.key(i) || "";
            raw = store.getItem(key) || "";
          } catch (_) {
            continue;
          }
          if (!raw) continue;
          const trimmed = raw.trim().replace(/^"|"$/g, "");

          if (!clientID && /client[_-]?id|wcs.*client/i.test(key) && /^[A-Za-z0-9_-]{8,64}$/.test(trimmed)) {
            clientID = trimmed;
          }

          if (!refreshToken && /refreshtoken|refresh_token/i.test(key) && !raw.startsWith("{") && trimmed.length > 20) {
            refreshToken = trimmed;
          }

          if (trimmed.length >= 20) {
            if (!idToken && JWT_RE.test(trimmed) && isJwtFresh(trimmed)) {
              if (/idtoken|id_token/i.test(key)) {
                idToken = trimmed;
              } else {
                fallbackJwt = fallbackJwt || trimmed;
              }
              continue;
            }
            if (raw.startsWith("{")) {
              try {
                const obj = JSON.parse(raw);
                if (!accountEmail && typeof obj?.username === "string" && obj.username.includes("@")) {
                  accountEmail = obj.username.trim().toLowerCase();
                }
                const credType = String(obj?.credentialType || "").toLowerCase();
                if (credType === "refreshtoken" && typeof obj?.secret === "string" && obj.secret.length > 20) {
                  refreshToken = refreshToken || obj.secret;
                  if (typeof obj?.clientId === "string" && obj.clientId.length >= 8) {
                    msalClientId = msalClientId || obj.clientId;
                  }
                  continue;
                }
                if (!refreshToken) {
                  const rawRt = obj?.refresh_token || obj?.refreshToken || null;
                  if (typeof rawRt === "string" && rawRt.length > 20) {
                    refreshToken = rawRt;
                  }
                }
                if (!clientID && credType !== "idtoken" && credType !== "accesstoken") {
                  const objClient = obj?.clientID || obj?.wcsClientId || (!credType ? obj?.clientId : null) || null;
                  if (typeof objClient === "string" && objClient.length >= 8) {
                    clientID = objClient;
                  }
                }
                const candidate =
                  (credType === "idtoken" ? obj.secret : null) ||
                  obj?.idToken ||
                  obj?.id_token ||
                  obj?.secret ||
                  obj?.token ||
                  obj?.accessToken ||
                  null;
                if (
                  !idToken &&
                  typeof candidate === "string" &&
                  candidate.length > 20 &&
                  JWT_RE.test(candidate) &&
                  isJwtFresh(candidate)
                ) {
                  if (/idtoken|id_token/i.test(String(obj?.credentialType || key))) {
                    idToken = candidate;
                  } else {
                    fallbackJwt = fallbackJwt || candidate;
                  }
                }
              } catch (_) {}
            }
          }
        }
      }
      idToken = idToken || fallbackJwt;
    }

    if (!clientID) {
      try {
        const cookieStr = String(globalThis.document?.cookie || "");
        const m = cookieStr.match(/(?:^|;\s*)(?:C_WCS_CLIENT_ID|clientID|client_id)=([^;]+)/i);
        if (m && m[1] && decodeURIComponent(m[1]).trim().length >= 8) {
          clientID = decodeURIComponent(m[1]).trim();
        }
      } catch (_) {}
    }

    return {
      ok: true,
      idToken: idToken || null,
      clientID: clientID || null,
      warehouseNumber: warehouseNumber || null,
      refreshToken: refreshToken || null,
      msalClientId: msalClientId || null,
      accountEmail: accountEmail || null,
      url: String(globalThis.location?.href || ""),
    };
  }

  async function refreshCostcoIdTokenViaMsal(refreshToken, msalClientId) {
    if (!refreshToken || typeof fetch !== "function") return null;
    try {
      const body = new URLSearchParams({
        client_id: msalClientId || COSTCO_DEFAULT_MSAL_CLIENT_ID,
        scope: "openid profile offline_access",
        grant_type: "refresh_token",
        refresh_token: refreshToken,
      }).toString();
      const resp = await fetch(COSTCO_MSAL_TOKEN_URL, {
        method: "POST",
        credentials: "omit",
        headers: {
          Accept: "application/json, */*",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body,
      });
      if (!resp?.ok) return null;
      const text = await resp.text();
      const data = text ? JSON.parse(text) : null;
      const freshToken = data?.id_token || data?.access_token || null;
      if (typeof freshToken === "string" && freshToken.length > 20) {
        return freshToken;
      }
    } catch (_) {}
    return null;
  }

  async function extractCostcoSession() {
    const attemptedRefreshTokens = new Set();
    const tryRefreshOnce = async (rt, clientId) => {
      if (!rt || attemptedRefreshTokens.has(rt)) return null;
      attemptedRefreshTokens.add(rt);
      return await refreshCostcoIdTokenViaMsal(rt, clientId);
    };

    let snap = extractCostcoSessionOnce();
    if (!snap.idToken && snap.refreshToken) {
      const refreshed = await tryRefreshOnce(snap.refreshToken, snap.msalClientId);
      if (refreshed) {
        snap.idToken = refreshed;
      }
    }
    if (!snap.idToken && globalThis.document) {
      const deadline = Date.now() + 4200;
      while (Date.now() < deadline) {
        if (/signin|LogonForm/i.test(String(globalThis.location?.href || ""))) break;
        await new Promise((r) => setTimeout(r, 200));
        snap = extractCostcoSessionOnce();
        if (snap.idToken) break;
        if (snap.refreshToken) {
          const refreshed = await tryRefreshOnce(snap.refreshToken, snap.msalClientId);
          if (refreshed) {
            snap.idToken = refreshed;
            break;
          }
        }
      }
    }
    return {
      ok: true,
      idToken: snap.idToken || null,
      clientID: snap.clientID || null,
      warehouseNumber: snap.warehouseNumber || null,
      accountEmail: snap.accountEmail || null,
      url: snap.url,
    };
  }

  function scrapeCostcoDomOrders() {
    const doc = globalThis.document;
    if (!doc) return { ok: true, orders: [] };
    const orders = [];
    const cards = doc.querySelectorAll(
      "[data-automation-id*='order' i], [automation-id*='order' i], [data-automation-id*='receipt' i], [automation-id*='receipt' i], .order-item, .order-history-row, tr.myaccount-orders, [class*='OrderCard'], [class*='receipt' i], [class*='MuiPaper-root']"
    );
    const seen = new Set();
    for (const card of cards) {
      const text = (card.textContent || "").replace(/\s+/g, " ").trim();
      if (!text || text.length > 4000) continue;
      const isWarehouseCard = /\bIn-Warehouse\b/i.test(text);
      const totalMatch =
        text.match(/Total\s*\$([0-9]{1,3}(?:,[0-9]{3})*\.\d{2})/i) ||
        text.match(/\$([0-9]{1,3}(?:,[0-9]{3})*\.\d{2})/);
      const dateMatch = text.match(
        /\b(\d{1,2}\/\d{1,2}\/\d{4}(?:\s*-\s*\d{1,2}:\d{2}\s*(?:am|pm))?|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2},\s+\d{4})\b/i
      );
      if (!totalMatch || !dateMatch) continue;
      const idMatch =
        text.match(/(?:Order|Confirmation|Transaction|Receipt)\s*#?\s*:?\s*((?=[A-Z0-9-]*\d)[A-Z0-9-]{5,28})\b/i) ||
        text.match(/\b(\d{16,26})\b/) ||
        text.match(/\b(\d{8,22})\b/);
      const orderNumber = idMatch
        ? idMatch[1]
        : `${dateMatch[1].replace(/\s+/g, "")}-${totalMatch[1]}`;
      if (seen.has(orderNumber)) continue;
      seen.add(orderNumber);

      const items = [];
      const itemEls = card.querySelectorAll(
        "[data-automation-id*='product' i], [automation-id*='description' i], .item-description, a[href*='.product.']"
      );
      for (const el of itemEls) {
        const name = (el.textContent || "").replace(/\s+/g, " ").trim();
        if (name && name.length > 2) items.push({ itemDescription: name });
      }
      orders.push({
        orderNumber,
        receiptType: isWarehouseCard ? "In-Warehouse" : undefined,
        orderPlacedDate: dateMatch[1],
        orderTotal: parseFloat(totalMatch[1].replace(/,/g, "")),
        items,
      });
    }
    return { ok: true, orders, url: String(globalThis.location?.href || "") };
  }

  function hasFreshTargetMemberIdToken() {
    try {
      const rawCookie = String(globalThis.document?.cookie || "");
      const m = rawCookie.match(/(?:^|;\s*)(?:stage_tdc-|gcp_dev-)?idToken=([^;]+)/);
      if (!m || !m[1]) return false;
      const val = decodeURIComponent(m[1]).trim();
      if (!JWT_RE.test(val)) return false;
      const payloadB64 = val.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
      const padded = payloadB64 + "=".repeat((4 - (payloadB64.length % 4)) % 4);
      const payload = JSON.parse(atob(padded));
      const sut = String(payload?.sut ?? payload?.subjectType ?? "").toUpperCase();
      if (sut === "G") return false;
      if (typeof payload?.exp === "number" && payload.exp * 1000 < Date.now() + 5_000) {
        return false;
      }
      return true;
    } catch (_) {
      return false;
    }
  }

  async function extractTargetSession() {
    // Give Target's on-load AUTH_INIT (`gsp.target.com` refresh_token exchange) up to 2.2s
    // to write a fresh non-guest `idToken` cookie when a background `/orders` tab first opens.
    if (globalThis.document && !hasFreshTargetMemberIdToken()) {
      const deadline = Date.now() + 2200;
      while (Date.now() < deadline) {
        if (/\/login\b/i.test(String(globalThis.location?.pathname || ""))) break;
        await new Promise((r) => setTimeout(r, 150));
        if (hasFreshTargetMemberIdToken()) break;
      }
    }

    let apiKey = null;
    try {
      const mainCfgKey = globalThis.__CONFIG__?.services?.apiPlatform?.apiKey;
      if (typeof mainCfgKey === "string" && /^[a-zA-Z0-9_-]{24,64}$/.test(mainCfgKey)) {
        apiKey = mainCfgKey;
      }
    } catch (_) {}

    if (!apiKey && globalThis.document?.querySelectorAll) {
      for (const scriptEl of globalThis.document.querySelectorAll("script")) {
        const txt = scriptEl.textContent || "";
        if (!txt || (!txt.includes("apiPlatform") && !txt.includes("__CONFIG__"))) continue;
        const m =
          txt.match(/apiPlatform\\?":\{[\s\S]{0,6000}?\\?"apiKey\\?":\\?"([a-fA-F0-9]{32,64})\\?"/) ||
          txt.match(/\\?"apiKey\\?":\\?"([a-fA-F0-9]{32,64})\\?"/);
        if (m && m[1]) {
          apiKey = m[1];
          break;
        }
      }
    }

    return {
      ok: true,
      apiKey,
      hasFreshIdToken: hasFreshTargetMemberIdToken(),
      url: String(globalThis.location?.href || ""),
    };
  }

  function scrapeTargetDomOrders() {
    const doc = globalThis.document;
    if (!doc) return { ok: true, orders: [] };
    const orders = [];
    const seen = new Set();
    const cards = doc.querySelectorAll(
      '[data-test="store-order-details-link"], [data-test="order-details-link"], [data-test="order-card"], [class*="orderCard"]'
    );
    for (const card of cards) {
      const text = (card.textContent || "").replace(/\s+/g, " ").trim();
      if (!text) continue;
      const link =
        card.querySelector('a[href*="/orders/"]') ||
        (card.tagName === "A" ? card : null);
      const href = link?.getAttribute?.("href") || "";
      const storeMatch = href.match(/\/orders\/stores\/([0-9A-Za-z-]{6,40})/);
      const onlineMatch = !storeMatch && href.match(/\/orders\/(\d{8,24})/);
      const orderId = storeMatch?.[1] || onlineMatch?.[1] || null;
      const totalMatch = text.match(/\$([0-9]{1,3}(?:,[0-9]{3})*\.\d{2})/);
      const dateMatch = text.match(
        /\b((?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2},\s+\d{4}|\d{1,2}\/\d{1,2}\/\d{4})\b/i
      );
      if (!orderId || !totalMatch || !dateMatch || seen.has(orderId)) continue;
      seen.add(orderId);
      orders.push({
        ...(storeMatch ? { store_receipt_id: orderId, order_date: dateMatch[1] } : { order_number: orderId, placed_date: dateMatch[1] }),
        summary: { grand_total: parseFloat(totalMatch[1].replace(/,/g, "")) },
      });
    }
    return { ok: true, orders, url: String(globalThis.location?.href || "") };
  }

  function isTrustedExtensionSender(sender) {
    if (!sender || typeof sender !== "object") return false;
    if (sender.id && browserAPI.runtime?.id && sender.id !== browserAPI.runtime.id) return false;
    const rawUrl = String(sender.url || sender.origin || sender.tab?.url || "");
    if (rawUrl) {
      if (/^(?:https?|file|about|data|blob|ftp):/i.test(rawUrl)) return false;
      const extBase = String(browserAPI.runtime?.getURL?.("") || "");
      if (extBase && !rawUrl.toLowerCase().startsWith(extBase.toLowerCase())) return false;
      return true;
    }
    if (sender.tab) return false;
    return true;
  }

  browserAPI.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!isTrustedExtensionSender(sender)) return false;
    if (!isHttpsPage()) return false;
    const type = message?.type;
    if (
      type !== "RETAILER_FETCH_PROXY" &&
      type !== "COSTCO_SESSION_SYNC" &&
      type !== "COSTCO_DOM_SCRAPE" &&
      type !== "TARGET_SESSION_SYNC" &&
      type !== "TARGET_DOM_SCRAPE"
    ) {
      return false;
    }

    const pageRoot = getMatchedRoot(globalThis.location?.hostname);

    if (type === "TARGET_SESSION_SYNC") {
      const p =
        pageRoot === "target.com"
          ? extractTargetSession()
          : Promise.resolve({ ok: false, error: "Not a Target page" });
      if (typeof globalThis.browser !== "undefined") return p;
      p.then((res) => sendResponse?.(res));
      return true;
    }

    if (type === "TARGET_DOM_SCRAPE") {
      const res =
        pageRoot === "target.com"
          ? scrapeTargetDomOrders()
          : { ok: false, orders: [], error: "Not a Target page" };
      if (typeof globalThis.browser !== "undefined") return Promise.resolve(res);
      sendResponse?.(res);
      return false;
    }

    if (type === "COSTCO_SESSION_SYNC") {
      const p =
        pageRoot === "costco.com"
          ? extractCostcoSession()
          : Promise.resolve({ ok: false, error: "Not a Costco page" });
      if (typeof globalThis.browser !== "undefined") return p;
      p.then((res) => sendResponse?.(res));
      return true;
    }

    if (type === "COSTCO_DOM_SCRAPE") {
      const res =
        pageRoot === "costco.com"
          ? scrapeCostcoDomOrders()
          : { ok: false, orders: [], error: "Not a Costco page" };
      if (typeof globalThis.browser !== "undefined") return Promise.resolve(res);
      sendResponse?.(res);
      return false;
    }

    const runFetch = async () => {
      const controller = typeof AbortController === "function" ? new AbortController() : null;
      const timeoutId = controller ? setTimeout(() => controller.abort(), 20_000) : null;
      try {
        const parsed = new URL(String(message.url || ""));
        const targetRoot = getMatchedRoot(parsed.hostname);
        if (
          !pageRoot ||
          parsed.protocol !== "https:" ||
          targetRoot !== pageRoot ||
          !isAllowedRetailerPath(pageRoot, parsed.pathname)
        ) {
          return { ok: false, status: 400, error: "Disallowed cross-domain retailer proxy target" };
        }

        const method = String(message.method || "GET").toUpperCase();
        if (method !== "GET" && method !== "POST") {
          return { ok: false, status: 405, error: "Disallowed HTTP method in retailer proxy" };
        }

        const buildOpts = (credentialsMode) => {
          const opts = {
            method,
            credentials: credentialsMode,
            headers: message.headers || { Accept: "application/json, text/html" },
            ...(controller ? { signal: controller.signal } : {}),
          };
          if (message.body) {
            opts.body = typeof message.body === "string" ? message.body : JSON.stringify(message.body);
          }
          return opts;
        };

        const preferredCredentials = message.credentials || "include";
        let resp;
        try {
          resp = await fetch(parsed.href, buildOpts(preferredCredentials));
        } catch (fetchErr) {
          // Cross-subdomain API gateways using Bearer headers (e.g. ecom-api.costco.com)
          // may reject credentialed CORS requests; retry without cookies.
          if (
            preferredCredentials === "include" &&
            parsed.hostname.toLowerCase() !== String(globalThis.location?.hostname || "").toLowerCase()
          ) {
            resp = await fetch(parsed.href, buildOpts("omit"));
          } else {
            throw fetchErr;
          }
        }
        const text = await resp.text();
        return {
          ok: resp.ok,
          status: resp.status,
          url: resp.url || parsed.href,
          contentType: resp.headers?.get?.("content-type") || "",
          text,
        };
      } catch (err) {
        return {
          ok: false,
          status: 0,
          error: err?.message || String(err),
        };
      } finally {
        if (timeoutId) clearTimeout(timeoutId);
      }
    };

    if (typeof globalThis.browser !== "undefined") {
      return runFetch();
    }
    runFetch().then(res => sendResponse?.(res));
    return true;
  });
})();
