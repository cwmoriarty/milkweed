# Testing Milkweed — Quick Guide for Friends

Thanks for helping test **Milkweed**!

If you use **Monarch Money**, you've probably noticed that orders from Amazon, Target, Walmart, Costco, or online brands show up as vague **Shopping** charges with zero detail about what you actually bought. Milkweed is a browser add-on that reads your store receipts, fills in the item names, and splits mixed orders into the right budget categories automatically.

Everything runs **100% locally inside your browser**—nothing is sent to any external server, and there is a **1-Click Undo** button if you ever want to reverse a sync immediately.

---

## 1. Install Milkweed (2 Minutes)

### Option A: One-Click Install (Recommended)
* **Chrome / Brave / Edge / Arc**: [Install Milkweed on the Chrome Web Store](https://chromewebstore.google.com/detail/milkweed/kanebohekmaaeoemecikigfiggdlnanm)
* **Safari (macOS)**: [Download `Milkweed-Safari.dmg`](https://github.com/cwmoriarty/milkweed/releases/latest/download/Milkweed-Safari.dmg), drag **Milkweed** to **Applications**, open it once, and turn it on in **Safari → Settings → Extensions**.
* **Firefox**: [Install Milkweed on Firefox Add-ons](https://addons.mozilla.org/en-US/firefox/addon/milkweed/)

### Option B: Install from the `.zip` File
1. Download `milkweed-extension.zip` from the release link shared with you and **unzip** it to a folder (for example, `Downloads/milkweed-extension`).
2. **In Chrome / Brave / Edge / Arc**:
   * Type `chrome://extensions` into your address bar and press Enter.
   * Turn on the **Developer mode** toggle in the top-right corner.
   * Click **Load unpacked** (top-left) and select the unzipped folder.
3. **In Firefox**:
   * Type `about:debugging#/runtime/this-firefox` into your address bar.
   * Click **Load Temporary Add-on...** and select `manifest.json` inside the unzipped folder.
4. *(Tip: Click the puzzle-piece Extensions icon in your browser toolbar and **pin** Milkweed so it stays visible.)*

---

## 2. Sign In to Your Tabs as Usual

Milkweed doesn't ask for passwords—it uses the browser tabs where you're already signed in:
1. Open [app.monarch.com](https://app.monarch.com/) in a tab and make sure you're logged in.
2. Open [amazon.com](https://www.amazon.com/) in a tab and make sure you're logged in.
3. *(Optional)* If you also want to test **Target**, **Shop Pay** (`shop.com` / `shop.app`), **Walmart**, or **Costco** (`costco.com/myaccount`), sign in to whichever of those sites you use.

---

## 3. Run a Safe First Test

1. **Open Milkweed**: Click the Milkweed icon in your toolbar. Both the **Monarch** and **Retailers** dots in the top header should turn green automatically. *(If Monarch stays red, refresh your open `app.monarch.com` tab once and reopen Milkweed.)*
2. **Turn on extra stores (optional)**: Click **Retailers** in the top header and check Target, Shop Pay, Walmart, or Costco. Your browser will ask permission for only the stores you check.
3. **Scan without changing anything**:
   * Set **Lookback** to `30 days` (or `60 days`, up to `5 years`) and click **Scan receipts**. Scans continue in the background even if you close the popup.
   * Nothing in Monarch is modified during a scan—this just builds a preview table.
4. **Inspect a match**:
   * Click any row (or the `›` arrow) to open the item drawer, inspect per-item categories or split preview amounts, and edit the Monarch transaction note if desired.
   * On unmatched bank charges at the bottom, use **Match…** to link a receipt manually or **Ignore** to hide non-receipt charges.
5. **Try syncing 1–2 orders & test Undo**:
   * Uncheck the top-left "Select all" box, then check **just 1 or 2 orders** to start.
   * Click **Apply matches**, then click **View ↗** next to the synced row to see the itemized notes and split categories live in Monarch!
   * Click **Undo last sync** in the bottom-left corner of Milkweed once to verify it cleanly puts your transaction back the way it was—then re-apply as many matches as you'd like.

---

## 4. What Feedback Helps Most

After trying it on your last 30–60 days of purchases, send a quick note with:

1. **Match rate**: Roughly how many of your recent retail charges matched on the first try?
2. **Missed charges**: Were there any charges from an enabled store that *didn't* match? Common culprits to mention if you spot them:
   * Partial payment with a gift card, store credit, or credit card points
   * Target Circle / RedCard 5% discount or Costco gas vs. warehouse receipt
   * Multi-box split shipments or delayed credit card posting (Discover / Amex)
   * Separate delivery driver tips (Walmart+ / Shipt / Whole Foods)
3. **Categories**: Did any common household item land in generic `Shopping` (or the wrong category) when it had an obvious category?
4. **Confusion or friction**: Was any button, label, or step unclear?

*(Privacy reminder: never include screenshots showing full account numbers, tokens, or personal addresses—just the store name and what happened is plenty!)*
