# Publishing to Chrome Web Store & Firefox Add-ons

A step-by-step guide and store metadata reference for publishing the **Milkweed** extension to the **Chrome Web Store (CWS)** and **Firefox Add-ons (AMO)**.

---

## 1. Package the Extension

Before publishing or submitting an update, create a clean zip archive containing only the extension files:

```bash
cd extension
zip -r ../milkweed.zip manifest.json icons/ src/
```

Verify that `manifest.json` is located at the root of the zip file:

```bash
unzip -l ../milkweed.zip
```

---

## 2. Chrome Web Store (CWS) Submission

### Step 1: Create a Developer Account
1. Visit the [Chrome Developer Dashboard](https://chrome.google.com/webstore/devconsole).
2. Sign in with your Google account and pay the one-time $5 developer registration fee.

### Step 2: Upload the Zip Package
1. In the Developer Dashboard, click **"Add new item"**.
2. Drag and drop `milkweed.zip`.

### Step 3: Fill in Store Listing Details

* **Extension Name**: `Milkweed` (Max 75 characters)
* **Summary**: `Reconcile Amazon, Target, Shop Pay, Walmart, and Costco receipts directly to your Monarch Money transactions.` (Max 132 characters)
* **Detailed Description**:
  ```text
  Easily reconcile your retail order receipts with your Monarch Money transactions.

  Milkweed matches your orders across major retailers (Amazon, Target & Target Circle, Shop Pay / Shopify DTC, Walmart, and Costco) to bank charges in Monarch Money, adds itemized receipt notes with direct order links, and assigns accurate spending categories.

  Key Features:
  - 90% Spend Coverage: Reconciles major retail categories across Amazon, Target & Target Circle in-store, Shop Pay / Shopify DTC brands, Walmart, and Costco Wholesale.
  - Native Transaction Splitting: Automatically splits multi-item charges into distinct categorized transactions in Monarch with exact penny balancing.
  - Settlement Delay Matching: Reconciles charges from credit cards with settlement delays (e.g., Discover, Amex) where charges post days or weeks after the order date.
  - Split Shipment Matching: Identifies and matches partial package charges when retailers split a single order across multiple shipments.
  - Penny-Rounding Tolerance: Accounts for small cent discrepancies caused by localized taxes, discounts, or promotional credits.
  - Tag and Category Hygiene: Preserves your existing custom tags, assigns item-level categories (such as Groceries, Home Supplies, or Electronics), and appends audit tags.
  - Interactive Preview & Rollback: Inspect all matched orders, split charges, and proposed categories in a clean preview table before applying changes, with 1-click Undo rollback.

  How to Use:
  1. Ensure you are signed in to your retail accounts and Monarch Money in your browser.
  2. Click the Milkweed icon in your toolbar.
  3. (Optional) Open Settings to enable Target, Shop Pay, Walmart, or Costco connectors.
  4. Choose your lookback window and settlement delay settings.
  5. Click "Scan receipts" to review proposed transaction updates.
  6. Click "Apply matches" to sync receipts, line items, and categories.

  Privacy & Security:
  Milkweed runs entirely on your local machine. It connects directly between your browser, your authorized retail accounts, and Monarch Money. It contains zero third-party analytics, tracking, or intermediary servers. Your financial information stays strictly between you and your accounts.
  ```
* **Category**: `Productivity` or `Shopping`
* **Single Purpose**: `Reconciles retail orders, line-item receipts, and split shipments into Monarch Money personal finance transactions.`
* **Language**: `English`
* **Store Icon**: Automatically extracted from `icons/icon-128.png` in the zip.
* **Store Promotional Assets**:
  * Small Promo Tile: `assets/promo-tile-440x280.png` (440×280 px)
  * Marquee Banner: `assets/store-marquee-1280x800.png` (1280×800 px)
* **Screenshots**: Upload `assets/screenshot-popup-1280x800.png` (1280×800 px) showing the live popup and itemized match preview table.

### Step 4: Permissions Justification (Required by Review Team)

Under the **Privacy tab**, paste these plain-English justifications for each requested permission:

| Permission | Type | User-Facing Justification |
| :--- | :--- | :--- |
| `storage` | `permissions` | Stores user reconciliation preferences (such as lookback window and matching tolerance) and pre-mutation rollback snapshots locally for the 1-click Undo feature. |
| `cookies` | `permissions` | Reads active session cookies for Amazon, supported retail sites, and Monarch Money so the user can sync their receipts directly without entering or exposing passwords or API tokens. |
| `alarms` | `permissions` | Schedules a periodic background check (every 60 minutes) to update the extension toolbar icon badge counter with the count of unreconciled retail charges. |
| `scripting` | `permissions` | Injects the extension's same-origin receipt helper into already-open optional retailer tabs (such as Costco, Target, or Walmart) only after the user enables that retailer and grants host permission. |
| `*://*.amazon.com/*` | `host_permissions` | Retrieves the user's order history, package shipment receipts, and payment transactions directly from Amazon. |
| `*://*.monarchmoney.com/*` | `host_permissions` | Queries untagged bank transactions and submits itemized line-item notes, category updates, and transaction splits via Monarch Money. |
| `https://api.monarchmoney.com/*` | `host_permissions` | Executes authenticated GraphQL queries and mutations against Monarch Money's API. |
| `*://*.target.com/*` | `optional_host_permissions` | (Optional) Retrieves order receipts and Target Circle in-store register transactions when user enables the Target connector. |
| `*://*.shop.app/*` | `optional_host_permissions` | (Optional) Retrieves order receipts across Shopify DTC merchant storefronts when user enables the Shop Pay connector. |
| `*://*.walmart.com/*` | `optional_host_permissions` | (Optional) Retrieves Walmart grocery, delivery, and store purchase receipts when user enables the Walmart connector. |
| `*://*.costco.com/*` | `optional_host_permissions` | (Optional) Retrieves Costco.com and warehouse club register receipts when user enables the Costco connector. |

### Step 5: Privacy & Data Use Disclosures
* **Single purpose declaration**: Confirm the extension only performs retail-receipt-to-Monarch reconciliation.
* **Data collection**:
  * Does the extension collect user data? **No** (all processing happens in-memory locally in the user's browser).
  * Data transmission: Data is only transmitted directly between the user's browser and the official authorized retail / Monarch Money APIs. No third-party servers.
  * Certify that data is NOT sold to third parties, NOT used for creditworthiness/lending, and NOT used for unrelated purposes.
* **Privacy Policy URL**: Link to [`extension/PRIVACY.md`](extension/PRIVACY.md) (or your hosted GitHub URL: `https://github.com/cwmoriarty/milkweed/blob/main/extension/PRIVACY.md`).

### Step 6: Submit for Review
Click **"Submit for review"**. Standard Google review takes 24–72 hours.

---

## 3. Firefox Add-ons (AMO) Submission

### Step 1: Create a Firefox Developer Account
1. Visit the [Mozilla Add-on Developer Hub](https://addons.mozilla.org/developers/).
2. Sign in with your Firefox Account (free, no registration fee).

### Step 2: Submit a New Add-on
1. Click **"Submit a New Add-on"**.
2. Select **"On this site"** for a public listing on `addons.mozilla.org` (or **"On your own"** for self-distributed signed XPIs).
3. Upload `milkweed.zip`.

### Step 3: Manifest Validation
AMO will automatically parse `manifest.json`. The manifest already contains:
```json
"browser_specific_settings": {
  "gecko": {
    "id": "milkweed@cwmoriarty.com",
    "strict_min_version": "109.0"
  }
}
```
Validation will pass with zero errors.

### Step 4: Source Code Disclosure
AMO will prompt:
> *"Does your add-on contain source code that was minified, concatenated, or generated by a build tool?"*

Select **"No"**. The extension is written in standard, human-readable vanilla JavaScript without Webpack, Vite, or minification. Selecting "No" bypasses manual source code review delays.

### Step 5: Listing Details & Submission
1. Copy the title and detailed description from the Chrome Web Store section above.
2. Provide the support email or repository URL.
3. Click **"Submit Version"**. Automated security checks typically complete and approve the add-on within hours.

---

## 4. Releasing Updates

1. Increment `"version"` in [`extension/manifest.json`](extension/manifest.json) (e.g. `2.0.1`).
2. Re-run the packaging command:
   ```bash
   cd extension && zip -r ../milkweed.zip manifest.json icons/ src/
   ```
3. Upload the new zip in the Chrome Developer Dashboard and Mozilla Developer Hub under **"Upload New Package"** / **"Upload New Version"**.
