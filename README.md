<p align="center">
  <img src="assets/milkweed.png" alt="Milkweed" width="280">
</p>

<p align="center">
  <strong>Turn mystery "Shopping" charges in <a href="https://www.monarchmoney.com/">Monarch Money</a> into itemized receipts and accurate budget categories.</strong>
</p>

<p align="center">
  <img src="assets/milkweed-demo.gif" alt="Milkweed demo: scanning retail receipts and splitting a mixed Amazon charge into Groceries, Electronics, and Fitness in Monarch Money" width="760">
</p>

---

## Why Milkweed Exists

When you buy coffee beans, dish soap, and a phone charger in the same order, your bank statement only shows one vague line—like `AMZN Mktp US -$58.45` or `Target T-1234 -$42.18`—dumped into a generic **Shopping** category. Figuring out what you actually bought weeks later means opening extra tabs, hunting through order histories, and doing math by hand.

**Milkweed fixes that in two clicks.** Just like real monarch butterflies live on milkweed, Milkweed feeds clean receipt details into Monarch Money:

* **Fills in what you actually bought**: Adds item names, quantities, prices, and a clickable link to the original receipt right inside your Monarch transaction notes.
* **Splits mixed orders automatically**: Divides multi-item orders into separate categorized sub-transactions (for example, **Groceries**, **Home Supplies**, and **Electronics**) balanced down to the exact cent.
* **Covers ~90% of everyday shopping**: Works with **Amazon**, **Target** (online + Target Circle in-store), **Shop Pay** (hundreds of online brands like Quince, Vuori, Allbirds, and Brooklinen), **Walmart**, and **Costco Wholesale** (warehouse register slips + online orders).
* **Handles real-world card quirks**: Reconciles multi-box split shipments, delayed credit cards (like Discover and Amex posting 1–2 weeks later), gift-card deductions, separate delivery tips, and returns.
* **Works in your browser**: Supports **Chrome, Firefox, Brave, Edge, Arc, and Safari**.

---

## Is My Financial Data Safe?

Connecting anything to your personal finances requires trust. Milkweed is built around four verifiable safeguards:

1. **100% local on your computer (no middleman servers or AI cloud)**: Milkweed runs entirely inside your browser. Your receipts and transactions travel directly between your browser and your own retail and Monarch accounts—never through an external server, analytics tracker, or third-party AI API.
2. **No passwords or card numbers touched**: Because you are already signed in to Monarch Money and your retail accounts in your browser, Milkweed reuses those active tabs automatically. You never enter passwords, 2FA codes, or credit card numbers.
3. **Plain, readable source code**: The extension is written in standard, unminified JavaScript with zero build obfuscation—anyone can read the exact files running in their browser.
4. **Ask-first permissions & 1-Click Undo**: Extra stores (Target, Shop Pay, Walmart, Costco) are off by default and only request browser access if you turn them on. Every scan shows a preview table before anything changes, and **Undo last sync** reverts notes, categories, and splits in a single click.

See [`privacy.md`](privacy.md) for the full privacy policy.

---

## Get Started in 2 Minutes

### Step 1: Install the Extension

* **Chrome / Brave / Edge / Arc (from zip)**:
  1. Download `milkweed-extension.zip` from [Releases](https://github.com/cwmoriarty/milkweed/releases) and unzip it.
  2. Open `chrome://extensions` in your address bar and flip on **Developer mode** (top-right corner).
  3. Click **Load unpacked** and select the unzipped folder.
* **Mozilla Firefox**:
  1. Download `milkweed-extension.zip` from [Releases](https://github.com/cwmoriarty/milkweed/releases) and unzip it.
  2. Open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on...**, and choose `manifest.json` inside the folder.
* **Apple Safari (macOS)**:
  1. Run `./scripts/build_safari.sh` (requires Xcode) to create the native macOS Safari extension app, then enable **Milkweed** in **Safari → Settings → Extensions**.

### Step 2: Sign In as Usual
Make sure you are signed in to [Monarch Money](https://app.monarchmoney.com/) and [Amazon](https://www.amazon.com/) in normal browser tabs. *(To include Target, Shop Pay, Walmart, or Costco, open **Settings & Retail Sources** inside Milkweed and check the stores you use.)*

### Step 3: Preview & Apply
1. Click the **Milkweed** icon in your browser toolbar.
2. Click **Scan receipts** to see which bank charges matched your recent orders.
3. Click any row to expand the items inside that order, or adjust a category dropdown if you prefer a different budget bucket (Milkweed remembers your choice for next time).
4. Click **Apply matches** to update Monarch. Changed your mind? Click **Undo last sync** at the bottom of the window to put everything right back.

 Testing with friends? Share [`dogfood.md`](dogfood.md) for a step-by-step tester walkthrough.

---

<details>
<summary><strong>Advanced: Command-Line Usage &amp; Running Tests (Optional)</strong></summary>

Milkweed also includes an optional Python CLI engine for local terminal runs and automated testing.

### CLI Setup

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
```

### Dry-Run Preview & Apply

```bash
export MONARCH_TOKEN="your_monarch_token"
./sync_engine.py --dry-run
./sync_engine.py --execute --window-days 14
```

| Flag | Default | Description |
| :--- | :--- | :--- |
| `--dry-run` | `True` | Preview matches in a table without modifying Monarch Money. |
| `--execute` | `False` | Apply matched notes, categories, and splits to Monarch Money. |
| `--lookback-days` | `90` | How far back to search for orders and transactions. |
| `--window-days` | `14` | Bank settlement lag window in days (auto-expands for Discover/Amex). |
| `--tolerance` | `0.01` | Dollar tolerance for 1-cent sales tax or discount rounding. |
| `--monarch-token` | Env var | Monarch API token (or sign in interactively). |
| `--amazon-cookies` | `~/.milkweed/cookies.json` | Path to exported Amazon session cookies JSON file. |

### Run Automated Tests

```bash
python3 scripts/verify_extension.py
node --test tests/connectors/connectors.test.mjs
pytest
```

</details>
