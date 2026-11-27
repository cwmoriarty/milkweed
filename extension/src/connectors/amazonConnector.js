/**
 * Amazon Connector.
 * Ingests physical orders, digital purchases, and shipment transactions from Amazon.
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
    const rawOrders = await this.client.fetchRecentOrders({ lookbackDays });
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - lookbackDays);

    return rawOrders
      .filter(o => o.orderDate && o.orderDate >= cutoff)
      .map(o => {
        return new NormalizedReceipt({
          sourcePlatform: "amazon",
          merchantName: "Amazon",
          orderId: o.orderId,
          orderDate: o.orderDate,
          totalAmount: o.totalAmount,
          refundAmount: o.refundAmount,
          lineItems: o.items,
          orderUrl: o.orderUrl,
        });
      });
  }
}
