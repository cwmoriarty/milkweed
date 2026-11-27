# Privacy Policy — Milkweed

> Last Updated: 2026-11-25

Milkweed ("the Extension") is designed with a strict local-first privacy model.

## 1. Data Collection and Transmission
- **No Third-Party Analytics or Telemetry**: The extension does not collect, log, or transmit any analytical data, user identifiers, or device fingerprints.
- **No External Servers**: The extension communicates solely with the official websites you authorize:
  - `https://*.amazon.com/*` (to retrieve your Amazon purchase invoices and payment settlement records).
  - `https://*.target.com/*`, `https://*.shop.app/*`, `https://*.walmart.com/*`, and `https://*.costco.com/*` (optional connectors enabled only when you explicitly grant permission in Settings).
  - `https://*.monarchmoney.com/*` and `https://api.monarchmoney.com/*` (to retrieve untagged transactions and apply matched item details).
- **No Intermediate Proxy**: At no point is your financial data, Amazon purchase history, or authentication token routed through any third-party server or proxy.

## 2. Storage and Credentials
- **Browser Local Storage**: The extension stores user preferences (such as lookback days, settlement window days, and matching tolerance) exclusively on your local device via the browser's `storage.local` API.
- **Session Cookies**: The extension accesses your existing Amazon and Monarch session cookies solely to authenticate requests directly from your browser. These cookies are never saved, persisted, or exported.

## 3. Data Retention and Sharing
- **No Monetization**: We do not sell, rent, license, or monetize your data under any circumstances.
- **No Third-Party Transfers**: We do not share your financial, banking, or purchase order information with any third parties or brokers.
- **No Advertising or Credit Scoring**: Data is never used or transferred for advertising purposes, nor for lending, creditworthiness, or consumer credit scoring determinations.
- **Single-Purpose Limited Use**: The extension requests only the minimum permissions necessary to perform user-initiated retail reconciliation, adhering strictly to the Chrome Web Store User Data Policy Limited Use requirements.

## 4. Contact
For questions regarding this privacy policy, open an issue at:
`https://github.com/cwmoriarty/milkweed`
