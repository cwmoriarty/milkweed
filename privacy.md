# Privacy Policy — Milkweed

> Last Updated: November 28, 2026

Milkweed ("the Extension") reconciles retail purchase receipts with a user's own Monarch Money transactions using a strict local-first architecture.

## 1. Data Collection and Transmission
- **Zero Third-Party Analytics or Telemetry**: Milkweed does not collect, log, store, or transmit analytics events, browsing history, user identifiers, or device fingerprints.
- **Direct Client-to-Account Communication Only**: All network requests occur directly between your local browser and the accounts you explicitly use and authorize:
  - `https://*.amazon.com/*` — retrieves your Amazon order history, digital orders, and payment settlement amounts.
  - `https://*.target.com/*`, `https://*.shop.app/*`, `https://*.walmart.com/*`, and `https://*.costco.com/*` — optional retail connectors that remain disabled unless you explicitly enable them and grant browser host permission.
  - `https://*.monarchmoney.com/*` and `https://api.monarchmoney.com/*` — reads your active Monarch Money session token, queries untagged retail transactions, and writes user-approved notes, categories, tags, and transaction splits.
- **No External Servers or AI Relays**: Your financial records, purchase history, and session tokens never pass through any developer-operated server, proxy, or external AI/LLM service.

## 2. Local Storage and Authentication
- **Local Browser Storage (`storage.local`)**: Milkweed stores your reconciliation preferences (lookback window, cent tolerance, enabled connectors, learned category preferences), temporary scan previews, and pre-sync rollback snapshots (for the 1-Click Undo feature) solely on your own device.
- **Session Reuse**: Milkweed reads active session cookies and Monarch `localStorage` tokens strictly in memory to authenticate direct requests from your browser. Passwords, multi-factor codes, and full payment card numbers are never accessed, stored, or exported.

## 3. Data Sharing and Limited Use Compliance
- **No Sale or Transfer**: User data is never sold, rented, licensed, or shared with third parties, data brokers, or advertisers.
- **No Credit or Lending Use**: User data is never used to determine creditworthiness, lending eligibility, insurance pricing, or consumer credit scores.
- **Chrome Web Store Limited Use**: Milkweed's use of information received from browser APIs adheres strictly to the Chrome Web Store User Data Policy, including the Limited Use requirements.

## 4. Contact
For privacy questions or bug reports, contact `cwm@cwmoriarty.com` or open an issue at `https://github.com/cwmoriarty/milkweed`.
