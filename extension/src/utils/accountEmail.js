/**
 * Shared helpers for extracting, validating, and caching signed-in retailer
 * account email addresses without storing or leaking raw secrets.
 */

import { logDiag } from "./diag.js";
import { deleteScanCacheByPrefix } from "./scanCache.js";

const STORAGE_KEY = "retailer_account_emails";
const LABEL_STORAGE_KEY = "retailer_account_labels";
const EMAIL_RE = /\b([A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})\b/i;
const STRICT_EMAIL_RE = /^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}$/i;
const JWT_RE = /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Z0-9a-z_-]+$/;

const IGNORED_EMAIL_DOMAINS = new Set([
  "amazon.com",
  "amazonsupport.com",
  "marketplace.amazon.com",
  "media-amazon.com",
  "ssl-images-amazon.com",
  "kindle.com",
  "target.com",
  "walmart.com",
  "wal-mart.com",
  "costco.com",
  "shopify.com",
  "shop.app",
  "shop.com",
  "example.com",
  "example.org",
  "sentry.io",
  "w3.org",
  "schema.org",
]);

const ASSET_EXTENSIONS = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "svg", "ico", "avif",
  "css", "js", "mjs", "cjs", "json", "woff", "woff2", "ttf", "eot",
  "map", "mp4", "webm", "pdf", "xml", "txt",
]);

let emailCacheWriteChain = Promise.resolve();

/**
 * Normalize and validate a candidate user email address, rejecting system/placeholder domains
 * and asset filenames (e.g. `amazon-logo@2x.png`, `icon@3x.webp`).
 */
export function normalizeAccountEmail(raw) {
  if (!raw || typeof raw !== "string") return null;
  let cleaned = raw.trim().replace(/^["'<(\s]+|["'>)\s,;.]+$/g, "");
  try {
    if (cleaned.includes("%40")) {
      cleaned = decodeURIComponent(cleaned).trim();
    }
  } catch (_) {
    // Keep original if malformed URI sequence
  }
  if (!STRICT_EMAIL_RE.test(cleaned)) return null;
  const lower = cleaned.toLowerCase();
  const domain = lower.split("@")[1] || "";
  if (!domain || IGNORED_EMAIL_DOMAINS.has(domain)) return null;
  if (/^\d+x\./i.test(domain)) return null;
  const tld = domain.split(".").pop() || "";
  if (!tld || ASSET_EXTENSIONS.has(tld)) return null;
  for (const blocked of IGNORED_EMAIL_DOMAINS) {
    if (domain.endsWith(`.${blocked}`)) return null;
  }
  const localPart = lower.split("@")[0] || "";
  if (
    /^(?:no-?reply|do-?not-?reply|donotreply|support|help|helpdesk|info|privacy|legal|notifications?|mailer-daemon|postmaster|orders?|service|customerservice|customer-service|billing|security|abuse|unsubscribe)$/.test(
      localPart
    )
  ) {
    return null;
  }
  return lower;
}

/**
 * Find the first valid user email address inside a freeform string or HTML snippet.
 */
export function findEmailInText(text) {
  if (!text || typeof text !== "string") return null;
  const matches = text.match(new RegExp(EMAIL_RE.source, "gi"));
  if (!matches) return null;
  for (const m of matches) {
    const normalized = normalizeAccountEmail(m);
    if (normalized) return normalized;
  }
  return null;
}

/**
 * Decode a JWT payload (without verifying signature) and extract any email claim.
 */
export function extractEmailFromJwt(token) {
  const raw = String(token || "").trim();
  if (!JWT_RE.test(raw)) return null;
  try {
    const b64 = raw.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const jsonStr =
      typeof atob === "function"
        ? atob(padded)
        : typeof Buffer !== "undefined"
          ? Buffer.from(padded, "base64").toString("utf8")
          : "";
    if (!jsonStr) return null;
    const payload = JSON.parse(jsonStr);
    const signInEmails = Array.isArray(payload?.signInNames)
      ? payload.signInNames
          .filter((entry) => entry && typeof entry === "object" && /email/i.test(String(entry.type || "")))
          .map((entry) => entry.value)
      : [payload?.signInNames?.emailAddress];
    const candidates = [
      payload?.email,
      Array.isArray(payload?.emails) ? payload.emails[0] : null,
      ...signInEmails,
      payload?.preferred_username,
      payload?.upn,
      payload?.logonId,
      payload?.username,
      payload?.sub,
    ];
    for (const c of candidates) {
      const normalized = normalizeAccountEmail(c);
      if (normalized) return normalized;
    }
  } catch (e) {
    logDiag("accountEmail.extractJwt", e);
  }
  return null;
}

/**
 * Persist or clear a connector's last-known signed-in email in browser.storage.local.
 * Serialized so concurrent connector checks never clobber each other.
 */
export function cacheConnectorEmail(connectorId, email) {
  const run = async () => {
    const browserAPI = globalThis.browser || globalThis.chrome;
    if (!connectorId || !browserAPI?.storage?.local?.get || !browserAPI?.storage?.local?.set) {
      return;
    }
    const normalized = normalizeAccountEmail(email);
    try {
      const data = await browserAPI.storage.local.get(STORAGE_KEY);
      const map = { ...(data?.[STORAGE_KEY] || {}) };
      const prevEmail = map[connectorId] || null;
      if (normalized) {
        if (prevEmail === normalized) return;
        map[connectorId] = normalized;
        if (prevEmail && prevEmail !== normalized) {
          // Account switched: purge cached receipts for this connector so accounts never mix
          deleteScanCacheByPrefix(`receipts:${connectorId}`).catch(() => {});
          if (connectorId === "amazon") deleteScanCacheByPrefix("amz_inv_v3:").catch(() => {});
        }
      } else {
        if (!(connectorId in map)) return;
        delete map[connectorId];
        // Sign-out: purge cached receipts/invoices so a later sign-in to a different account never mixes data
        deleteScanCacheByPrefix(`receipts:${connectorId}`).catch(() => {});
        if (connectorId === "amazon") deleteScanCacheByPrefix("amz_inv_v3:").catch(() => {});
      }
      await browserAPI.storage.local.set({ [STORAGE_KEY]: map });
    } catch (e) {
      logDiag("accountEmail.cache", e);
    }
  };
  const next = emailCacheWriteChain.then(run, run);
  emailCacheWriteChain = next.catch(() => {});
  return next;
}

/**
 * Read a connector's cached signed-in email from browser.storage.local.
 */
export async function getCachedConnectorEmail(connectorId) {
  const browserAPI = globalThis.browser || globalThis.chrome;
  if (!connectorId || !browserAPI?.storage?.local?.get) return null;
  try {
    const data = await browserAPI.storage.local.get(STORAGE_KEY);
    return normalizeAccountEmail(data?.[STORAGE_KEY]?.[connectorId] || null);
  } catch (e) {
    logDiag("accountEmail.readCache", e);
    return null;
  }
}

/**
 * Sanitize a non-email human-readable account label (e.g. "Christopher") when a
 * retailer hides the raw email behind passkey re-auth.
 */
export function normalizeAccountLabel(raw) {
  if (!raw || typeof raw !== "string") return null;
  const cleaned = raw.replace(/\s+/g, " ").trim().replace(/^["'`(<]+|["'`>),.;:!?]+$/g, "");
  if (cleaned.length < 2 || cleaned.length > 64) return null;
  if (/^(sign\s*in|log\s*in|account|your\s+account|guest|connected|session)$/i.test(cleaned)) {
    return null;
  }
  return cleaned;
}

/**
 * Persist or clear a connector's fallback signed-in display label in browser.storage.local.
 */
export function cacheConnectorLabel(connectorId, label) {
  const run = async () => {
    const browserAPI = globalThis.browser || globalThis.chrome;
    if (!connectorId || !browserAPI?.storage?.local?.get || !browserAPI?.storage?.local?.set) {
      return;
    }
    const normalized = normalizeAccountLabel(label);
    try {
      const data = await browserAPI.storage.local.get(LABEL_STORAGE_KEY);
      const map = { ...(data?.[LABEL_STORAGE_KEY] || {}) };
      if (normalized) {
        if (map[connectorId] === normalized) return;
        map[connectorId] = normalized;
      } else {
        if (!(connectorId in map)) return;
        delete map[connectorId];
        // Sign-out: purge cached receipts/invoices so a later sign-in to a different account never mixes data
        deleteScanCacheByPrefix(`receipts:${connectorId}`).catch(() => {});
        if (connectorId === "amazon") deleteScanCacheByPrefix("amz_inv_v3:").catch(() => {});
      }
      await browserAPI.storage.local.set({ [LABEL_STORAGE_KEY]: map });
    } catch (e) {
      logDiag("accountEmail.cacheLabel", e);
    }
  };
  const next = emailCacheWriteChain.then(run, run);
  emailCacheWriteChain = next.catch(() => {});
  return next;
}

/**
 * Read a connector's cached fallback display label from browser.storage.local.
 */
export async function getCachedConnectorLabel(connectorId) {
  const browserAPI = globalThis.browser || globalThis.chrome;
  if (!connectorId || !browserAPI?.storage?.local?.get) return null;
  try {
    const data = await browserAPI.storage.local.get(LABEL_STORAGE_KEY);
    return normalizeAccountLabel(data?.[LABEL_STORAGE_KEY]?.[connectorId] || null);
  } catch (e) {
    logDiag("accountEmail.readLabelCache", e);
    return null;
  }
}
