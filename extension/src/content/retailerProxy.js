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
      return (
        p.startsWith("/orchestra/") ||
        p === "/orders" ||
        p.startsWith("/orders/") ||
        p.startsWith("/_next/data/")
      );
    }
    if (root === "costco.com") {
      return p.startsWith("/ebusiness/order/v1/orders/graphql");
    }
    return false;
  }

  function decodeJwtPayload(token) {
    const clean = String(token || "").trim().replace(/^"|"$/g, "");
    if (!JWT_RE.test(clean)) return null;
    try {
      const payloadB64 = clean.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
      const padded = payloadB64 + "=".repeat((4 - (payloadB64.length % 4)) % 4);
      return JSON.parse(atob(padded));
    } catch (_) {
      return null;
    }
  }

  function extractEmailFromJwt(token) {
    const payload = decodeJwtPayload(token);
    if (!payload || typeof payload !== "object") return null;
    const raw =
      (typeof payload.email === "string" && payload.email) ||
      (Array.isArray(payload.emails) && typeof payload.emails[0] === "string" && payload.emails[0]) ||
      (typeof payload.preferred_username === "string" && payload.preferred_username) ||
      (typeof payload.upn === "string" && payload.upn) ||
      null;
    if (!raw || !raw.includes("@")) return null;
    return raw.trim().toLowerCase();
  }

  function isJwtFresh(token) {
    const payload = decodeJwtPayload(token);
    if (!payload) return false;
    if (typeof payload?.exp === "number") {
      return payload.exp * 1000 > Date.now() + 30_000;
    }
    return true;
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
    let hadExpiredJwt = false;
    let storageEntriesScanned = 0;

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
            storageEntriesScanned += 1;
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
            if (!idToken && JWT_RE.test(trimmed)) {
              if (isJwtFresh(trimmed)) {
                if (/idtoken|id_token/i.test(key)) {
                  idToken = trimmed;
                } else {
                  fallbackJwt = fallbackJwt || trimmed;
                }
                continue;
              } else {
                hadExpiredJwt = true;
              }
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
                if (!accountEmail && typeof candidate === "string" && candidate.length > 20 && JWT_RE.test(candidate)) {
                  accountEmail = extractEmailFromJwt(candidate) || accountEmail;
                }
                if (!idToken && typeof candidate === "string" && candidate.length > 20 && JWT_RE.test(candidate)) {
                  if (isJwtFresh(candidate)) {
                    if (/idtoken|id_token/i.test(String(obj?.credentialType || key))) {
                      idToken = candidate;
                    } else {
                      fallbackJwt = fallbackJwt || candidate;
                    }
                  } else {
                    hadExpiredJwt = true;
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

    const hasRefreshToken = Boolean(refreshToken);
    const hasClientId = Boolean(clientID);

    return {
      ok: true,
      idToken: idToken || null,
      clientID: clientID || null,
      warehouseNumber: warehouseNumber || null,
      refreshToken: refreshToken || null,
      msalClientId: msalClientId || null,
      accountEmail: accountEmail || null,
      diag: {
        hadExpiredJwt: Boolean(hadExpiredJwt),
        hasRefreshToken,
        hasClientId,
        storageEntriesScanned: storageEntriesScanned || 0,
      },
      url: String(globalThis.location?.href || ""),
    };
  }

  async function refreshCostcoIdTokenViaMsal(refreshToken, msalClientId) {
    if (!refreshToken || typeof fetch !== "function") return { token: null, status: null, error: null };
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
      const text = await resp.text().catch(() => "");
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch (_) {}
      if (!resp?.ok) {
        return {
          token: null,
          status: resp?.status ?? 0,
          error: data?.error_description || data?.error || (text ? text.slice(0, 140) : `HTTP ${resp?.status ?? 0}`),
        };
      }
      const freshToken = data?.id_token || data?.access_token || null;
      if (typeof freshToken === "string" && freshToken.length > 20) {
        return { token: freshToken, status: resp.status || 200, error: null };
      }
      return { token: null, status: resp.status || 200, error: "empty_token" };
    } catch (e) {
      return { token: null, status: 0, error: e?.message || "fetch_error" };
    }
  }

  async function extractCostcoSession() {
    const t0 = Date.now();
    const attemptedRefreshTokens = new Set();
    let msalStatus = null;
    let msalError = null;
    const tryRefreshOnce = async (rt, clientId) => {
      if (!rt || attemptedRefreshTokens.has(rt)) return null;
      attemptedRefreshTokens.add(rt);
      const res = await refreshCostcoIdTokenViaMsal(rt, clientId);
      if (res.status != null) msalStatus = res.status;
      if (res.error) msalError = res.error;
      return res.token;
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
      diag: {
        ...(snap.diag || {}),
        msalStatus,
        msalError: msalError ? String(msalError).slice(0, 120) : null,
        waitMs: Date.now() - t0,
      },
      url: snap.url,
    };
  }

  function resolveDomDateToIso(rawStr) {
    const clean = String(rawStr || "").replace(/\s+/g, " ").trim();
    if (!clean) return null;
    const now = new Date();
    const fmt = (d) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    if (/^today$/i.test(clean)) return fmt(now);
    if (/^yesterday$/i.test(clean)) {
      const y = new Date(now);
      y.setDate(y.getDate() - 1);
      return fmt(y);
    }
    // Preserve full-year strings as-is when already containing a 4-digit year
    if (/\b\d{4}\b/.test(clean)) return clean;
    // Yearless month+day ("Nov 24", "Dec 12") or slash ("11/24", "12/12") -> infer nearest past/current year
    let candidate = null;
    const slashNoYear = clean.match(/^(\d{1,2})\/(\d{1,2})$/);
    if (slashNoYear) {
      candidate = new Date(now.getFullYear(), Number(slashNoYear[1]) - 1, Number(slashNoYear[2]));
    } else {
      const parsed = new Date(`${clean} ${now.getFullYear()}`);
      if (!isNaN(parsed.getTime())) candidate = parsed;
    }
    if (!candidate || isNaN(candidate.getTime())) return null;
    if (candidate.getTime() - now.getTime() > 3 * 86_400_000) {
      candidate.setFullYear(candidate.getFullYear() - 1);
    }
    return fmt(candidate);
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
        /\b(\d{1,2}\/\d{1,2}\/\d{4}(?:\s*-\s*\d{1,2}:\d{2}\s*(?:am|pm))?|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2}(?:,\s*\d{4})?|\d{1,2}\/\d{1,2}|Today|Yesterday)\b/i
      );
      if (!totalMatch || !dateMatch) continue;
      const resolvedDate = resolveDomDateToIso(dateMatch[1]);
      if (!resolvedDate) continue;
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
        orderPlacedDate: resolvedDate,
        orderTotal: parseFloat(totalMatch[1].replace(/,/g, "")),
        items,
      });
    }
    return {
      ok: true,
      orders,
      diag: {
        url: String(globalThis.location?.href || ""),
        candidateCards: cards.length || 0,
        extractedCount: orders.length,
      },
      url: String(globalThis.location?.href || ""),
    };
  }

  function getTargetIdTokenPayload() {
    try {
      const rawCookie = String(globalThis.document?.cookie || "");
      const m = rawCookie.match(/(?:^|;\s*)(?:stage_tdc-|gcp_dev-)?idToken=([^;]+)/);
      if (!m || !m[1]) return null;
      return decodeJwtPayload(decodeURIComponent(m[1]).trim());
    } catch (_) {
      return null;
    }
  }

  function hasFreshTargetMemberIdToken() {
    const payload = getTargetIdTokenPayload();
    if (!payload) return false;
    const sut = String(payload?.sut ?? payload?.subjectType ?? "").toUpperCase();
    if (sut === "G") return false;
    if (typeof payload?.exp === "number" && payload.exp * 1000 < Date.now() + 5_000) {
      return false;
    }
    return true;
  }

  function extractTargetMemberEmail() {
    const payload = getTargetIdTokenPayload();
    if (!payload) return null;
    const raw =
      (typeof payload.email === "string" && payload.email) ||
      (typeof payload.sub === "string" && payload.sub.includes("@") && payload.sub) ||
      null;
    return raw ? raw.trim().toLowerCase() : null;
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
      accountEmail: extractTargetMemberEmail(),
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

  function extractWalmartOrdersFromStateObject(root) {
    if (!root || typeof root !== "object") return [];
    const containers = [
      root?.data?.orderHistoryV2,
      root?.orderHistoryV2,
      root?.data?.orderHistory,
      root?.orderHistory,
      root?.data?.purchaseHistoryV2,
      root?.purchaseHistoryV2,
      root?.data?.purchaseHistory,
      root?.purchaseHistory,
      root,
    ].filter((c) => c && typeof c === "object");

    for (const c of containers) {
      if (Array.isArray(c.orders) && c.orders.length > 0) return c.orders;
      if (Array.isArray(c.orderList) && c.orderList.length > 0) return c.orderList;
      if (Array.isArray(c.orderGroups) && c.orderGroups.length > 0) {
        const flattened = [];
        for (const g of c.orderGroups) {
          if (Array.isArray(g?.orders)) flattened.push(...g.orders);
          else if (Array.isArray(g?.purchaseOrders)) flattened.push(...g.purchaseOrders);
          else if (g && (g.orderId || g.id || g.displayId || g.purchaseOrderId)) flattened.push(g);
        }
        if (flattened.length > 0) return flattened;
      }
    }
    return [];
  }

  function scrapeWalmartDomOrdersOnce() {
    const doc = globalThis.document;
    if (!doc) return { ok: true, orders: [], accountEmail: null, diag: { hasNextData: false, candidateLinks: 0, cardCount: 0 } };
    let accountEmail = null;
    let hasNextData = false;
    let nextDataKeys = [];
    const nextScript = doc.querySelector("script#__NEXT_DATA__");
    if (nextScript?.textContent) {
      hasNextData = true;
      const nextEmailMatch = nextScript.textContent.match(/"email(?:Address)?"\s*:\s*"([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})"/i);
      if (nextEmailMatch?.[1]) {
        accountEmail = nextEmailMatch[1].trim().toLowerCase();
      }
      try {
        const parsed = JSON.parse(nextScript.textContent);
        const pp = parsed?.props?.pageProps;
        const idata = pp?.initialData;
        nextDataKeys = Object.keys(idata?.data || idata || pp || {}).slice(0, 12);
        for (const root of [idata, pp?.initialState, pp]) {
          const found = extractWalmartOrdersFromStateObject(root);
          if (found.length > 0) {
            return {
              ok: true,
              orders: found,
              accountEmail,
              diag: {
                url: String(globalThis.location?.href || ""),
                title: String(doc.title || ""),
                hasNextData,
                nextDataKeys,
                source: "__NEXT_DATA__",
              },
              url: String(globalThis.location?.href || ""),
            };
          }
        }
      } catch (_) {}
    }

    const orders = [];
    const seen = new Set();
    const candidateEls = doc.querySelectorAll(
      'a[href*="/orders/"], a[href*="/order/"], [data-testid*="order-card" i], [data-automation-id*="order" i]'
    );
    const WM_DATE_RE =
      /\b((?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2}(?:,?\s+\d{4})?|\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}(?:\/\d{4})?|Today|Yesterday)\b/i;

    for (const el of candidateEls) {
      const href = el.getAttribute?.("href") || el.querySelector?.('a[href*="/order"]')?.getAttribute?.("href") || "";
      const hrefId =
        href.match(/\/orders?\/([0-9A-Za-z-]{6,32})(?:[/?#]|$)/)?.[1] ||
        href.match(/[?&]orderId=([0-9A-Za-z-]{6,32})\b/)?.[1] ||
        null;
      let card = el;
      for (let depth = 0; depth < 6 && card?.parentElement; depth++) {
        const p = card.parentElement;
        const t = (p.textContent || "").replace(/\s+/g, " ").trim();
        if (t.length > 2500) break;
        card = p;
        if (/\$\d/.test(t) && WM_DATE_RE.test(t)) {
          break;
        }
      }
      const text = (card?.textContent || "").replace(/\s+/g, " ").trim();
      const textId =
        text.match(/\b(?:Order|Purchase)\s*#?\s*:?\s*((?=[A-Z0-9-]*\d)[A-Z0-9-]{6,28})\b/i)?.[1] ||
        null;
      const orderId = hrefId || textId;
      if (!orderId || /^(details|history|recent|list|pickup|delivery)$/i.test(orderId) || seen.has(orderId)) {
        continue;
      }
      const amtMatch = text.match(/\$([0-9]{1,3}(?:,[0-9]{3})*\.\d{2})/);
      const dateMatch = text.match(WM_DATE_RE);
      if (!amtMatch || !dateMatch) continue;
      const resolvedDate = resolveDomDateToIso(dateMatch[1]);
      if (!resolvedDate) continue;
      seen.add(orderId);
      const items = [];
      for (const itemEl of card.querySelectorAll?.('a[href*="/ip/"], [data-testid*="item" i] span, img[alt]') || []) {
        const name = (itemEl.tagName === "IMG" ? itemEl.getAttribute?.("alt") : itemEl.textContent || "")
          .replace(/\s+/g, " ")
          .trim();
        if (name && name.length > 2 && !/^walmart/i.test(name)) {
          items.push({ productName: name, quantity: 1 });
        }
      }
      orders.push({
        orderId,
        orderDate: resolvedDate,
        totalAmount: parseFloat(amtMatch[1].replace(/,/g, "")),
        items,
      });
    }
    const bodyText = String(doc.body?.textContent || "").slice(0, 1000);
    const blockedHint = /Robot or human\?|px-captcha|verify you are human/i.test(bodyText)
      ? "captcha"
      : /Sign in or create account|Sign in to your Walmart account/i.test(bodyText)
        ? "signin"
        : null;
    return {
      ok: true,
      orders,
      accountEmail,
      diag: {
        url: String(globalThis.location?.href || ""),
        title: String(doc.title || ""),
        hasNextData,
        nextDataKeys,
        blockedHint,
        candidateLinks: candidateEls.length || 0,
        extractedCount: orders.length,
        source: orders.length > 0 ? "DOM" : "none",
      },
      url: String(globalThis.location?.href || ""),
    };
  }

  async function scrapeWalmartDomOrders(waitForHydration = false) {
    let res = scrapeWalmartDomOrdersOnce();
    if (
      waitForHydration &&
      res.orders.length === 0 &&
      !res.diag?.blockedHint &&
      !/\/login|\/signin|\/blocked/i.test(String(res.url || ""))
    ) {
      const deadline = Date.now() + 3200;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 250));
        res = scrapeWalmartDomOrdersOnce();
        if (res.orders.length > 0 || res.diag?.blockedHint) break;
      }
    }
    return res;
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
      type !== "TARGET_DOM_SCRAPE" &&
      type !== "WALMART_DOM_SCRAPE"
    ) {
      return false;
    }

    const pageRoot = getMatchedRoot(globalThis.location?.hostname);

    if (type === "WALMART_DOM_SCRAPE") {
      const p =
        pageRoot === "walmart.com"
          ? scrapeWalmartDomOrders(Boolean(message?.waitForHydration))
          : Promise.resolve({ ok: false, orders: [], error: "Not a Walmart page" });
      if (typeof globalThis.browser !== "undefined") return p;
      p.then((res) => sendResponse?.(res));
      return true;
    }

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
