# Privacy Policy — Milkweed

> Last Updated: December 14, 2026

Milkweed ("the Extension") reconciles retail purchase receipts with your own Monarch Money transactions using a local-first architecture.

## 1. Data Collection and Transmission
- **Zero Third-Party Analytics or Telemetry**: Milkweed does not collect, log, store, or transmit analytics events, browsing history, user identifiers, or device fingerprints.
- **Direct Client-to-Account Communication Only**: All network requests happen directly between your browser and the accounts you sign in to and authorize:
  - `https://www.amazon.com/*` — reads your Amazon order history, digital orders, invoices, and payment settlement entries.
  - `https://app.monarch.com/*`, `https://api.monarch.com/*`, `https://app.monarchmoney.com/*`, and `https://api.monarchmoney.com/*` — reads your active Monarch Money session, queries untagged retail transactions, renders optional dashboard charts, and writes user-approved notes, categories, tags, and transaction splits.
  - Optional retail connectors (disabled by default in Chrome and Firefox until you enable them and grant permission; managed through Safari's per-site extension settings in the Safari build):
    - Target: `https://www.target.com/*`, `https://api.target.com/*`, `https://gsp.target.com/*`
    - Shop Pay: `https://shop.com/*`, `https://www.shop.com/*`, `https://shop.app/*`, `https://pay.shop.app/*`
    - Walmart: `https://www.walmart.com/*`
    - Costco: `https://www.costco.com/*`, `https://ecom-api.costco.com/*`, `https://signin.costco.com/*`
  - Optional Transaction Map tiles & place lookup (disabled by default in Chrome and Firefox until granted; managed through Safari's per-site extension settings in Safari):
    - OpenStreetMap Nominatim (`https://nominatim.openstreetmap.org/*`) — sends only deduplicated merchant/city place search terms when you run Location Search on the Map tab (never account numbers, amounts, dates, or session tokens); results are cached locally on your device.
    - Street map tiles (`https://a.basemaps.cartocdn.com/*`, `https://b.basemaps.cartocdn.com/*`, `https://c.basemaps.cartocdn.com/*`, `https://d.basemaps.cartocdn.com/*`, `https://tile.openstreetmap.org/*`) — loads map tile images through the extension background worker.
- **No External Servers or Relays**: Your financial records, purchase history, and session tokens never pass through any developer-operated server, proxy, or external AI service.

## 2. Local Storage and Authentication
- **Extension Storage (`storage.local`)**: Stored strictly on your device:
  - Settings and preferences (lookback window, cent tolerance, enabled connectors, learned category rules, UI toggles).
  - Your Monarch API token (detected from your signed-in Monarch tab or entered manually) so background scans and the Milkweed tab can authenticate directly with Monarch's API; cleared when you sign out of Monarch.
  - Optional display cache of the signed-in email address and last-scan receipt count per enabled retailer (cleared when a retailer session signs out and excluded from exported debug reports).
  - Temporary scan previews (expired after 30 minutes) and pre-sync rollback snapshots for 1-Click Undo.
  - Redacted local error diagnostics (bearer tokens, JWTs, query secrets, and email addresses are scrubbed before storage).
- **Monarch Page Cache (`localStorage` on `app.monarch.com`)**: When the optional multi-year dashboard charts are enabled, Milkweed caches daily cash-flow totals scoped to the signed-in Monarch user in page `localStorage` to avoid repeat API calls and purges them on account change or sign-out.
- **Credentials Never Stored**: Passwords, multi-factor codes, HttpOnly session cookies, and full payment card numbers are never stored or exported.

## 3. Data Sharing and Limited Use Compliance
- **No Sale or Transfer**: User data is never sold, rented, licensed, or shared with third parties, data brokers, or advertisers.
- **No Credit or Lending Use**: User data is never used to determine creditworthiness, lending eligibility, insurance pricing, or consumer credit scores.
- **Chrome Web Store Limited Use**: Milkweed's use of information received from browser APIs adheres strictly to the Chrome Web Store User Data Policy, including the Limited Use requirements.

## 4. Contact
For privacy questions or bug reports, contact `cwm@cwmoriarty.com` or open an issue at `https://github.com/cwmoriarty/milkweed`.
