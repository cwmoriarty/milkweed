# Privacy Policy — Milkweed

> Last Updated: December 29, 2026

Milkweed ("the Extension") reconciles retail purchase receipts with your own Monarch Money transactions using a local-first architecture.

## 1. Data Collection and Transmission
- **Zero Third-Party Analytics or Telemetry**: Milkweed does not collect, log, store, or send analytics events, browsing history, user identifiers, or device fingerprints.
- **Direct Client-to-Account Communication Only**: All network requests happen directly between your browser and the accounts you sign in to and authorize:
  - `https://www.amazon.com/*` — reads your Amazon order history, digital orders, invoices, and payment settlement entries.
  - `https://app.monarch.com/*`, `https://api.monarch.com/*`, `https://app.monarchmoney.com/*`, and `https://api.monarchmoney.com/*` — reads your active Monarch Money session, queries untagged retail transactions, renders optional dashboard charts, and writes user-approved notes, categories, tags, and transaction splits.
  - Optional retail connectors stay off by default in Chrome and Firefox until you turn them on and grant permission. In Safari, you manage them in Safari's per-site extension settings:
    - Target: `https://www.target.com/*`, `https://api.target.com/*`, `https://gsp.target.com/*`
    - Shop Pay: `https://shop.com/*`, `https://www.shop.com/*`, `https://shop.app/*`, `https://pay.shop.app/*`
    - Walmart: `https://www.walmart.com/*`
    - Costco: `https://www.costco.com/*`, `https://ecom-api.costco.com/*`, `https://signin.costco.com/*`
  - Optional Transaction Map tiles and place lookup stay off by default in Chrome and Firefox until you grant permission. In Safari, you manage them in Safari's per-site extension settings:
    - OpenStreetMap Nominatim (`https://nominatim.openstreetmap.org/*`) — sends only deduplicated merchant/city search terms and an approximate geographic bounding box (`viewbox`) when you click Locate or search for a place on the Map tab. It never sends account numbers, amounts, dates, or tokens. Milkweed caches results locally on your device.
    - Map tiles (`https://server.arcgisonline.com/*` and `https://tile.openstreetmap.org/*`) — loads ArcGIS World Imagery, ArcGIS World Street Map, or OpenStreetMap tiles through the background worker after you grant Map permission and caches tiles locally in IndexedDB.
- **No External Servers or Relays**: Your financial records, purchase history, and session tokens never pass through any developer-operated server, proxy, or external AI service.

## 2. Local Storage and Authentication
- **Extension Storage (`storage.local`)**: Stored strictly on your device:
  - Settings and preferences (lookback window, cent tolerance, days tolerance, enabled connectors, learned category rules, UI toggles).
  - Your Monarch API token (read from your signed-in tab or entered manually) lets background scans call Monarch's API directly. Milkweed clears it when you sign out of Monarch.
  - Optional display cache of the signed-in email and last-scan receipt count per enabled retailer. Milkweed clears this on sign-out and excludes it from exported debug reports.
  - Temporary scan previews (expired after 30 minutes) and pre-sync rollback snapshots for 1-Click Undo.
  - Redacted local error diagnostics. Milkweed scrubs bearer tokens, JWTs, query secrets, and email addresses before saving.
- **Scan Cache (`IndexedDB` `milkweed_scan_cache_v1`)**: Milkweed caches normalized retailer receipts, Amazon order invoices, Monarch transaction windows, and map tiles locally so repeat syncs stay fast. Everything stays on your device.
- **Monarch Page Cache (`localStorage` on `app.monarch.com`)**: If you turn on multi-year dashboard charts, Milkweed caches daily cash-flow totals for the signed-in user in page `localStorage`. It clears them on account change or sign-out.
- **Credentials Never Stored**: Passwords, multi-factor codes, HttpOnly session cookies, and full payment card numbers are never stored or exported.

## 3. Data Sharing and Limited Use Compliance
- **No Sale or Transfer**: User data is never sold, rented, licensed, or shared with third parties, data brokers, or advertisers.
- **No Credit or Lending Use**: User data is never used to determine creditworthiness, lending eligibility, insurance pricing, or consumer credit scores.
- **Chrome Web Store Limited Use**: Milkweed follows the Chrome Web Store User Data Policy, including the Limited Use rules, for all data from browser APIs.

## 4. Contact
For privacy questions or bug reports, contact `cwm@cwmoriarty.com` or open an issue at `https://github.com/cwmoriarty/milkweed`.
