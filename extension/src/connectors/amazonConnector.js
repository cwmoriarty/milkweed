/**
 * Amazon Connector.
 * Ingests physical orders, digital purchases, gift-card deductions, and exact
 * per-shipment card charges from Amazon's payments transactions feed.
 */

import { BaseConnector } from "./baseConnector.js";
import { AmazonClient } from "../clients/amazonClient.js";
import { NormalizedReceipt, NormalizedItem } from "../engine/models.js";
import { logDiag, throwIfAborted } from "../utils/diag.js";
import { cacheConnectorEmail, getCachedConnectorEmail } from "../utils/accountEmail.js";
import { AMAZON_INVOICE_TTL_MS, getScanCacheEntriesBatch, setScanCacheEntriesBatch } from "../utils/scanCache.js";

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
      return {
        authenticated: true,
        authStrength: this.client.lastAuthStrength || "cookie",
        ...(this.client.lastAuthStrength === "cookie" ? { warning: "Cookie present (live check skipped without open tab)" } : {}),
        email: email || undefined,
        userIdentifier: email || "Amazon Session",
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

  async _fetchRecentReceiptsInner({ lookbackDays = 60, onProgress = null, signal = null, forceRefresh = false, cache = null }) {
    this.lastFetchWarnings = [];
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
    const allKnownOrderIds = new Set(rawOrders.map(o => o.orderId).filter(Boolean));
    const seenOrderIds = new Set(inWindowOrders.map(o => o.orderId));

    // Synthesize stub orders from `/cpe/yourpayments/transactions` swipes for any in-window orderId
    // that wasn't returned on `/your-orders/orders` at all (e.g. Whole Foods, Fresh, digital, or SPA-hydrated pages)
    for (const [orderId, swipes] of chargesByOrderId.entries()) {
      if (seenOrderIds.has(orderId) || allKnownOrderIds.has(orderId)) continue;
      const datedSwipe = swipes.find(s => s.date instanceof Date && !isNaN(s.date.getTime()));
      const effectiveDate = datedSwipe ? datedSwipe.date : null;
      if (!effectiveDate || effectiveDate < cutoff) continue;

      const sumAmt = Math.round(swipes.reduce((acc, s) => acc + s.amount, 0) * 100) / 100;
      seenOrderIds.add(orderId);
      inWindowOrders.push({
        orderId,
        orderDate: effectiveDate,
        totalAmount: sumAmt,
        items: [],
      });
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

    // Lazily enrich multi-item or missing-price orders via Amazon's printable order summary
    const invoiceCap =
      lookbackDays >= 3650 ? 600 : lookbackDays >= 1825 ? 400 : lookbackDays >= 1095 ? 250 : lookbackDays >= 365 ? 120 : 40;
    const allNeedsInvoice = inWindowOrders
      .filter(
        o =>
          o.orderId &&
          typeof this.client.fetchOrderInvoiceDetails === "function" &&
          (o.totalAmount === null ||
            !o.items ||
            o.items.length === 0 ||
            (o.items.length > 1 && o.items.some(i => i.unitPrice === null)))
      )
      .sort((a, b) => {
        const aNoTot = a.totalAmount === null ? 0 : 1;
        const bNoTot = b.totalAmount === null ? 0 : 1;
        if (aNoTot !== bNoTot) return aNoTot - bNoTot;
        const aNoItems = !a.items || a.items.length === 0 ? 0 : 1;
        const bNoItems = !b.items || b.items.length === 0 ? 0 : 1;
        return aNoItems - bNoItems;
      });
    const needsInvoice = allNeedsInvoice.slice(0, invoiceCap);
    if (allNeedsInvoice.length > invoiceCap) {
      const skipCount = allNeedsInvoice.length - invoiceCap;
      const invWarn = `Amazon: invoice enrichment capped at ${invoiceCap} of ${allNeedsInvoice.length} multi-item orders (${skipCount} using order-card totals).`;
      this.lastFetchWarnings.push(invWarn);
      onProgress?.(invWarn);
    }

    const invoiceByOrderId = new Map();
    if (needsInvoice.length > 0) {
      let cachedInvHits = 0;
      const toFetch = [];
      const cacheMap = !forceRefresh
        ? await getScanCacheEntriesBatch(needsInvoice.map((o) => `amz_inv:${o.orderId}`), { maxAgeMs: AMAZON_INVOICE_TTL_MS, cache })
        : new Map();
      for (const ord of needsInvoice) {
        const hit = cacheMap.get(`amz_inv:${ord.orderId}`);
        if (hit?.data) {
          cachedInvHits += 1;
          invoiceByOrderId.set(ord.orderId, hit.data);
          if (!chargesByOrderId.has(ord.orderId) && Array.isArray(hit.data.swipes) && hit.data.swipes.length > 0) {
            chargesByOrderId.set(ord.orderId, hit.data.swipes);
          }
          continue;
        }
        toFetch.push(ord);
      }
      if (cachedInvHits > 0) {
        onProgress?.(`Amazon: reused ${cachedInvHits} cached invoice(s); fetching ${toFetch.length} new...`);
      } else {
        onProgress?.(`Amazon: loading itemized invoice prices for ${toFetch.length} multi-item order(s) (cap=${invoiceCap})...`);
      }
      const toPersist = [];
      const concurrency = 6;
      for (let i = 0; i < toFetch.length; i += concurrency) {
        throwIfAborted(signal);
        const batch = toFetch.slice(i, i + concurrency);
        await Promise.all(
          batch.map(async (ord) => {
            try {
              const inv = await this.client.fetchOrderInvoiceDetails(ord.orderId);
              if (inv) {
                invoiceByOrderId.set(ord.orderId, inv);
                if (!chargesByOrderId.has(ord.orderId) && Array.isArray(inv.swipes) && inv.swipes.length > 0) {
                  chargesByOrderId.set(ord.orderId, inv.swipes);
                }
                if (inv.totalAmount != null || inv.items?.length > 0 || inv.swipes?.length > 0) {
                  toPersist.push({ key: `amz_inv:${ord.orderId}`, data: inv });
                }
              }
            } catch (e) { logDiag("amazonConnector:144", e); }
          })
        );
      }
      if (toPersist.length > 0) {
        await setScanCacheEntriesBatch(toPersist, { cache });
      }
      onProgress?.(
        `Amazon: enriched ${invoiceByOrderId.size}/${needsInvoice.length} invoice(s); ${inWindowOrders.length} in-window order(s) total.`
      );
    }

    return inWindowOrders.map(o => {
        const inv = invoiceByOrderId.get(o.orderId) || null;
        const isRefundOnlyStub = o.status === "REFUND" && o.totalAmount === null;
        const effectiveTotal = isRefundOnlyStub ? null : (o.totalAmount ?? inv?.totalAmount ?? null);
        const effectiveItems =
          inv?.items?.length > 0 &&
          (!o.items || o.items.length === 0 || o.items.some(i => i.unitPrice === null))
            ? inv.items
            : o.items && o.items.length > 0
              ? o.items
              : [new NormalizedItem({ name: `Amazon Order #${o.orderId}`, unitPrice: effectiveTotal ?? o.refundAmount ?? null })];

        const swipes = chargesByOrderId.get(o.orderId) || [];
        const swipeTotal =
          swipes.length > 0
            ? Math.round(swipes.reduce((acc, s) => acc + s.amount, 0) * 100) / 100
            : null;

        // If payment feed or printable invoice shows a single net charge smaller than invoice total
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
          merchantName: "Amazon",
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
