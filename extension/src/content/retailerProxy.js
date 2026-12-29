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

  const COSTCO_DEFAULT_MSAL_CLIENT_ID = "a3a5186b-7c89-4b4c-93a8-dd604e930757";
  const COSTCO_MSAL_TENANT_BASE =
    "https://signin.costco.com/e0714dd4-784d-46d6-a278-3e29553483eb";
  const COSTCO_DEFAULT_POLICY = "b2c_1a_sso_wcs_signup_signin_221";
  const COSTCO_LEGACY_POLICY = "b2c_1a_sso_wcs_signup_signin_201";

  function buildCostcoMsalTokenUrl(policyName) {
    const clean = String(policyName || "").trim() || COSTCO_DEFAULT_POLICY;
    return `${COSTCO_MSAL_TENANT_BASE}/${encodeURIComponent(clean)}/oauth2/v2.0/token`;
  }

  function extractCostcoPolicyFromText(str) {
    const m = String(str || "").match(/\b(b2c_[0-9a-z_]+)\b/i);
    return m ? m[1] : null;
  }

  function extractCostcoSessionOnce() {
    let idToken = null;
    let clientID = null;
    let warehouseNumber = null;
    let refreshToken = null;
    let msalClientId = null;
    let msalPolicy = null;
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

          if (!msalPolicy) {
            msalPolicy = extractCostcoPolicyFromText(key) || extractCostcoPolicyFromText(trimmed);
          }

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
                if (!msalPolicy) {
                  msalPolicy =
                    extractCostcoPolicyFromText(obj?.realm) ||
                    extractCostcoPolicyFromText(obj?.homeAccountId) ||
                    extractCostcoPolicyFromText(obj?.environment) ||
                    null;
                }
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
      msalPolicy: msalPolicy || null,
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

  async function refreshCostcoIdTokenViaMsal(refreshToken, msalClientId, msalPolicy) {
    if (!refreshToken || typeof fetch !== "function") return { token: null, status: null, error: null };
    const policies = Array.from(
      new Set([msalPolicy, COSTCO_DEFAULT_POLICY, COSTCO_LEGACY_POLICY].filter(Boolean))
    );
    let lastErr = { token: null, status: 0, error: "fetch_error" };
    for (const pol of policies) {
      try {
        const body = new URLSearchParams({
          client_id: msalClientId || COSTCO_DEFAULT_MSAL_CLIENT_ID,
          scope: "openid profile offline_access",
          grant_type: "refresh_token",
          refresh_token: refreshToken,
        }).toString();
        const resp = await fetch(buildCostcoMsalTokenUrl(pol), {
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
          lastErr = {
            token: null,
            status: resp?.status ?? 0,
            error: data?.error_description || data?.error || (text ? text.slice(0, 140) : `HTTP ${resp?.status ?? 0}`),
          };
          continue;
        }
        const freshToken = data?.id_token || data?.access_token || null;
        if (typeof freshToken === "string" && freshToken.length > 20) {
          return { token: freshToken, status: resp.status || 200, error: null };
        }
        lastErr = { token: null, status: resp.status || 200, error: "empty_token" };
      } catch (e) {
        lastErr = { token: null, status: 0, error: e?.message || "fetch_error" };
      }
    }
    return lastErr;
  }

  async function fetchCostcoGetTokenFallback() {
    if (typeof fetch !== "function") return null;
    const ctrl = typeof AbortController === "function" ? new AbortController() : null;
    const tid = ctrl ? setTimeout(() => ctrl.abort(), 8000) : null;
    try {
      const resp = await fetch("https://www.costco.com/gettoken", {
        method: "GET",
        credentials: "include",
        headers: { Accept: "application/json, text/plain, */*" },
        signal: ctrl?.signal,
      });
      if (!resp?.ok) return null;
      const data = await resp.json().catch(() => null);
      if (data?.has_logged_in === true && typeof data.id_token === "string" && isJwtFresh(data.id_token)) {
        const payload = decodeJwtPayload(data.id_token);
        const email =
          (typeof payload?.email === "string" && payload.email.includes("@") && payload.email.trim().toLowerCase()) ||
          null;
        // Never use JWT `aud` (Azure B2C client ID) as `costco-x-wcs-clientid`
        return { idToken: data.id_token, email, clientId: payload?.clientId || null };
      }
    } catch (_) {}
    finally {
      if (tid) clearTimeout(tid);
    }
    return null;
  }

  async function extractCostcoSession() {
    const t0 = Date.now();
    const attemptedRefreshTokens = new Set();
    let msalStatus = null;
    let msalError = null;
    const tryRefreshOnce = async (rt, clientId, policy) => {
      if (!rt || attemptedRefreshTokens.has(rt)) return null;
      attemptedRefreshTokens.add(rt);
      const res = await refreshCostcoIdTokenViaMsal(rt, clientId, policy);
      if (res.status != null) msalStatus = res.status;
      if (res.error) msalError = res.error;
      return res.token;
    };

    let snap = extractCostcoSessionOnce();
    if (!snap.idToken && snap.refreshToken) {
      const refreshed = await tryRefreshOnce(snap.refreshToken, snap.msalClientId, snap.msalPolicy);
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
          const refreshed = await tryRefreshOnce(snap.refreshToken, snap.msalClientId, snap.msalPolicy);
          if (refreshed) {
            snap.idToken = refreshed;
            break;
          }
        }
      }
    }
    if (!snap.idToken) {
      const gt = await fetchCostcoGetTokenFallback();
      if (gt?.idToken) {
        snap.idToken = gt.idToken;
        if (!snap.accountEmail && gt.email) snap.accountEmail = gt.email;
        if (!snap.clientID && gt.clientId) snap.clientID = gt.clientId;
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

  function parseCostcoWarehouseReceiptText(rawText) {
    const raw = String(rawText || "");
    if (!raw.trim()) return null;

    const cleanLines = raw
      .split(/\r?\n/)
      .map((l) => l.replace(/\s+/g, " ").trim())
      .filter(Boolean);

    const barcodeMatch = raw.match(/\b(\d{20,26})\b/);
    const transactionBarcode = barcodeMatch ? barcodeMatch[1] : null;

    let warehouseName = null;
    for (const line of cleanLines.slice(0, 12)) {
      const whMatch = line.match(/^([A-Z][A-Z\s.'-]{1,28}?)\s*#\s*\d{2,5}\b/);
      if (whMatch?.[1]) {
        warehouseName = whMatch[1].trim();
        break;
      }
    }

    const dateMatch = raw.match(/\b(\d{1,2}\/\d{1,2}\/\d{4})\b/);
    const date = dateMatch ? dateMatch[1] : null;

    const parseMoneyToken = (s) => {
      const n = parseFloat(String(s || "").replace(/,/g, ""));
      return Number.isFinite(n) ? n : null;
    };

    const parseSignedMoney = (numStr, negPrefix = "", negSuffix = "") => {
      const n = parseMoneyToken(numStr);
      if (n === null) return null;
      return negPrefix === "-" || negSuffix === "-" ? -Math.abs(n) : n;
    };

    const subMatch = raw.match(/\bSUBTOTAL\s+(-?)\$?([0-9,]+\.\d{2})(-?)(?!\d)/i);
    const taxMatch = raw.match(/\bTAX\s+(-?)\$?([0-9,]+\.\d{2})(-?)(?!\d)/i);
    const totalMatch =
      raw.match(/\*{2,}\s*TOTAL\s+(-?)\$?([0-9,]+\.\d{2})(-?)(?!\d)/i) ||
      raw.match(/\bTOTAL\s+(-?)\$?([0-9,]+\.\d{2})(-?)(?!\d)/i);

    const subTotal = subMatch ? parseSignedMoney(subMatch[2], subMatch[1], subMatch[3]) : null;
    const taxes = taxMatch ? parseSignedMoney(taxMatch[2], taxMatch[1], taxMatch[3]) : null;
    const orderTotal = totalMatch ? parseSignedMoney(totalMatch[2], totalMatch[1], totalMatch[3]) : null;

    const tenderArray = [];
    const seenTenders = new Set();
    const tenderRe = /\b(VISA|MASTERCARD|AMEX|AMERICAN\s+EXPRESS|DISCOVER|DEBIT|COSTCO\s+SHOP\s+CARD|SHOP\s+CARD|CASH|EBT)\b[^0-9\n$]{0,20}\$?([0-9,]+\.\d{2})\b/gi;
    let tm;
    while ((tm = tenderRe.exec(raw)) !== null) {
      const brand = tm[1].replace(/\s+/g, " ").trim().toUpperCase();
      const amt = parseMoneyToken(tm[2]);
      if (amt === null) continue;
      const key = `${brand}:${amt}`;
      if (seenTenders.has(key)) continue;
      seenTenders.add(key);
      tenderArray.push({ tenderDescription: brand, amountTender: amt });
    }

    const itemArray = [];
    const skipLineRe =
      /^(?:SUBTOTAL|TOTAL|TAX|\*+\s*TOTAL|AMOUNT|CHANGE|TEND|ITEMS\s+SOLD|INSTANT\s+SAVINGS|APPROVED|AID|TC|TVR|TSI|REF|SEQ|RESPONSE|MEMBER\s*#|WHSE|OP|RESP|TERM|TRAN|TRANS|THANK\s+YOU)/i;
    const tenderLineRe =
      /\b(?:VISA|MASTERCARD|AMEX|DISCOVER|DEBIT|SHOP\s+CARD|CASH|EBT|CHIP\s+READ)\b/i;

    for (const line of cleanLines) {
      if (skipLineRe.test(line) || tenderLineRe.test(line)) continue;
      if (/^\d{1,2}\/\d{1,2}\/\d{4}\s+\d{1,2}:\d{2}/.test(line)) continue;

      // Instant savings / coupon line: e.g. `390142 /1471986 6.50-` or `/1471986 -6.50`
      const cpnMatch =
        line.match(/^(?:[A-Za-z0-9]{3,10}\s+)?((?:EE)?\/\s*0*\d{3,12})\s+\$?([0-9,]+\.\d{2})-?\s*$/i) ||
        line.match(/^(?:[A-Za-z0-9]{3,10}\s+)?((?:EE)?\/\s*0*\d{3,12})\s+-\s*\$?([0-9,]+\.\d{2})\s*$/i);
      if (cpnMatch) {
        const cpnAmt = parseMoneyToken(cpnMatch[2]);
        if (cpnAmt && cpnAmt > 0) {
          itemArray.push({
            itemNumber: "",
            itemDescription01: cpnMatch[1].replace(/\s+/g, ""),
            unit: 0,
            amount: -cpnAmt,
          });
        }
        continue;
      }

      // Multi-quantity item: `2 @ 7.49 E 57554 BLUEBERRIES 14.98 N`
      const multiMatch = line.match(
        /^(\d{1,3})\s*@\s*([0-9,]+\.\d{2})\s+(?:[EA]\s+)?(\d{4,10})\s+(.+?)\s+(-?\$?[0-9,]+\.\d{2})(-?)(?:\s+[NYFTA])?$/i
      );
      if (multiMatch) {
        const qty = parseInt(multiMatch[1], 10) || 1;
        const unitPrice = parseMoneyToken(multiMatch[2]);
        const sku = multiMatch[3];
        const desc = multiMatch[4].trim();
        const isNeg = multiMatch[5].startsWith("-") || multiMatch[6] === "-";
        const lineAmt = parseMoneyToken(multiMatch[5].replace(/^[-$]+/, ""));
        if (desc && lineAmt !== null) {
          itemArray.push({
            itemNumber: sku,
            itemDescription01: desc,
            unit: isNeg ? -qty : qty,
            itemUnitPriceAmount: unitPrice ?? undefined,
            amount: isNeg ? -lineAmt : lineAmt,
          });
        }
        continue;
      }

      // Standard SKU item: `E 33666 BEEF RIBEYE 59.00 N` or `1901573 BATH MAT 13.99 Y`
      const itemMatch = line.match(
        /^(?:[EA]\s+)?(\d{4,10})\s+(.+?)\s+(-?\$?[0-9,]+\.\d{2})(-?)(?:\s+[NYFTA])?$/i
      );
      if (itemMatch) {
        const sku = itemMatch[1];
        const desc = itemMatch[2].trim();
        const isNeg = itemMatch[3].startsWith("-") || itemMatch[4] === "-";
        const lineAmt = parseMoneyToken(itemMatch[3].replace(/^[-$]+/, ""));
        if (desc && lineAmt !== null && !/^sub\s*total$/i.test(desc)) {
          itemArray.push({
            itemNumber: sku,
            itemDescription01: desc,
            unit: isNeg ? -1 : 1,
            amount: isNeg ? -lineAmt : lineAmt,
          });
        }
        continue;
      }

      // Bottle deposit or un-SKU'd positive/negative item line: `MA BOTTLE DEPST 0.75 N`
      const namedMatch = line.match(
        /^(?:[EA]\s+)?([A-Z][A-Z0-9\s/&.'-]{2,40})\s+(-?\$?[0-9,]+\.\d{2})(-?)(?:\s+[NYFTA])?$/i
      );
      if (namedMatch) {
        const desc = namedMatch[1].trim();
        if (!skipLineRe.test(desc) && !tenderLineRe.test(desc) && !/^\d+$/.test(desc)) {
          const isNeg = namedMatch[2].startsWith("-") || namedMatch[3] === "-";
          const lineAmt = parseMoneyToken(namedMatch[2].replace(/^[-$]+/, ""));
          if (lineAmt !== null && lineAmt > 0 && lineAmt < 5000) {
            itemArray.push({
              itemNumber: "",
              itemDescription01: desc,
              unit: isNeg ? -1 : 1,
              amount: isNeg ? -lineAmt : lineAmt,
            });
          }
        }
      }
    }

    return {
      transactionBarcode,
      warehouseName,
      date,
      subTotal,
      taxes,
      orderTotal,
      tenderArray,
      itemArray,
    };
  }

  function extractCostcoReceiptModalText(doc) {
    const root =
      doc.querySelector?.(".MuiTableContainer-root.printReceipt") ||
      doc.querySelector?.(".printReceipt") ||
      doc.querySelector?.('[role="dialog"], .MuiDialog-root');
    if (!root) return "";
    const trs = Array.from(root.querySelectorAll?.("tr") || []);
    if (trs.length >= 3) {
      const rowLines = trs
        .map((tr) =>
          Array.from(tr.children || [])
            .map((c) => String(c.textContent || "").replace(/\s+/g, " ").trim())
            .filter(Boolean)
            .join(" ")
        )
        .filter(Boolean);
      // Extract ONLY non-table header/footer lines so <tr> item lines are never emitted twice
      let nonTableText = "";
      if (typeof root.cloneNode === "function") {
        const clone = root.cloneNode(true);
        for (const tbl of clone.querySelectorAll?.("table") || []) {
          tbl.remove?.();
        }
        nonTableText = String(clone.innerText || clone.textContent || "").trim();
      }
      return nonTableText ? `${nonTableText}\n${rowLines.join("\n")}` : rowLines.join("\n");
    }
    return String(root.innerText || root.textContent || "");
  }

  function scrapeCostcoDomCardsFromDocument(doc, seen, orders) {
    const cards = doc.querySelectorAll(
      "[data-automation-id*='order' i], [automation-id*='order' i], [data-automation-id*='receipt' i], [automation-id*='receipt' i], .order-item, .order-history-row, tr.myaccount-orders, [class*='OrderCard'], [class*='receipt' i], [class*='MuiPaper-root']"
    );
    let candidateCards = cards.length || 0;
    const tryCollectCard = (card) => {
      const text = (card.textContent || "").replace(/\s+/g, " ").trim();
      if (!text || text.length > 4000) return;
      const isWarehouseCard = /\bIn-Warehouse\b/i.test(text);
      const totalMatch =
        text.match(/Total\s*\$([0-9]{1,3}(?:,[0-9]{3})*\.\d{2})/i) ||
        text.match(/\$([0-9]{1,3}(?:,[0-9]{3})*\.\d{2})/);
      const dateMatch = text.match(
        /\b(\d{1,2}\/\d{1,2}\/\d{4}(?:\s*-\s*\d{1,2}:\d{2}\s*(?:am|pm))?|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2}(?:,\s*\d{4})?|\d{1,2}\/\d{1,2}|Today|Yesterday)\b/i
      );
      if (!totalMatch || !dateMatch) return;
      const resolvedDate = resolveDomDateToIso(dateMatch[1]);
      if (!resolvedDate) return;
      const idMatch =
        text.match(/(?:Order|Confirmation|Transaction|Receipt)\s*(?:Number|#)\s*:?\s*((?=[A-Z0-9-]*\d)[A-Z0-9-]{5,28})\b/i) ||
        text.match(/\b(\d{16,26})\b/) ||
        text.match(/\b(\d{8,22})\b/);
      const orderNumber = idMatch
        ? idMatch[1]
        : `${dateMatch[1].replace(/\s+/g, "")}-${totalMatch[1]}`;
      if (seen.has(orderNumber)) return;
      seen.add(orderNumber);

      const items = [];
      const itemEls = card.querySelectorAll(
        "[data-automation-id*='product' i], [automation-id*='description' i], .item-description, a[href*='.product.']"
      );
      for (const el of itemEls) {
        const name = (el.textContent || "").replace(/\s+/g, " ").trim();
        if (name && name.length > 2) items.push({ itemDescription: name });
      }
      const res = {
        orderNumber,
        receiptType: isWarehouseCard ? "In-Warehouse" : undefined,
        orderPlacedDate: resolvedDate,
        orderTotal: parseFloat(totalMatch[1].replace(/,/g, "")),
        items,
      };
      orders.push(res);
      return res;
    };

    for (const card of cards) {
      tryCollectCard(card);
    }

    // Fallback: modern Costco Orders SPA renders "Online Order Number <id>" blocks inside plain divs
    if (orders.length === 0 && doc.body?.innerText) {
      const blocks = String(doc.body.innerText).split(/(?=Online Order Number\s+\d+|Order Number\s+\d+)/i);
      for (const block of blocks) {
        if (!/Order Number\s+\d+/i.test(block) || block.length > 2500) continue;
        candidateCards += 1;
        tryCollectCard({ textContent: block, querySelectorAll: () => [] });
      }
    }
    return candidateCards;
  }

  function quarterOptionMatchesLookback(label, cutoffDate) {
    const clean = String(label || "").trim();
    if (!clean) return false;
    if (/last\s+3\s+months/i.test(clean)) return true;
    const yrMatch = clean.match(/\b(20\d{2})\b/);
    if (!yrMatch) return true;
    const yr = Number(yrMatch[1]);
    let endMonth = 11;
    if (/january\s*-\s*march/i.test(clean)) endMonth = 2;
    else if (/april\s*-\s*june/i.test(clean)) endMonth = 5;
    else if (/july\s*-\s*september/i.test(clean)) endMonth = 8;
    else if (/october\s*-\s*december/i.test(clean)) endMonth = 11;
    const periodEnd = new Date(yr, endMonth + 1, 0, 23, 59, 59);
    return periodEnd >= cutoffDate;
  }

  async function scrapeCostcoDomOrders(opts = {}) {
    const doc = globalThis.document;
    if (!doc) return { ok: true, orders: [] };
    const lookbackDays = Number(opts?.lookbackDays) || 60;
    const waitForHydration = Boolean(opts?.waitForHydration);
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - (lookbackDays + 5));

    // If opened on placeholder `#/app/uga/...` without orders controls, click Orders & Returns
    if (waitForHydration && !doc.querySelector?.("select")) {
      const link = Array.from(doc.querySelectorAll?.("a, button") || []).find((el) =>
        /Orders & Returns/i.test(el.textContent || "")
      );
      if (link && typeof link.click === "function") {
        try { link.click(); } catch (_) {}
      }
      const deadline = Date.now() + 3500;
      while (Date.now() < deadline) {
        if (doc.querySelector?.("select") || /Order Number\s+\d+/i.test(doc.body?.innerText || "")) break;
        await new Promise((r) => setTimeout(r, 200));
      }
    }

    const orders = [];
    const seen = new Set();
    let totalCandidateCards = 0;
    let quartersScanned = 0;
    let warehouseCards = 0;
    let warehouseModalsParsed = 0;
    const WAREHOUSE_MODAL_LIMIT = 40;

    const findCostcoHistorySelect = () => {
      const selects = Array.from(doc.querySelectorAll?.("select") || []);
      return (
        selects.find((s) =>
          Array.from(s.options || []).some((o) =>
            /last\s+3\s+months|20\d{2}/i.test(String(o.textContent || o.value || ""))
          )
        ) || selects[0] || null
      );
    };

    const cycleQuartersAndCollect = async (collectFn) => {
      quartersScanned += 1;
      await collectFn();
      const sel = findCostcoHistorySelect();
      if (!sel || !sel.options || sel.options.length <= 1) return;
      const currentVal = sel.value;
      const targetOpts = Array.from(sel.options).filter(
        (o) => o.value && o.value !== currentVal && quarterOptionMatchesLookback(o.textContent || o.value, cutoffDate)
      );
      for (const opt of targetOpts.slice(0, 20)) {
        const prevSig = String(doc.querySelector("main")?.innerText || doc.body?.innerText || "").slice(0, 600);
        try {
          sel.value = opt.value;
          sel.dispatchEvent(new Event("change", { bubbles: true }));
        } catch (_) {
          break;
        }
        const waitStart = Date.now();
        while (Date.now() - waitStart < 1800) {
          await new Promise((r) => setTimeout(r, 180));
          const nowText = String(doc.querySelector("main")?.innerText || doc.body?.innerText || "");
          if (nowText.slice(0, 600) !== prevSig || /No orders are available|No receipts/i.test(nowText)) {
            await new Promise((r) => setTimeout(r, 150));
            break;
          }
        }
        quartersScanned += 1;
        await collectFn();
      }
    };

    // 1. Scrape Online tab orders
    await cycleQuartersAndCollect(() => {
      totalCandidateCards += scrapeCostcoDomCardsFromDocument(doc, seen, orders);
    });

    // 2. Switch to Warehouse tab and extract itemized In-Warehouse receipts via "View Receipt" modal
    const whTabBtn = Array.from(doc.querySelectorAll?.("button, [role='tab'], a") || []).find((el) =>
      /^Warehouse$/i.test(String(el.textContent || "").trim())
    );
    if (whTabBtn && typeof whTabBtn.click === "function") {
      try {
        const beforeWhSig = String(doc.querySelector("main")?.innerText || doc.body?.innerText || "").slice(0, 500);
        whTabBtn.click();
        const whWaitStart = Date.now();
        while (Date.now() - whWaitStart < 2500) {
          await new Promise((r) => setTimeout(r, 180));
          const curMain = String(doc.querySelector("main")?.innerText || doc.body?.innerText || "");
          if (
            curMain.slice(0, 500) !== beforeWhSig ||
            /\bIn-Warehouse\b|View Receipt/i.test(curMain)
          ) {
            await new Promise((r) => setTimeout(r, 200));
            break;
          }
        }

        const collectWarehousePage = async () => {
          const buttons = Array.from(doc.querySelectorAll?.("button, a") || []).filter((b) =>
            /^View Receipt$/i.test(String(b.textContent || "").trim())
          );
          if (buttons.length === 0) {
            const added = scrapeCostcoDomCardsFromDocument(doc, seen, orders);
            totalCandidateCards += added;
            return;
          }

          for (const btn of buttons) {
            let cardEl = btn.parentElement;
            for (let depth = 0; depth < 6 && cardEl; depth += 1) {
              const t = String(cardEl.textContent || "");
              if (/In-Warehouse/i.test(t) && /\$\s*[0-9,]+\.\d{2}/.test(t)) break;
              cardEl = cardEl.parentElement;
            }
            const cardText = String(cardEl?.textContent || "").replace(/\s+/g, " ").trim();
            const cardDateMatch = cardText.match(/\b(\d{1,2}\/\d{1,2}\/\d{4})\b/);
            const cardTotalMatch = cardText.match(/Total\s*(-?)\$([0-9]{1,3}(?:,[0-9]{3})*\.\d{2})(-?)/i) || cardText.match(/(-?)\$([0-9]{1,3}(?:,[0-9]{3})*\.\d{2})(-?)/);
            if (!cardDateMatch || !cardTotalMatch) continue;
            const parsedCardDate = new Date(cardDateMatch[1]);
            if (!isNaN(parsedCardDate.getTime()) && parsedCardDate < cutoffDate) continue;

            const amt = parseFloat(cardTotalMatch[2].replace(/,/g, ""));
            const isNeg = cardTotalMatch[1] === "-" || cardTotalMatch[3] === "-";
            const signedCardTotal = Number.isFinite(amt) ? (isNeg ? -amt : amt) : null;
            const cardKeyBase = `${cardDateMatch[1]}-${cardTotalMatch[2]}-${warehouseCards}`;
            warehouseCards += 1;
            totalCandidateCards += 1;
            if (seen.has(`wh-modal:${cardKeyBase}`)) continue;
            if (warehouseModalsParsed >= WAREHOUSE_MODAL_LIMIT) {
              // Fall back to card-level total with schema-matching fields so receipts past modal limit are kept
              seen.add(`wh-modal:${cardKeyBase}`);
              if (signedCardTotal !== null) {
                orders.push({
                  orderNumber: `wh-${cardDateMatch[1].replace(/\//g, "-")}-${cardTotalMatch[2].replace(/[^0-9]/g, "")}-${warehouseCards}`,
                  receiptType: "In-Warehouse",
                  orderPlacedDate: cardDateMatch[1],
                  orderTotal: signedCardTotal,
                  items: [],
                });
              }
              continue;
            }
            seen.add(`wh-modal:${cardKeyBase}`);

            let modalReceipt = null;
            if (typeof btn.click === "function") {
              try {
                btn.click();
                const modalDeadline = Date.now() + 2600;
                while (Date.now() < modalDeadline) {
                  await new Promise((r) => setTimeout(r, 150));
                  const modalText = extractCostcoReceiptModalText(doc);
                  if (modalText && (/SUBTOTAL|TOTAL|\*{3,}/i.test(modalText) || /\b\d{20,26}\b/.test(modalText))) {
                    modalReceipt = parseCostcoWarehouseReceiptText(modalText);
                    break;
                  }
                }
              } catch (_) {}

              // Close modal cleanly before continuing to next receipt
              const closeBtn = Array.from(
                doc.querySelectorAll?.('[role="dialog"] button, .MuiDialog-root button') || []
              ).find(
                (cb) =>
                  /^Close$/i.test(String(cb.textContent || "").trim()) ||
                  /close/i.test(String(cb.getAttribute?.("aria-label") || ""))
              );
              if (closeBtn && typeof closeBtn.click === "function") {
                try { closeBtn.click(); } catch (_) {}
              } else if (typeof KeyboardEvent === "function") {
                try {
                  doc.dispatchEvent?.(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
                } catch (_) {}
              }
              const closeWaitStart = Date.now();
              while (Date.now() - closeWaitStart < 1000) {
                if (!doc.querySelector?.('[role="dialog"], .MuiDialog-root')) break;
                await new Promise((r) => setTimeout(r, 80));
              }
            }

            if (modalReceipt) {
              warehouseModalsParsed += 1;
              const orderNumber = modalReceipt.transactionBarcode || `wh-${cardKeyBase}`;
              if (seen.has(orderNumber)) continue;
              seen.add(orderNumber);
              orders.push({
                orderNumber,
                transactionBarcode: modalReceipt.transactionBarcode || undefined,
                receiptType: "In-Warehouse",
                warehouseName: modalReceipt.warehouseName || undefined,
                orderPlacedDate: modalReceipt.date || cardDateMatch[1],
                orderTotal: modalReceipt.orderTotal ?? signedCardTotal,
                subTotal: modalReceipt.subTotal,
                taxes: modalReceipt.taxes,
                itemArray: modalReceipt.itemArray,
                tenderArray: modalReceipt.tenderArray,
              });
            } else {
              const fallbackId = `wh-${cardKeyBase}`;
              if (seen.has(fallbackId)) continue;
              seen.add(fallbackId);
              orders.push({
                orderNumber: fallbackId,
                receiptType: "In-Warehouse",
                orderPlacedDate: cardDateMatch[1],
                orderTotal: signedCardTotal,
                items: [],
              });
            }
          }
        };

        await cycleQuartersAndCollect(collectWarehousePage);
      } catch (_) {}
    }

    return {
      ok: true,
      orders,
      diag: {
        url: String(globalThis.location?.href || ""),
        candidateCards: totalCandidateCards,
        quartersScanned,
        warehouseCards,
        warehouseModalsParsed,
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
        const idata = pp?.phRedesignInitialData || pp?.initialData;
        nextDataKeys = Object.keys(idata?.data || idata || pp || {}).slice(0, 12);
        for (const root of [pp?.phRedesignInitialData, pp?.initialData, pp?.initialState, pp]) {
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
      'a[href*="/orders/"], a[href*="/order/"], button[aria-label*="View details" i], [data-testid*="order-card" i], [data-automation-id*="order" i]'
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
      const amtMatch =
        text.match(/\b(?:Order\s+total|Total)\s*:?\s*\$([0-9]{1,3}(?:,[0-9]{3})*\.\d{2})/i) ||
        text.match(/\$([0-9]{1,3}(?:,[0-9]{3})*\.\d{2})/);
      const dateMatch = text.match(WM_DATE_RE);
      if (!amtMatch || !dateMatch) continue;
      const resolvedDate = resolveDomDateToIso(dateMatch[1]);
      if (!resolvedDate) continue;
      const syntheticId = `wm-${resolvedDate}-${amtMatch[1].replace(/[^0-9]/g, "")}`;
      const orderId = hrefId || textId || syntheticId;
      if (/^(details|history|recent|list|pickup|delivery)$/i.test(orderId) || seen.has(orderId)) {
        continue;
      }
      seen.add(orderId);
      const items = [];
      const seenItemNames = new Set();
      const itemLinkEls = Array.from(card.querySelectorAll?.('a[href*="/ip/"]') || []);
      const itemSourceEls = itemLinkEls.length > 0 ? itemLinkEls : Array.from(card.querySelectorAll?.("img[alt]") || []);
      for (const itemEl of itemSourceEls) {
        const name = (itemEl.tagName === "IMG" ? itemEl.getAttribute?.("alt") : itemEl.textContent || "")
          .replace(/\s+/g, " ")
          .trim();
        const key = name.toLowerCase();
        if (
          name &&
          name.length > 2 &&
          !/^(?:walmart|delivered|shipped|canceled|cancelled|returned|pickup|delivery|order\s+details|view\s+details|reorder|buy\s+again)/i.test(name) &&
          !seenItemNames.has(key)
        ) {
          seenItemNames.add(key);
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
      const p =
        pageRoot === "costco.com"
          ? scrapeCostcoDomOrders({
              lookbackDays: message?.lookbackDays,
              waitForHydration: Boolean(message?.waitForHydration),
            })
          : Promise.resolve({ ok: false, orders: [], error: "Not a Costco page" });
      if (typeof globalThis.browser !== "undefined") return p;
      p.then((res) => sendResponse?.(res));
      return true;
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
          retryAfter: resp.headers?.get?.("retry-after") || null,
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
  globalThis.__milkweedRetailerProxyHelpers = {
    parseCostcoWarehouseReceiptText,
    extractCostcoReceiptModalText,
    scrapeCostcoDomOrders,
  };
})();
