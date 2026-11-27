# Milkweed: System Overview & Architecture

A concise guide designed for junior software engineers, product managers, and business owners.

---

## 1. Executive Summary: The "Mystery Retail Charge" Problem

### The Business Problem
Anyone who tracks personal or household finances with **Monarch Money** knows the "Mystery Charge" headache:
- You open your bank transactions and see several charges: `$14.99` labeled `AMZN Mktp US`, `$42.18` labeled `Target T-1234`, `$89.40` labeled `SP * QUINCE`, or `$112.50` labeled `Costco Whse`.
- You have no idea what was purchased—whether it was office supplies, household groceries, clothing, or a family gift.
- Reconciling charges manually requires opening multiple tabs, hunting through separate order histories, matching dollar amounts, and manually splitting or typing notes into Monarch. Almost everyone gives up after a few weeks.

### The Solution: 90% Coverage Without Bloat
**Milkweed** is a lightweight, privacy-first browser extension (and companion Python CLI) that automatically matches bank charges to official retail purchase receipts. Rather than attempting to support hundreds of niche boutique sites with fragile scrapers, the extension focuses on the five heavy hitters that capture ~90% of consumer discretionary spend:
1. **Amazon**: General retail, digital subscriptions, and multi-box split shipments.
2. **Target & Target Circle**: Online deliveries, Drive-Up orders, and in-store barcode register receipts.
3. **Shop Pay (Shopify DTC)**: Aggregated receipt data across hundreds of modern DTC brands (Quince, Vuori, Allbirds, Glossier, etc.).
4. **Walmart**: Grocery delivery, store pickup, and Walmart Pay receipts.
5. **Costco Wholesale**: Bulk warehouse register purchases and online orders.

The extension renames transactions in Monarch, itemizes every product in the notes, assigns intelligent budget categories, and splits multi-item charges into distinct categorized sub-transactions with exact penny balancing.

---

## 2. High-Level Architecture (How It Works)

The system works as a secure bridge between retail platforms and Monarch Money, operating **100% inside your browser** without any intermediate servers.

```
┌─────────────────────────────────────────────────────────────┐
│                       Retail Platforms                      │
│   Amazon   •   Target   •   Shop Pay   •   Walmart   •   Costco │
└──────────────────────────────┬──────────────────────────────┘
                               │ (Session Cookies / Ingestion)
                               ▼
                ┌─────────────────────────────┐
                │     Connector Registry      │
                │  • BaseConnector Interface  │
                │  • Optional Permissions     │
                │  • Parallel Receipt Fetch   │
                └──────────────┬──────────────┘
                               │ (NormalizedReceipts)
                               ▼
┌──────────────────────────────┴──────────────────────────────┐
│                    Reconciliation Engine                    │
│   • Dynamic Date Windows (Discover 28d / Amex 21d Lag)      │
│   • 1-Cent Sales Tax / Discount Tolerance                   │
│   • Multi-Package Split-Shipment Subset-Sum Solver          │
│   • Native Monarch Transaction Splitting & Penny Balancing  │
│   • Refund & Inflow Credit Matcher                          │
└──────────────────────────────┬──────────────────────────────┘
                               │
                               ▼
┌──────────────────────────────┴──────────────────────────────┐
│                  Preview & Sync Interface                   │
│   • Line-Item Accordion Drawer                              │
│   • Category Classification Override                        │
│   • Dynamic Retailer Toggles                                │
│   • 1-Click Rollback (Undo Last Sync)                       │
└──────────────────────────────┬──────────────────────────────┘
                               │
                               ▼
                ┌─────────────────────────────┐
                │      Monarch Money API      │
                │  (GraphQL Splits, Notes)    │
                └─────────────────────────────┘
```

### The 4 Core Steps:

1. **Zero-Copy Authentication:**
   - The extension detects your active Monarch session token and retailer cookies directly from the browser. No copying and pasting API tokens, passwords, or 2FA codes.

2. **Modular Retail Connectors:**
   - Each retailer is represented by a standardized connector implementing `BaseConnector`.
   - Connectors output a common `NormalizedReceipt` and `NormalizedItem` format, decoupling store-specific HTML/JSON schemas from the matching engine.
   - Non-Amazon retailers are protected by Manifest V3 `optional_host_permissions`, requested only when the user turns them on in Settings.

3. **The Reconciliation Engine:**
   - The engine compares Monarch bank transactions against normalized receipts.
   - It resolves settlement delays, tax discrepancies, split shipments, and returns without manual intervention.

4. **User-Controlled Preview, Splits & Apply:**
   - The user reviews an interactive preview table showing proposed matches, individual line items, and category predictions.
   - When **Apply** is clicked, the extension submits itemized notes and native GraphQL transaction splits to Monarch.
   - A pre-mutation snapshot is saved to local browser storage, enabling 1-click **Undo** rollback at any time.

---

## 3. Engineering Highlights: Solving Real-World Edge Cases

Real-world financial data is notoriously inconsistent. A simple algorithm that only matches identical dates and identical dollar amounts fails over 40% of the time. Here is how our engine handles real-world quirks:

### A. Credit Card Settlement Lag (Discover & Amex)
* **The Problem:** When you purchase an item on Monday, cards like Discover or American Express often do not post the final transaction to your bank feed until 10–14 days later. Rigid date windows miss these transactions completely.
* **The Solution:** The engine inspects transaction metadata. For Discover cards, it dynamically widens the clearing window up to 28 days; for Amex cards, up to 21 days.

### B. Split Shipments & The "Subset-Sum" Problem
* **The Problem:** You order three items totaling `$100.00`. The retailer fulfills the items from different warehouses on different dates, creating three separate credit card charges: `$45.00`, `$35.00`, and `$20.00`.
* **The Solution:** The engine implements a combinatorial subset-sum solver. It clusters charges within the order's timeframe and identifies combinations that sum to the receipt total.

### C. Penny Differences ($0.01 Divergence)
* **The Problem:** Subscribe & Save discounts or state sales tax rounding often produce a 1-cent variance between bank charges and receipt totals (e.g., `$23.49` vs `$23.50`).
* **The Solution:** The matcher evaluates deltas with an adjustable tolerance window (default: `±$0.01`), ensuring legitimate orders match seamlessly.

### D. Native Multi-Item Transaction Splitting
* **The Problem:** A single `$80.00` target or amazon charge contains a `$25.00` bag of coffee (Groceries) and a `$55.00` electronics cable. Tagging the whole charge as "Shopping" distorts your budget.
* **The Solution:** The engine calls Monarch's `UpdateTransactionSplits` GraphQL mutation, creating two sub-transactions: `$25.00` under **Groceries** and `$55.00` under **Electronics**, with penny-level balancing to ensure sub-transactions equal the parent total down to the cent.

### E. Returns & Refund Matching
* **The Problem:** Returns create positive credit inflows that standard sync tools overlook.
* **The Solution:** The engine matches credit inflows against returned items or refund receipts, tagging them as `Refund Match` and categorizing them appropriately.

---

## 4. Key User Features at a Glance

| Feature | What the User Experiences | Technical Implementation |
|---|---|---|
| **Zero-Copy Setup** | Open the extension and it immediately connects—no passwords or API keys. | Reads active session cookies via `chrome.cookies.getAll`. |
| **90% Retailer Coverage** | Syncs receipts from Amazon, Target, Shop Pay (DTC), Walmart, and Costco. | Modular `BaseConnector` registry with parallel async fetching. |
| **Line-Item Splits** | Multi-item orders get divided into categorized sub-transactions in Monarch. | Calls `UpdateTransactionSplits` with penny-rounding balancing. |
| **Optional Permissions** | Browser only requests access to retailer sites you choose to enable. | Declared under `optional_host_permissions` and requested via `chrome.permissions.request`. |
| **Line-Item Drawer** | Click any order to view individual items, quantities, and prices. | Expandable sub-row in HTML table populated from parsed line items. |
| **Inline Category Override** | Change the category from "Shopping" to "Groceries" with one click before syncing. | Populated dynamically via Monarch's `GetCategories` GraphQL query. |
| **Toolbar Unsynced Badge** | Icon shows a badge counter (e.g., `4`) when untagged charges require attention. | Background `ServiceWorker` with a 60-minute `chrome.alarms` scheduler. |
| **1-Click Undo** | Made a mistake? Click "Undo" to instantly revert notes, tags, and splits. | Stores pre-mutation snapshots in `chrome.storage.local`. |
| **Deep Links** | Click direct links to open the original retail receipt or Monarch transaction. | Links directly to order invoice URLs and Monarch transaction IDs. |
| **Audit CSV Export** | Export a clean spreadsheet of all reconciliations for tax or business accounting. | Client-side Blob creation (`URL.createObjectURL`) for instant CSV download. |

---

## 5. Security & Privacy by Design

* **Zero Cloud Intermediaries:** There is no middleman backend server, analytics database, or remote relay. Data travels strictly between the user's browser, authorized retail domains, and `api.monarchmoney.com`.
* **Zero Credential Storage:** Passwords and payment card numbers are never accessed, stored, or transmitted. The extension relies strictly on active browser session cookies.
* **Open Source & Verifiable:** The entire codebase is concise, typed, and open for review.

---

## 6. Planned Improvements

For business owners and lead engineers tracking future iterations, these are the current roadmap priorities:

1. **Background Scheduled Sync:**
   - An optional background setting where high-confidence Tier 1 matches (exact 1:1 matches) synchronize automatically once per day, leaving ambiguous split shipments for manual review.
2. **Gift Card & Rewards Deduction Parsing:**
   - When a purchase is partially paid with retailer gift cards or loyalty points, bank statements only reflect the remaining card charge. Parsing the "Gift Card Applied" line item will enable matching net payment amounts directly.
3. **Receipt Image / PDF Archiving:**
   - Allowing users to download or attach rendered receipt invoices directly into Monarch's transaction attachment storage.
