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

  function isJwtFresh(token) {
    if (!JWT_RE.test(String(token || ""))) return false;
    try {
      const payloadB64 = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
      const padded = payloadB64 + "=".repeat((4 - (payloadB64.length % 4)) % 4);
      const payload = JSON.parse(atob(padded));
      if (typeof payload?.exp === "number") {
        return payload.exp * 1000 > Date.now() - 30_000;
      }
      return true;
    } catch (_) {
      return true;
    }
  }

  function extractCostcoSession() {
    let idToken = null;
    let clientID = null;
    let warehouseNumber = null;

    const stores = [];
    try { if (globalThis.localStorage) stores.push(globalThis.localStorage); } catch (_) {}
    try { if (globalThis.sessionStorage) stores.push(globalThis.sessionStorage); } catch (_) {}

    const directTokenKeys = ["idToken", "id_token", "costco_id_token", "accessToken", "access_token"];
    const directClientKeys = ["clientID", "clientId", "costco_client_id", "wcs_client_id"];

    for (const store of stores) {
      for (const key of directTokenKeys) {
        try {
          const val = store.getItem(key);
          if (val && val.length > 20 && (!JWT_RE.test(val) || isJwtFresh(val))) {
            idToken = idToken || val.replace(/^"|"$/g, "");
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

    // Fallback: scan MSAL / Azure AD B2C / OIDC JSON entries in storage
    if (!idToken) {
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
          if (!raw || raw.length < 20) continue;
          const trimmed = raw.trim().replace(/^"|"$/g, "");
          if (JWT_RE.test(trimmed) && /token|msal|b2c|oidc|auth|costco/i.test(key)) {
            if (isJwtFresh(trimmed)) {
              if (/idtoken|id_token/i.test(key)) {
                idToken = trimmed;
                break;
              }
              fallbackJwt = fallbackJwt || trimmed;
            }
            continue;
          }
          if (raw.startsWith("{") && /token|msal|b2c|oidc|auth|user/i.test(key)) {
            try {
              const obj = JSON.parse(raw);
              const candidate =
                (String(obj?.credentialType || "").toLowerCase() === "idtoken" ? obj.secret : null) ||
                obj?.idToken ||
                obj?.id_token ||
                obj?.secret ||
                obj?.token ||
                null;
              if (typeof candidate === "string" && candidate.length > 20 && (!JWT_RE.test(candidate) || isJwtFresh(candidate))) {
                if (/idtoken|id_token/i.test(String(obj?.credentialType || key))) {
                  idToken = candidate;
                  break;
                }
                fallbackJwt = fallbackJwt || candidate;
              }
            } catch (_) {}
          }
        }
        if (idToken) break;
      }
      idToken = idToken || fallbackJwt;
    }

    return {
      ok: true,
      idToken: idToken || null,
      clientID: clientID || null,
      warehouseNumber: warehouseNumber || null,
      url: String(globalThis.location?.href || ""),
    };
  }

  function scrapeCostcoDomOrders() {
    const doc = globalThis.document;
    if (!doc) return { ok: true, orders: [] };
    const orders = [];
    const cards = doc.querySelectorAll(
      "[data-automation-id*='order'], [automation-id*='order'], .order-item, .order-history-row, tr.myaccount-orders, [class*='OrderCard'], [class*='receipt']"
    );
    const seen = new Set();
    for (const card of cards) {
      const text = (card.textContent || "").replace(/\s+/g, " ").trim();
      if (!text) continue;
      const totalMatch = text.match(/\$([0-9]{1,3}(?:,[0-9]{3})*\.\d{2})/);
      const dateMatch = text.match(
        /\b(\d{1,2}\/\d{1,2}\/\d{4}|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2},\s+\d{4})\b/i
      );
      if (!totalMatch || !dateMatch) continue;
      const idMatch =
        text.match(/(?:Order|Confirmation|Transaction|Receipt)\s*#?\s*:?\s*([A-Z0-9-]{5,28})/i) ||
        text.match(/\b(\d{8,22})\b/);
      const orderNumber = idMatch ? idMatch[1] : `${dateMatch[1]}-${totalMatch[1]}`;
      if (seen.has(orderNumber)) continue;
      seen.add(orderNumber);

      const items = [];
      const itemEls = card.querySelectorAll(
        "[data-automation-id*='product'], [automation-id*='description'], .item-description, a[href*='.product.']"
      );
      for (const el of itemEls) {
        const name = (el.textContent || "").replace(/\s+/g, " ").trim();
        if (name && name.length > 2) items.push({ itemDescription: name });
      }
      orders.push({
        orderNumber,
        orderPlacedDate: dateMatch[1],
        orderTotal: parseFloat(totalMatch[1].replace(/,/g, "")),
        items,
      });
    }
    return { ok: true, orders, url: String(globalThis.location?.href || "") };
  }

  browserAPI.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (sender?.id && browserAPI.runtime?.id && sender.id !== browserAPI.runtime.id) return false;
    if (sender?.tab) return false;
    const type = message?.type;
    if (
      type !== "RETAILER_FETCH_PROXY" &&
      type !== "COSTCO_SESSION_SYNC" &&
      type !== "COSTCO_DOM_SCRAPE"
    ) {
      return false;
    }

    const pageRoot = getMatchedRoot(globalThis.location?.hostname);

    if (type === "COSTCO_SESSION_SYNC") {
      const res =
        pageRoot === "costco.com"
          ? extractCostcoSession()
          : { ok: false, error: "Not a Costco page" };
      if (typeof globalThis.browser !== "undefined") return Promise.resolve(res);
      sendResponse?.(res);
      return false;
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
      try {
        const parsed = new URL(String(message.url || ""));
        const targetRoot = getMatchedRoot(parsed.hostname);
        if (!pageRoot || parsed.protocol !== "https:" || targetRoot !== pageRoot) {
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
      }
    };

    if (typeof globalThis.browser !== "undefined") {
      return runFetch();
    }
    runFetch().then(res => sendResponse?.(res));
    return true;
  });
})();
