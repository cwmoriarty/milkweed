<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/milkweed-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="assets/milkweed.png">
    <img src="assets/milkweed.png" alt="Milkweed.app" width="320">
  </picture>
</p>

## Milkweed.app

Convert obscure ( `AMZN Mktp US -$58.45` or `Target T-1234 -$42.18` ) Monarch transactions to what you actually purchased.

**Install:** [Chrome / Brave / Edge / Arc (Chrome Web Store)](https://chromewebstore.google.com/detail/milkweed/kanebohekmaaeoemecikigfiggdlnanm) · [Firefox (Firefox Add-ons)](https://addons.mozilla.org/en-US/firefox/addon/milkweed/) · [Safari for macOS (`.dmg`)](https://github.com/cwmoriarty/milkweed/releases/latest/download/Milkweed-Safari.dmg) · [Milkweed.app](https://milkweed.app)


<p align="center">
  <img src="assets/milkweed-demo.gif" alt="Milkweed scanning retail receipts and splitting mixed orders in Monarch Money" width="760">
</p>


## Features

* Adds item names, quantities, prices, and a clickable link to the original receipt right inside your Monarch transaction notes.
* Divides multi-item orders into separate categorized sub-transactions (for example, **Groceries**, **Home Supplies**, and **Electronics**) balanced down to the exact cent.
* Works with **Amazon**, **Target**, **Walmart**, **Costco Wholesale**, and **Shop Pay** (hundreds of online brands like Quince, Vuori, Allbirds, and Brooklinen).
* Handles split shipments, delayed credit cards posting, gift-card deductions, delivery tips, and returns.
* Works on Chrome, Firefox, and Safari.

---

## Privacy

1. Milkweed runs entirely inside your browser. No cloud, analytics trackers, or third-party APIs.
2. Milkweed never reads passwords or card numbers.
3. We wrote the extension in plain, unminified JavaScript. You can read the exact files running in your browser.
4. Ask-first permissions and 1-Click Undo. Every scan shows a preview table before anything changes, and **Undo last sync** reverts any changes.
5. All five retailers can be toggled individually in **Settings** inside Monarch, and optional street map tiles / OpenStreetMap lookup stay off until you turn them on.

---

## Quick Start 
### 1: Install the Extension

* **Chrome / Brave / Edge / Arc**: Install directly from the **[Chrome Web Store](https://chromewebstore.google.com/detail/milkweed/kanebohekmaaeoemecikigfiggdlnanm)**.
* **Apple Safari (macOS)**: Download **[`Milkweed-Safari.dmg`](https://github.com/cwmoriarty/milkweed/releases/latest/download/Milkweed-Safari.dmg)**, drag **Milkweed** to **Applications**, open it once, and enable **Milkweed** in **Safari → Settings → Extensions**.
* **Mozilla Firefox**: Install directly from **[Firefox Add-ons](https://addons.mozilla.org/en-US/firefox/addon/milkweed/)**.

### 2: Sign In to Monarch
Make sure you sign in to [Monarch Money](https://app.monarch.com/) and [Amazon](https://www.amazon.com/) in normal browser tabs. *(Manage Target, Shop Pay, Walmart, or Costco anytime in **Settings** inside Milkweed.)*

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/settings-retail-sources-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="assets/settings-retail-sources.png">
    <img src="assets/settings-retail-sources.png" alt="Retailers panel in Milkweed" width="440">
  </picture>
</p>

### 3: Open Milkweed's Preview and Apply
1. Click the **Milkweed** icon in your browser toolbar to open Milkweed inside Monarch Money.
2. Click **Scan receipts** to see which bank charges matched your recent orders.
3. Click any row to expand the items inside that order. Pick a different category if you want, and Milkweed remembers it next time.
4. Click **Apply matches** to update Monarch. Changed your mind? Click **Undo last sync** to put everything right back.

Testing? Read [`dogfood.md`](dogfood.md) for a step-by-step tester walkthrough.
