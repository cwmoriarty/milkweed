/**
 * Amazon Connector.
 * Ingests physical orders, digital purchases, gift-card deductions, and exact
 * per-shipment card charges from Amazon's payments transactions feed.
 */

import { BaseConnector } from "./baseConnector.js";
import { AmazonClient } from "../clients/amazonClient.js";
import { NormalizedReceipt } from "../engine/models.js";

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
        "*://*.amazon.com/*"
      ],
      supportsReverseLookup: false,
    });
    this.client = new AmazonClient();
  }

  async checkAuthStatus() {
    const isAuthed = await this.client.checkAuthStatus();
    return {
      authenticated: isAuthed,
      userIdentifier: isAuthed ? "Amazon Session" : undefined,
    };
  }

  async fetchRecentReceipts({ lookbackDays = 60 }) {
    const [ordersRes, paymentsRes] = await Promise.allSettled([
      this.client.fetchRecentOrders({ lookbackDays }),
      this.client.fetchPaymentsFeed(),
    ]);

    const rawOrders = ordersRes.status === "fulfilled" ? ordersRes.value : [];
    const paymentSwipes = paymentsRes.status === "fulfilled" ? paymentsRes.value : [];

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

    return rawOrders
      .filter(o => o.orderDate && o.orderDate >= cutoff)
      .map(o => {
        const swipes = chargesByOrderId.get(o.orderId) || [];
        const swipeTotal =
          swipes.length > 0
            ? Math.round(swipes.reduce((acc, s) => acc + s.amount, 0) * 100) / 100
            : null;

        // If payment feed shows a single net charge smaller than invoice total (e.g. gift card/points applied)
        let netChargedAmount = o.netChargedAmount ?? null;
        let giftCardAmount = o.giftCardAmount ?? null;
        if (
          swipes.length === 1 &&
          swipeTotal !== null &&
          o.totalAmount !== null &&
          swipeTotal > 0 &&
          swipeTotal < o.totalAmount - 0.01
        ) {
          netChargedAmount = swipeTotal;
          if (!giftCardAmount) {
            giftCardAmount = Math.round((o.totalAmount - swipeTotal) * 100) / 100;
          }
        }

        const firstCardSwipe = swipes.find(s => s.last4);
        const paymentMethod =
          o.paymentMethod ||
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
          totalAmount: o.totalAmount,
          giftCardAmount,
          netChargedAmount,
          tip: o.tip ?? null,
          refundAmount,
          paymentMethod,
          shipments,
          lineItems: o.items,
          orderUrl: o.orderUrl,
        });
      });
  }
}
