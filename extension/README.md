# Milkweed — Cross-Browser Extension

A cross-browser Manifest V3 extension for Chrome, Firefox, Edge, Brave, and Safari. It syncs retail receipts from Amazon, Target, Shop Pay, Walmart, and Costco to Monarch Money inside your browser.

---

## Why a Browser Extension?

1. **Zero Auth Friction**: You already stay signed in to your stores and Monarch Money. Milkweed reuses those session cookies, so you skip passwords, 2FA, and CAPTCHAs.
2. **Multi-Retailer Coverage**: Supports major retail categories (~90% spend coverage) with Amazon, Target & Target Circle, Shop Pay / Shopify DTC, Walmart, and Costco. Retailers can be toggled on or off with dynamic permissions.
3. **Client-Side Matching**: Executes the multi-tiered matching engine directly in your browser without sending raw data to third-party servers.
4. **Interactive Reconciliation Preview**: View matched orders, split shipments, and category proposals in a structured table before committing any updates to Monarch.

---

## Local Development & Testing

### Chrome / Brave / Edge
1. Open `chrome://extensions` in your browser.
2. Enable **Developer mode** (toggle in top right).
3. Click **Load unpacked**.
4. Select the `extension/` directory.

### Mozilla Firefox
1. Open `about:debugging#/runtime/this-firefox` in Firefox.
2. Click **Load Temporary Add-on...**.
3. Select `extension/manifest.json`.

---

## Publishing to Chrome and Firefox Stores

### 1. Package the Extension
Create a clean zip archive excluding operating system metadata:

```bash
cd extension
zip -r ../milkweed.zip manifest.json icons/ src/
```

Verify that `milkweed.zip` contains `manifest.json` at the root of the archive (not nested inside a subfolder).

---

### 2. Publishing to the Chrome Web Store

1. **Create Developer Account**:
   - Go to the [Chrome Developer Dashboard](https://chrome.google.com/webstore/devconsole).
   - Sign in and pay the one-time $5 developer registration fee.

2. **Upload Package**:
   - Click **"Add new item"** and upload `milkweed.zip`.

3. **Store Listing Details**:
   - Copy the title, summary, and long description from [`webstore.md`](../webstore.md).
   - Set **Category** to `Productivity` or `Shopping`.
   - Upload at least one screenshot (1280x800 or 640x400) showing the popup and match preview table.
   - The 128x128 store icon is automatically sourced from `icons/icon-128.png`.

4. **Privacy & Permissions Justifications**:
   - Under the **Privacy tab**, declare that the extension does not sell user data and processes data locally.
   - Provide the plain-English justifications for `storage`, `cookies`, and host permissions documented in [`webstore.md`](../webstore.md).
   - Link the Privacy Policy to [`extension/PRIVACY.md`](PRIVACY.md) (or your hosted privacy URL).

5. **Submit**:
   - Click **"Submit for review"**. Standard review takes 24–72 hours.

---

### 3. Publishing to Firefox Add-ons (AMO)

1. **Create Developer Account**:
   - Go to the [Mozilla Add-on Developer Hub](https://addons.mozilla.org/developers/).
   - Sign in with your Firefox Account (free, no registration fee).

2. **Submit a New Add-on**:
   - Click **"Submit a New Add-on"**.
   - Choose **"On this site"** (public listing on addons.mozilla.org) or **"On your own"** (self-distributed signed XPI).
   - Upload `milkweed.zip`.

3. **Manifest Validation**:
   - AMO automatically parses `manifest.json` and recognizes `browser_specific_settings.gecko.id` (`milkweed@cwmoriarty.com`) and `strict_min_version: 109.0`.

4. **Source Code Disclosure**:
   - AMO will ask: *"Does your add-on contain source code that someone minified, concatenated, or generated with a build tool?"*
   - Select **"No"**. We wrote the extension in plain, readable vanilla JavaScript without Webpack, Vite, or minification. This skips manual source review delays.

5. **Listing Details & Submit**:
   - Add the description and summary from [`webstore.md`](../webstore.md).
   - Click **"Submit Version"**. Automated security scanning will complete and the extension will typically be approved within a few hours to 24 hours.

---

## Architecture

- `manifest.json`: Unified Manifest V3 compatible with Chrome and Firefox (`gecko.id` configured).
- `src/engine/`: Pure domain models, category mapper, and subset-sum split shipment matcher.
- `src/clients/`: Authenticated session clients for Amazon and Monarch GraphQL.
- `src/popup/`: Accessible popup interface with sticky headers, live status, and one-click reconciliation.
- `src/background/`: Service worker for lifecycle management.
