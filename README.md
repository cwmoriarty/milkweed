<p align="center">
  <img src="assets/milkweed.png" alt="Milkweed" width="320">
</p>

<p align="center">
  Syncs retail order receipts (Amazon, Target, Shop Pay / Shopify DTC, Walmart, Costco), line items, and delivery tips to <a href="https://www.monarchmoney.com/">Monarch Money</a> transactions.<br>
  Available as both a <strong>cross-browser extension</strong> (Chrome, Firefox, Edge, Brave, Safari) and a <strong>Python CLI</strong>.
</p>

---

## Features

- **Multi-Retailer Coverage**: Syncs major consumer spend categories across Amazon, Target & Target Circle, Shop Pay / Shopify DTC, Walmart, and Costco Wholesale.
- **Settlement Lag Support**: Matches delayed bank clearing feeds (e.g. Discover or Amex posting 8–14 days after order date).
- **Penny-Rounding Tolerance**: Handles $\pm\$0.01$ discrepancies from localized sales tax and Subscribe & Save discounts.
- **Split Shipments**: Solves multi-package split charges where retailers bill individual shipments separately.
- **Tag & Note Hygiene**: Preserves existing custom tags, adds itemized order notes with URLs, and tags synced transactions (`Retail Sync`, `Direct Match`, `Split Shipment`).
- **Dry-Run Safety**: Preview all proposed matches in a table before committing any changes.

---

## Running the Extension from a Release

No Python environment or repository cloning is required to run the extension.

### 1. Download & Extract
1. Go to [Releases](https://github.com/cwmoriarty/milkweed/releases) and download `milkweed-extension.zip`.
2. Extract the zip file to a folder on your machine.

### 2. Load into Your Browser

#### Chrome / Brave / Edge
1. Navigate to `chrome://extensions`.
2. Enable **Developer mode** using the toggle in the top-right corner.
3. Click **Load unpacked** and select the extracted folder.

#### Mozilla Firefox
1. Navigate to `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on...**.
3. Select the `manifest.json` file inside the extracted folder.

#### Apple Safari (macOS)
1. Run `./scripts/build_safari.sh` (requires Xcode) to generate the native Safari Web Extension wrapper in `build/safari/Milkweed`, then build & enable **Milkweed** in **Safari → Settings → Extensions**.

### 3. Run the Extension
1. Ensure you are signed into your retail accounts and Monarch Money in your browser.
2. Click the **Milkweed** icon in your browser toolbar.
3. (Optional) Open **Settings & Retail Sources** to enable Target, Shop Pay, Walmart, or Costco connectors.
4. Click **Scan receipts** to audit proposed line items, splits, and categories.
5. Click **Apply matches** to sync your transactions.

For publishing the extension to the Chrome Web Store or Firefox Add-ons, see [`webstore.md`](webstore.md).

---

## CLI Usage (Optional Headless Alternative)

### 1. Installation

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
```

### 2. Preview Matches (Dry Run)

```bash
export MONARCH_TOKEN="your_monarch_token"
./sync_engine.py --dry-run
```

### 3. Apply Matches

```bash
./sync_engine.py --execute --window-days 14
```

### CLI Options

| Flag | Default | Description |
| :--- | :--- | :--- |
| `--dry-run` | `True` | Preview matches without modifying Monarch Money. |
| `--execute` | `False` | Apply updates to Monarch Money. |
| `--lookback-days` | `90` | How far back to search for orders and transactions. |
| `--window-days` | `14` | Bank settlement lag window in days (increase for delayed cards). |
| `--tolerance` | `0.01` | Dollar tolerance for penny tax/discount rounding differences. |
| `--monarch-token` | Env var | Monarch API token (or login interactively). |
| `--amazon-cookies`| `~/.milkweed/cookies.json` | Path to Amazon cookies JSON file. |

---

## Tests

```bash
pytest
```
