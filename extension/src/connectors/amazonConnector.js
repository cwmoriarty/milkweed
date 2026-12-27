/**
 * Amazon Connector.
 * Ingests physical orders, digital purchases, gift-card deductions, and exact
 * per-shipment card charges from Amazon's payments transactions feed.
 */

import { BaseConnector } from "./baseConnector.js";
import { AmazonClient } from "../clients/amazonClient.js";
import { NormalizedReceipt, NormalizedItem } from "../engine/models.js";
import { logDiag, throwIfAborted } from "../utils/diag.js";
import {
  cacheConnectorEmail,
  getCachedConnectorEmail,
  cacheConnectorLabel,
  getCachedConnectorLabel,
} from "../utils/accountEmail.js";
import { mapItemToCategory } from "../engine/categoryMapper.js";
import {
  AMAZON_INVOICE_TTL_MS,
  getScanCacheEntriesBatch,
  setScanCacheEntriesBatch,
  deleteScanCacheByPrefix,
} from "../utils/scanCache.js";

const AMAZON_INVOICE_CACHE_PREFIX = "amz_inv_v3:";

function isWholeFoodsOrderUrl(url) {
  return /\/fopo\/|\/uff\/|wholefoods|wfm/i.test(String(url || ""));
}

function hasOnlySyntheticOrderStubs(items) {
  if (!Array.isArray(items) || items.length === 0) return true;
  return items.every((i) => /^(?:amazon|whole\s+foods(?:\s+market)?)\s+order\s*#?/i.test(String(i?.name || i?.title || "").trim()));
}

export class AmazonConnector extends BaseConnector {
  constructor() {
    super({
      id: "amazon",
      displayName: "Amazon",
      supportedMerchants: [
        "amazon",
        "amzn",
        "prime video",
        "kindle",
        "audible",
        "whole foods",
        "amazon fresh",
        "aws"
      ],
      requiredOrigins: [
        "https://www.amazon.com/*"
      ],
      supportsReverseLookup: false,
    });
    this.client = new AmazonClient();
  }

  async _ensureEmailCacheSanitized() {
    const FLAG = "amazon_email_cache_v2";
    try {
      const api = globalThis.browser || globalThis.chrome;
      if (!api?.storage?.local?.get || !api?.storage?.local?.set) return;
      const stored = await api.storage.local.get(FLAG);
      if (stored?.[FLAG]) return;
      this.client.lastAccountEmail = null;
      await cacheConnectorEmail(this.id, null);
      await api.storage.local.set({ [FLAG]: true });
    } catch (e) {
      logDiag("amazonConnector.sanitizeEmailCache", e);
    }
  }

  async checkAuthStatus({ allowEmailTabLookup = false } = {}) {
    try {
      await this._ensureEmailCacheSanitized();
      const isAuthed = await this.client.checkAuthStatus();
      if (!isAuthed) {
        this.client.lastAccountEmail = null;
        await cacheConnectorEmail(this.id, null);
        await cacheConnectorLabel(this.id, null);
        return { authenticated: false };
      }
      let email = this.client.lastAccountEmail || (await getCachedConnectorEmail(this.id));
      if (!email && typeof this.client.fetchAccountEmailDirect === "function") {
        email = await this.client.fetchAccountEmailDirect();
      }
      if (!email && allowEmailTabLookup && typeof this.client.fetchAccountEmail === "function") {
        email = await this.client.fetchAccountEmail({ allowAutoTab: true });
      }
      if (email) {
        this.client.lastAccountEmail = email;
        await cacheConnectorEmail(this.id, email);
      }
      let accountLabel = email || (await getCachedConnectorLabel(this.id));
      if (!accountLabel && typeof this.client.fetchAccountGreetingDirect === "function") {
        const greeting = await this.client.fetchAccountGreetingDirect();
        if (greeting) {
          accountLabel = greeting;
          await cacheConnectorLabel(this.id, greeting);
        }
      }
      return {
        authenticated: true,
        authStrength: this.client.lastAuthStrength || "cookie",
        ...(this.client.lastAuthStrength === "cookie" ? { warning: "Cookie present (live check skipped without open tab)" } : {}),
        email: email || undefined,
        userIdentifier: accountLabel || "Amazon Session",
      };
    } finally {
      if (allowEmailTabLookup) {
        await this.client.cleanupAutoProxyTab?.();
      }
    }
  }

  async fetchRecentReceipts({ lookbackDays = 60, onProgress = null, signal = null, forceRefresh = false, cache = null }) {
    try {
      return await this._fetchRecentReceiptsInner({ lookbackDays, onProgress, signal, forceRefresh, cache });
    } finally {
      await this.client.cleanupAutoProxyTab?.();
    }
  }

  async _pruneLegacyInvoiceCache(cache) {
    const FLAG = "amz_inv_pruned_v3";
    try {
      const api = globalThis.browser || globalThis.chrome;
      if (api?.storage?.local?.get && api?.storage?.local?.set) {
        const stored = await api.storage.local.get(FLAG);
        if (stored?.[FLAG]) return;
        await Promise.all([
          deleteScanCacheByPrefix("amz_inv:", { cache }),
          deleteScanCacheByPrefix("amz_inv_v2:", { cache }),
        ]);
        await api.storage.local.set({ [FLAG]: true });
      }
    } catch (e) {
      logDiag("amazonConnector.pruneLegacyInvoiceCache", e);
    }
  }

  async _fetchRecentReceiptsInner({ lookbackDays = 60, onProgress = null, signal = null, forceRefresh = false, cache = null }) {
    this.lastFetchWarnings = [];
    await this._pruneLegacyInvoiceCache(cache);
    const [ordersRes, paymentsRes] = await Promise.allSettled([
      this.client.fetchRecentOrders({ lookbackDays, onProgress, signal }),
      this.client.fetchPaymentsFeed({ lookbackDays, onProgress, signal }),
    ]);
    throwIfAborted(signal);
    if (Array.isArray(this.client.lastFetchWarnings) && this.client.lastFetchWarnings.length > 0) {
      this.lastFetchWarnings.push(...this.client.lastFetchWarnings);
    }

    // Capture and cache signed-in Amazon email once per session while helper/open tab is active
    try {
      if (!(await getCachedConnectorEmail(this.id)) && typeof this.client.fetchAccountEmail === "function") {
        const email = await this.client.fetchAccountEmail({ allowAutoTab: false });
        if (email) {
          this.client.lastAccountEmail = email;
          await cacheConnectorEmail(this.id, email);
        }
      }
    } catch (e) {
      logDiag("amazonConnector.fetchAccountEmail", e);
    }

    const rawOrders = ordersRes.status === "fulfilled" ? ordersRes.value : [];
    const paymentSwipes = paymentsRes.status === "fulfilled" ? paymentsRes.value : [];
    onProgress?.(`Amazon: correlating ${rawOrders.length} order(s) with ${paymentSwipes.length} payment settlement swipe(s)...`);

    // Index actual card charges and refunds by Amazon Order ID
    const chargesByOrderId = new Map();
    const refundsByOrderId = new Map();
    for (const swipe of paymentSwipes) {
      if (!swipe?.orderId || !Number.isFinite(swipe.amount)) continue;
      if (swipe.isRefund) {
        const prev = refundsByOrderId.get(swipe.orderId) || 0;
        refundsByOrderId.set(swipe.orderId, Math.round((prev + swipe.amount) * 100) / 100);
      } else {
        if (!chargesByOrderId.has(swipe.orderId)) {
          chargesByOrderId.set(swipe.orderId, []);
        }
        chargesByOrderId.get(swipe.orderId).push(swipe);
      }
    }

    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - lookbackDays);
    const inWindowOrders = rawOrders.filter(o => o.orderDate && o.orderDate >= cutoff);
    const undatedCount = rawOrders.filter(o => !o.orderDate).length;
    if (undatedCount > 0) {
      onProgress?.(`Amazon: skipped ${undatedCount} order(s) without a readable order date.`);
    }
    const rawOrdersById = new Map(rawOrders.filter(o => o?.orderId).map(o => [o.orderId, o]));
    const seenOrderIds = new Set(inWindowOrders.map(o => o.orderId));

    // Recover orders skipped for unparseable/pre-cutoff orderDate (or absent from /your-orders/orders)
    // whenever `/cpe/yourpayments/transactions` has an in-window settlement swipe for them.
    for (const [orderId, swipes] of chargesByOrderId.entries()) {
      if (seenOrderIds.has(orderId)) continue;
      const datedSwipe = swipes.find(s => s.date instanceof Date && !isNaN(s.date.getTime()));
      const effectiveDate = datedSwipe ? datedSwipe.date : null;
      if (!effectiveDate || effectiveDate < cutoff) continue;

      const sumAmt = Math.round(swipes.reduce((acc, s) => acc + s.amount, 0) * 100) / 100;
      const existingRaw = rawOrdersById.get(orderId);
      seenOrderIds.add(orderId);
      inWindowOrders.push(
        existingRaw
          ? { ...existingRaw, orderDate: effectiveDate, totalAmount: existingRaw.totalAmount ?? sumAmt }
          : { orderId, orderDate: effectiveDate, totalAmount: sumAmt, items: [] }
      );
    }
    for (const [orderId, refAmt] of refundsByOrderId.entries()) {
      if (seenOrderIds.has(orderId)) continue;
      const refundSwipe = paymentSwipes.find(s => s.orderId === orderId && s.isRefund);
      const effectiveDate =
        refundSwipe?.date instanceof Date && !isNaN(refundSwipe.date.getTime())
          ? refundSwipe.date
          : null;
      if (!effectiveDate || effectiveDate < cutoff) continue;

      seenOrderIds.add(orderId);
      inWindowOrders.push({
        orderId,
        orderDate: effectiveDate,
        totalAmount: null,
        refundAmount: refAmt,
        status: "REFUND",
        items: [],
      });
    }

    // Lazily enrich multi-item or missing-price orders via Amazon's printable order summary.
    // Check amz_inv_v3: cache BEFORE applying invoiceCap as a per-scan network fetch budget!
    const invoiceCap =
      lookbackDays >= 3650 ? 1200 : lookbackDays >= 1825 ? 800 : lookbackDays >= 1095 ? 500 : lookbackDays >= 365 ? 300 : 180;
    const allNeedsInvoice = inWindowOrders
      .filter(
        o =>
          o.orderId &&
          typeof this.client.fetchOrderInvoiceDetails === "function" &&
          (o.totalAmount === null ||
            !o.items ||
            o.items.length === 0 ||
            hasOnlySyntheticOrderStubs(o.items) ||
            isWholeFoodsOrderUrl(o.orderUrl) ||
            (o.items.length > 1 && o.items.some(i => i.unitPrice === null)))
      )
      .sort((a, b) => {
        const aNoTot = a.totalAmount === null ? 0 : 1;
        const bNoTot = b.totalAmount === null ? 0 : 1;
        if (aNoTot !== bNoTot) return aNoTot - bNoTot;
        const aNoItems = hasOnlySyntheticOrderStubs(a.items) ? 0 : 1;
        const bNoItems = hasOnlySyntheticOrderStubs(b.items) ? 0 : 1;
        return aNoItems - bNoItems;
      });

    const invoiceByOrderId = new Map();
    if (allNeedsInvoice.length > 0) {
      let cachedInvHits = 0;
      const uncachedNeeds = [];
      const cacheMap = !forceRefresh
        ? await getScanCacheEntriesBatch(allNeedsInvoice.map((o) => `${AMAZON_INVOICE_CACHE_PREFIX}${o.orderId}`), { maxAgeMs: AMAZON_INVOICE_TTL_MS, cache })
        : new Map();
      for (const ord of allNeedsInvoice) {
        const hit = cacheMap.get(`${AMAZON_INVOICE_CACHE_PREFIX}${ord.orderId}`);
        const cachedData = hit?.data;
        const hasRealItems = Array.isArray(cachedData?.items) && cachedData.items.length > 0;
        const requiresItems = isWholeFoodsOrderUrl(ord.orderUrl) || hasOnlySyntheticOrderStubs(ord.items) || (ord.items?.length > 1);
        const usableCache = cachedData && (!requiresItems || hasRealItems);
        if (usableCache) {
          cachedInvHits += 1;
          invoiceByOrderId.set(ord.orderId, cachedData);
          if (!chargesByOrderId.has(ord.orderId) && Array.isArray(cachedData.swipes) && cachedData.swipes.length > 0) {
            chargesByOrderId.set(ord.orderId, cachedData.swipes);
          }
          continue;
        }
        uncachedNeeds.push(ord);
      }

      const toFetch = uncachedNeeds.slice(0, invoiceCap);
      if (uncachedNeeds.length > invoiceCap) {
        const skipCount = uncachedNeeds.length - invoiceCap;
        const invWarn = `Amazon: invoice enrichment capped at ${invoiceCap} new fetches of ${uncachedNeeds.length} uncached orders (${skipCount} using order-card totals).`;
        this.lastFetchWarnings.push(invWarn);
        onProgress?.(invWarn);
      }

      if (cachedInvHits > 0) {
        onProgress?.(`Amazon: reused ${cachedInvHits} cached invoice(s); fetching ${toFetch.length} new...`);
      } else if (toFetch.length > 0) {
        onProgress?.(`Amazon: loading itemized invoice prices for ${toFetch.length} multi-item order(s) (cap=${invoiceCap})...`);
      }

      const concurrency = 5;
      for (let i = 0; i < toFetch.length; i += concurrency) {
        throwIfAborted(signal);
        const batch = toFetch.slice(i, i + concurrency);
        const batchToPersist = [];
        await Promise.all(
          batch.map(async (ord) => {
            try {
              const inv = await this.client.fetchOrderInvoiceDetails(ord.orderId, {
                orderUrl: ord.orderUrl,
                signal,
              });
              if (inv) {
                invoiceByOrderId.set(ord.orderId, inv);
                if (!chargesByOrderId.has(ord.orderId) && Array.isArray(inv.swipes) && inv.swipes.length > 0) {
                  chargesByOrderId.set(ord.orderId, inv.swipes);
                }
                const needsItems = isWholeFoodsOrderUrl(ord.orderUrl) || hasOnlySyntheticOrderStubs(ord.items) || (ord.items?.length > 1);
                if (inv.items?.length > 0 || (!needsItems && (inv.totalAmount != null || inv.swipes?.length > 0))) {
                  batchToPersist.push({ key: `${AMAZON_INVOICE_CACHE_PREFIX}${ord.orderId}`, data: inv });
                }
              }
            } catch (e) {
              if (signal?.aborted || e?.name === "AbortError") throw e;
              logDiag("amazonConnector:144", e);
            }
          })
        );
        // Persist after each batch so timeouts/aborts never discard already-fetched invoices
        if (batchToPersist.length > 0 && !signal?.aborted) {
          await setScanCacheEntriesBatch(batchToPersist, { cache });
        }
      }
      onProgress?.(
        `Amazon: enriched ${invoiceByOrderId.size}/${allNeedsInvoice.length} invoice(s); ${inWindowOrders.length} in-window order(s) total.`
      );
    }

    return inWindowOrders.map(o => {
        const inv = invoiceByOrderId.get(o.orderId) || null;
        const isRefundOnlyStub = o.status === "REFUND" && o.totalAmount === null;
        const effectiveTotal = isRefundOnlyStub ? null : (o.totalAmount ?? inv?.totalAmount ?? null);
        const isWholeFoods = Boolean(inv?.merchantName === "Whole Foods Market" || isWholeFoodsOrderUrl(o.orderUrl));
        const resolvedMerchantName = inv?.merchantName || (isWholeFoods ? "Whole Foods Market" : "Amazon");
        const rawEffectiveItems =
          inv?.items?.length > 0 &&
          (hasOnlySyntheticOrderStubs(o.items) || isWholeFoods || o.items.some(i => i.unitPrice === null))
            ? inv.items
            : o.items && o.items.length > 0
              ? o.items
              : [
                  new NormalizedItem({
                    name: `${resolvedMerchantName} Order #${o.orderId}`,
                    unitPrice: effectiveTotal ?? o.refundAmount ?? null,
                    inferredCategory: isWholeFoods ? "Groceries" : undefined,
                  }),
                ];
        const effectiveItems = isWholeFoods
          ? rawEffectiveItems.map((it) => {
              const title = it.name || it.title || "";
              const mapped = mapItemToCategory(title);
              if (mapped === "Shopping" && !it.inferredCategory) {
                return new NormalizedItem({
                  name: title,
                  quantity: it.quantity || 1,
                  unitPrice: it.unitPrice ?? it.price ?? null,
                  sku: it.sku,
                  itemUrl: it.itemUrl,
                  inferredCategory: "Groceries",
                });
              }
              return it;
            })
          : rawEffectiveItems;

        const swipes = chargesByOrderId.get(o.orderId) || [];
        const swipeTotal =
          swipes.length > 0
            ? Math.round(swipes.reduce((acc, s) => acc + s.amount, 0) * 100) / 100
            : null;

        // If payment feed or printable invoice shows net charges smaller than invoice total
        let netChargedAmount = o.netChargedAmount ?? null;
        let giftCardAmount = o.giftCardAmount ?? inv?.giftCardAmount ?? null;
        if (
          swipes.length === 1 &&
          swipeTotal !== null &&
          effectiveTotal !== null &&
          swipeTotal > 0 &&
          swipeTotal < effectiveTotal - 0.01
        ) {
          netChargedAmount = swipeTotal;
          if (!giftCardAmount) {
            giftCardAmount = Math.round((effectiveTotal - swipeTotal) * 100) / 100;
          }
        } else if (
          swipes.length > 1 &&
          swipeTotal !== null &&
          effectiveTotal !== null &&
          swipeTotal > 0 &&
          swipeTotal < effectiveTotal - 0.01 &&
          giftCardAmount !== null &&
          giftCardAmount > 0
        ) {
          netChargedAmount = swipeTotal;
        } else if (
          netChargedAmount === null &&
          effectiveTotal !== null &&
          giftCardAmount !== null &&
          giftCardAmount > 0 &&
          effectiveTotal > giftCardAmount
        ) {
          netChargedAmount = Math.round((effectiveTotal - giftCardAmount) * 100) / 100;
        }

        const firstCardSwipe = swipes.find(s => s.last4);
        const paymentMethod =
          o.paymentMethod ||
          inv?.paymentMethod ||
          (firstCardSwipe
            ? { cardBrand: firstCardSwipe.cardBrand || undefined, last4: firstCardSwipe.last4 }
            : null);

        const shipments =
          swipes.length > 1
            ? swipes.map((s, idx) => ({
                shipmentId: `${o.orderId}-S${idx + 1}`,
                amount: s.amount,
                date: s.date || o.orderDate,
                last4: s.last4 || null,
              }))
            : o.shipments || [];

        const refundAmount = o.refundAmount ?? refundsByOrderId.get(o.orderId) ?? null;

        return new NormalizedReceipt({
          sourcePlatform: "amazon",
          merchantName: resolvedMerchantName,
          orderId: o.orderId,
          orderDate: o.orderDate,
          totalAmount: effectiveTotal,
          subtotal: o.subtotal ?? inv?.subtotal ?? null,
          tax: o.tax ?? inv?.tax ?? null,
          shipping: o.shipping ?? inv?.shipping ?? null,
          giftCardAmount,
          netChargedAmount,
          tip: o.tip ?? inv?.tip ?? null,
          refundAmount,
          paymentMethod,
          shipments,
          lineItems: effectiveItems,
          orderUrl: o.orderUrl,
          status: isRefundOnlyStub ? "REFUND" : (o.status || "COMPLETED"),
        });
      });
  }
}
