/**
 * Quick Action Bar helper for Milkweed popup.
 * Determines which retailer sign-in buttons (if any) should be shown.
 *
 * Rules:
 *  - Wait until session checks (`retailerChecks`) have completed so logged-in sites never flash.
 *  - When all enabled retailers are logged in OK, returns [] so the bar hides completely.
 *  - Excludes any retailer whose latest session check reports `authenticated: true` (or that is not enabled).
 */

function inferPlatformFromUrl(url = "") {
  const lower = String(url || "").toLowerCase();
  if (lower.includes("amazon.com")) return "amazon";
  if (lower.includes("target.com")) return "target";
  if (lower.includes("shop.com") || lower.includes("shop.app")) return "shop_app";
  if (lower.includes("walmart.com")) return "walmart";
  if (lower.includes("costco.com")) return "costco";
  return null;
}

export function computeQuickActionStores({
  state = null,
  orphanCharges = [],
  retailerChecks = [],
  signinUrls = {},
} = {}) {
  const checks = Array.isArray(retailerChecks) ? retailerChecks : [];
  if (checks.length === 0) {
    return [];
  }

  // When all checked retailers are logged in OK, hide the bar completely.
  if (checks.every(c => Boolean(c.authenticated))) {
    return [];
  }

  const unauthedById = new Map(
    checks.filter(c => !c.authenticated).map(c => [c.id, c])
  );
  const storesToOpen = new Map();

  if (state?.receiptCount === 0) {
    for (const check of unauthedById.values()) {
      if (signinUrls[check.id]) {
        storesToOpen.set(check.id, {
          id: check.id,
          label: check.displayName,
          url: signinUrls[check.id],
        });
      }
    }
  }

  for (const ch of orphanCharges || []) {
    if (ch?.reason?.startsWith("0 ") && ch.storeUrl) {
      const platform = ch.platform || inferPlatformFromUrl(ch.storeUrl);
      // Strictly exclude any retailer that is logged in OK or not among unauthenticated enabled connectors
      if (!platform || !unauthedById.has(platform)) {
        continue;
      }
      if (!storesToOpen.has(platform)) {
        const check = unauthedById.get(platform);
        const mappedUrl = signinUrls[platform] || ch.storeUrl;
        storesToOpen.set(platform, {
          id: platform,
          label: ch.storeLabel || check?.displayName || "Store Orders",
          url: mappedUrl,
        });
      }
    }
  }

  return Array.from(storesToOpen.values());
}
