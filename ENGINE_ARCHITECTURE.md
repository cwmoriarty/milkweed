# Milkweed — Retail-to-Monarch Reconciliation Engine Architecture

## Overview & Architecture

This engine is a production-grade, multi-tiered financial reconciliation system designed to reliably match Amazon order receipts with Monarch Money bank transactions.

---

## 1. The 5 Empirical Failure Modes & How They Are Solved

```mermaid
flowchart TD
    subgraph Ingestion
        A1[Amazon Orders & Package Splits]
        A2[Amazon Digital & Subscriptions]
        B1[Monarch Bank Transactions]
    end

    subgraph StateMachine[Tier 4: State Machine & Rolling Lookback]
        SM[(SQLite Store: 90-Day Rolling Window)]
    end

    A1 --> SM
    A2 --> SM
    B1 --> SM

    subgraph MatchingPipeline[Multi-Tier Reconciliation Engine]
        T3[Tier 3: Digital Media & Subscriptions Rules]
        T1[Tier 1: Dynamic Lag Window + $0.01 Tolerance]
        T2[Tier 2: Package Subtotals & Subset-Sum Solver]
    end

    SM --> T3
    T3 -->|Unmatched Physical| T1
    T1 -->|Unmatched Multi-Package| T2

    subgraph WritePhase[Monarch Integration & Standards]
        W1[Preserve Existing User Tags + Add 'Retail Sync']
        W2[Receipt Notes Format: Items + URL]
        W3[Refine Generic Shopping Category]
    end

    T3 --> WritePhase
    T1 --> WritePhase
    T2 --> WritePhase
```

### Failure Mode 1: Credit Card Settlement Lag (The "Discover Lag")
* **Problem**: Aggregators (Plaid/Finicity/MX) report charges on the *clearing/settlement* date rather than the authorization date. Credit cards like Discover (`...7416`) and Amex routinely post charges **8 to 14+ days** after order placement. Rigid $\pm 3$-to-$5$-day windows produce a **0% match rate**.
* **Solution**:
  - Implements dynamic asymmetric windows: $[-2, +\text{effective\_window}]$.
  - Uses card-specific heuristics (e.g. Discover auto-expands to $+28$ days; Amex auto-expands to $+21$ days; configurable up to 30 days).

### Failure Mode 2: Penny-Rounding & Tax Divergence ($0.01 Delta)
* **Problem**: Local sales tax rounding, Subscribe & Save fractional-cent tiers, and promotional credits cause a $0.01 discrepancy between invoice amounts and bank settlement amounts (e.g. Bank: `-$23.78` vs Amazon: `$23.79`). Strict equality (`==`) rejects valid matches.
* **Solution**:
  - Configurable delta tolerance threshold (default: `tolerance = 0.01`), matching when:
    $$\left| |T_{\text{amount}}| - O_{\text{total}} \right| \le \text{tolerance}$$

### Failure Mode 3: Multi-Package Split Shipments (The Subset-Sum Problem)
* **Problem**: Amazon ships multi-item orders from separate fulfillment centers and charges the payment card per departing package. An order of **$906.92** frequently appears as 4 distinct bank debits (`-$698.69`, `-$168.94`, `-$28.68`, `-$10.61`). 1:1 engines skip the entire order.
* **Solution**:
  - **Direct Package Subtotal Matching**: Extracts package boundaries (`shipment-item` containers, tracking numbers, package subtotals) from `/gp/your-account/order-details?orderID=...` and matches individual packages directly.
  - **Temporal Cluster Subset-Sum Solver**: For orders where package subtotals are not cleanly reported, an exact branch-and-bound subset-sum solver searches temporal clusters of unmatched charges within the lag window to find:
    $$\left| \sum_{j=1}^m |T_j| - O_{\text{total}} \right| \le \text{tolerance}$$
  - Notes format: Labels each charge `Shipment X of Y for Order #...` with item details.

### Failure Mode 4: Client-Side "Race Condition" & State Poisoning
* **Problem**: When a user syncs an order before the card charge clears, the extension marks the order as "seen" or "processed". When the bank charge clears 10 days later, the order is never re-evaluated, leaving the charge permanently orphaned.
* **Solution**:
  - **Idempotent SQLite State Machine**: An Amazon order is **never** marked completed until matching payment charges are confirmed in Monarch.
  - **Rolling Lookback (60–90 Days)**: Every run queries a rolling window of unmatched bank transactions, retroactively resolving late-clearing charges against pending orders.

### Failure Mode 5: Digital Subscriptions & Media Blind Spots
* **Problem**: Prime Video rentals ($2.99, $3.99), Kindle eBooks ($0.99, $4.99), and monthly channel subscriptions ($7.49) do not appear in physical shipment feeds.
* **Solution**:
  - Queries digital order history (`/gp/your-account/order-history?opt=digital`).
  - Matches digital amounts and auto-assigns relevant categories (`Entertainment`, `Subscriptions`, `Books`).

---

## 2. Monarch Money API Integration & Payload Standards

1. **Tagging (`tag_ids`)**:
   - Dynamically resolves or creates the official `Retail Sync` tag ID.
   - **Preserves all existing user tags** (e.g. `Tax`, `Reimbursable`, `kids`).
2. **Notes (`notes`)**:
   - Formats notes to match Monarch's established receipt format:
     ```text
     <Quantity> x <Item Title> - $<Item Price>
     <Quantity> x <Item Title> - $<Item Price>

     https://www.amazon.com/gp/your-account/order-details?orderID=<ORDER_NUMBER>
     ```
     For split shipments:
     ```text
     Shipment 1 of 4 for Order #113-...
     <Quantity> x <Item Title> - $<Item Price>

     https://www.amazon.com/gp/your-account/order-details?orderID=<ORDER_NUMBER>
     ```
3. **Category Refinement (`category_id`)**:
   - Classifies item titles into refined categories (e.g. `Groceries`, `Electronics`, `Personal Care`, `Books`, `Entertainment`, `Home & Garden`) instead of leaving transactions in generic `Shopping`.

---

## 3. Directory Layout & Module Structure

```
milkweed/
├── extension/                # Cross-browser extension (Chrome & Firefox MV3)
│   ├── manifest.json
│   ├── icons/
│   ├── src/
│   ├── PRIVACY.md
│   └── README.md
├── milkweed/
│   ├── __init__.py           # Package exports
│   ├── models.py             # Typed dataclasses (AmazonOrder, BankTransaction, MatchResult)
│   ├── matcher.py            # Functional multi-tier matching engine
│   ├── category_mapper.py    # Product title & department classifier
│   ├── state_store.py        # SQLite persistent state machine & rolling lookback
│   ├── amazon_client.py      # Session-based scraper (Order details, digital, packages)
│   ├── monarch_client.py     # GraphQL client (queries, updates, splits, tags)
│   ├── engine.py             # Reconciliation orchestrator
│   └── cli.py                # Command-line interface with formatted comparison table
├── tests/
│   ├── test_matcher.py       # Unit tests covering matching rules and split shipments
│   ├── test_state_store.py   # State store idempotence & lookback tests
│   └── test_engine.py        # End-to-end integration tests
├── sync_engine.py            # Executable CLI entry point
├── pyproject.toml            # Python packaging config
├── requirements.txt          # Python dependencies
└── README.md                 # Project documentation
```

---

## 4. Verification & Unit Testing

Run the test suite with `pytest`:
```bash
PYTHONPATH=. pytest tests/
```

**Results**:
```
tests/test_engine.py .                                                   [  9%]
tests/test_matcher.py ........                                           [ 81%]
tests/test_state_store.py ..                                             [100%]
============================== 11 passed in 0.81s ==============================
```
