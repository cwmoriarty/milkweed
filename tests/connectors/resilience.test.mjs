import test, { afterEach } from "node:test";
import assert from "node:assert/strict";

import {
  classifyHttpStatus,
  parseRetryAfterMs,
  retryWithBackoff,
} from "../../extension/src/utils/resilience.js";
import { resolveMonarchTransactionCap } from "../../extension/src/clients/monarchUtils.js";
import { TargetConnector } from "../../extension/src/connectors/targetConnector.js";
import { WalmartConnector } from "../../extension/src/connectors/walmartConnector.js";

const ORIG_BROWSER = globalThis.browser;
const ORIG_CHROME = globalThis.chrome;
const ORIG_FETCH = globalThis.fetch;

afterEach(() => {
  if (ORIG_BROWSER === undefined) delete globalThis.browser;
  else globalThis.browser = ORIG_BROWSER;
  if (ORIG_CHROME === undefined) delete globalThis.chrome;
  else globalThis.chrome = ORIG_CHROME;
  if (ORIG_FETCH === undefined) delete globalThis.fetch;
  else globalThis.fetch = ORIG_FETCH;
});

test("classifyHttpStatus and parseRetryAfterMs classify retailer errors accurately", () => {
  assert.equal(classifyHttpStatus(200), "ok");
  assert.equal(classifyHttpStatus(401), "auth_expired");
  assert.equal(classifyHttpStatus(403), "blocked");
  assert.equal(classifyHttpStatus(418), "blocked");
  assert.equal(classifyHttpStatus(410), "gone");
  assert.equal(classifyHttpStatus(429), "rate_limited");
  assert.equal(classifyHttpStatus(503), "server_error");
  assert.equal(classifyHttpStatus(0), "network_error");

  assert.equal(parseRetryAfterMs("2", 500, 10_000), 2000);
  assert.equal(parseRetryAfterMs("999", 500, 5000), 5000);
  assert.equal(parseRetryAfterMs("invalid", 750, 5000), 750);
});

test("retryWithBackoff retries 429/503 with progress logs and never retries 401/403/410/418", async () => {
  let calls = 0;
  const logs = [];
  const res = await retryWithBackoff(
    async () => {
      calls += 1;
      if (calls === 1) return { ok: false, status: 429, headers: { get: () => null } };
      return { ok: true, status: 200 };
    },
    { label: "Walmart", maxRetries: 2, baseDelayMs: 5, maxDelayMs: 20, onProgress: (m) => logs.push(m) }
  );
  assert.equal(res.status, 200);
  assert.equal(calls, 2);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /HTTP 429.*retrying/);

  for (const nonRetryStatus of [401, 403, 410, 418]) {
    let n = 0;
    const out = await retryWithBackoff(
      async () => {
        n += 1;
        return { ok: false, status: nonRetryStatus };
      },
      { label: "Probe", maxRetries: 2, baseDelayMs: 5 }
    );
    assert.equal(out.status, nonRetryStatus);
    assert.equal(n, 1, `HTTP ${nonRetryStatus} must not be retried`);
  }
});

test("retryWithBackoff stops immediately on AbortSignal", async () => {
  const controller = new AbortController();
  controller.abort();
  let called = false;
  await assert.rejects(
    retryWithBackoff(
      async () => {
        called = true;
        return { ok: false, status: 429 };
      },
      { signal: controller.signal, baseDelayMs: 10 }
    ),
    { name: "AbortError" }
  );
  assert.equal(called, false);
});

test("resolveMonarchTransactionCap scales for large multi-year accounts", () => {
  assert.equal(resolveMonarchTransactionCap(60, 3000), 3000);
  assert.equal(resolveMonarchTransactionCap(180, 3000), 10_000);
  assert.equal(resolveMonarchTransactionCap(730, 3000), 25_000);
  assert.equal(resolveMonarchTransactionCap(1825, 3000), 50_000);
});

test("TargetConnector.checkAuthStatus catches revoked session even with cached email and degrades gracefully on 503", async () => {
  const store = { retailer_account_emails: { target: "user@example.com" } };
  globalThis.browser = {
    cookies: {
      getAll: async () => [
        { name: "idToken", value: `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, sut: "M" })).toString("base64url")}.sig` },
      ],
    },
    tabs: { query: async () => [] },
    storage: {
      local: {
        get: async () => ({ ...store }),
        set: async (patch) => Object.assign(store, patch),
      },
    },
  };

  const conn = new TargetConnector();
  conn._fetchTargetApiJson = async () => ({ ok: false, status: 401, via: "tabProxy", data: null });
  const revoked = await conn.checkAuthStatus();
  assert.equal(revoked.authenticated, false);
  assert.equal(revoked.authStrength, "verified");
  assert.equal(store.retailer_account_emails.target, undefined);

  // Safari cookie stripping (direct 401 with 0 tabs) degrades honestly to cookie-strength instead of false sign-out
  conn._fetchTargetApiJson = async () => ({ ok: false, status: 401, data: null });
  const safariStripped = await conn.checkAuthStatus();
  assert.equal(safariStripped.authenticated, true);
  assert.equal(safariStripped.authStrength, "cookie");
  assert.ok(safariStripped.warning);

  // Indeterminate 503 keeps cookie session with degraded authStrength
  conn._fetchTargetApiJson = async () => ({ ok: false, status: 503, data: null });
  const degraded = await conn.checkAuthStatus();
  assert.equal(degraded.authenticated, true);
  assert.equal(degraded.authStrength, "cookie");
  assert.ok(degraded.warning);
});

test("WalmartConnector.checkAuthStatus flags expired login redirect and marks captcha probe as cookie-strength", async () => {
  const store = { retailer_account_emails: { walmart: "user@example.com" } };
  globalThis.browser = {
    cookies: {
      getAll: async () => [{ name: "customer", value: "REGISTERED" }],
    },
    tabs: { query: async () => [] },
    storage: {
      local: {
        get: async () => ({ ...store }),
        set: async (patch) => Object.assign(store, patch),
      },
    },
  };

  const conn = new WalmartConnector();
  conn._fetchWithTabProxy = async () => ({ ok: true, status: 200, url: "https://www.walmart.com/account/login", text: async () => "" });
  const expired = await conn.checkAuthStatus();
  assert.equal(expired.authenticated, false);
  assert.equal(expired.authStrength, "verified");

  conn._fetchWithTabProxy = async () => ({ ok: true, status: 200, url: "https://www.walmart.com/orders", text: async () => "<html>Robot or human? px-captcha</html>" });
  const captcha = await conn.checkAuthStatus();
  assert.equal(captcha.authenticated, true);
  assert.equal(captcha.authStrength, "cookie");
  assert.ok(captcha.warning);
});
