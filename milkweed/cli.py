"""
CLI Entry Point for Amazon-to-Monarch Reconciliation Engine.
============================================================
Runs the reconciliation pipeline with rich terminal output comparing bank
charges vs Amazon orders with full auditability.
"""

from __future__ import annotations

import argparse
import datetime
import getpass
import os
import sys
from pathlib import Path
from typing import Dict, List, Optional

from tabulate import tabulate

from milkweed.models import MatchResult
from milkweed.monarch_client import MonarchClient
from milkweed.amazon_client import AmazonClient, DEFAULT_COOKIE_PATH
from milkweed.state_store import ReconciliationStateStore
from milkweed.engine import ReconciliationEngine


def render_comparison_table(matches: List[MatchResult], category_id_to_name: Optional[dict] = None) -> str:
    """Format matched transactions and orders into a structured comparison table."""
    headers = [
        "Bank Date", "Bank Amt", "Account", "Order ID", "Order Date",
        "Order Amt", "Delta", "Match Tier", "Category"
    ]
    rows = []
    cat_lookup = category_id_to_name or {}

    for m in matches:
        order = m.order
        tx_dates = ", ".join(t.date.strftime("%Y-%m-%d") for t in m.transactions)
        tx_amts = ", ".join(f"${t.abs_amount:.2f}" for t in m.transactions)
        accounts = ", ".join(t.account_name or "Card" for t in m.transactions)
        raw_cat = m.updates[0].category_id if m.updates else None
        cat_name = cat_lookup.get(raw_cat, raw_cat) if raw_cat else "Shopping"

        delta_str = f"${m.delta:.2f}" if m.delta > 0 else "$0.00"

        rows.append([
            tx_dates,
            tx_amts,
            accounts,
            order.order_id,
            order.order_date.strftime("%Y-%m-%d"),
            f"${order.effective_charge_amount:.2f}",
            delta_str,
            m.tier.value.replace("TIER_", ""),
            cat_name or "Shopping",
        ])

    return tabulate(rows, headers=headers, tablefmt="fancy_grid")


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Milkweed — Retail-to-Monarch Reconciliation Engine"
    )
    # Auth Arguments
    parser.add_argument("--monarch-token", help="Monarch API token (or MONARCH_TOKEN env var)")
    parser.add_argument("--monarch-email", help="Monarch account email for interactive login")
    parser.add_argument("--amazon-cookies", type=Path, default=DEFAULT_COOKIE_PATH,
                        help=f"Path to Amazon cookies.json (default: {DEFAULT_COOKIE_PATH})")

    # Reconciliation Tuning
    parser.add_argument("--lookback-days", type=int, default=90, help="Rolling lookback window in days (default: 90)")
    parser.add_argument("--window-days", type=int, default=14, help="Card settlement clearing window (default: 14)")
    parser.add_argument("--tolerance", type=float, default=0.01, help="Penny rounding / tax tolerance (default: 0.01)")

    # Execution Modes
    parser.add_argument("--dry-run", action="store_true", default=True,
                        help="Dry run: print comparison table without writing to Monarch (default)")
    parser.add_argument("--execute", action="store_true",
                        help="Execute write updates to Monarch Money")

    args = parser.parse_args()
    is_dry_run = not args.execute

    print("\n" + "=" * 80)
    print("Milkweed — Retail-to-Monarch Reconciliation Engine")
    print("=" * 80)
    print(f"Mode: {'🔍 DRY-RUN (Read-Only Preview)' if is_dry_run else '⚡ LIVE EXECUTION (Writing to Monarch)'}")
    print(f"Lookback Window: {args.lookback_days} days | Settlement Lag Window: {args.window_days} days | Tolerance: ${args.tolerance:.2f}")

    # 1. Initialize Monarch Client
    token = args.monarch_token or os.environ.get("MONARCH_TOKEN")
    monarch_client = MonarchClient(token=token)

    if not token and (not is_dry_run or args.monarch_email or sys.stdin.isatty()):
        email = args.monarch_email or input("Monarch Money email: ").strip()
        password = getpass.getpass("Monarch Money password: ").strip()
        print("🔐 Authenticating with Monarch Money...")
        monarch_client.login(email, password)
        print("✓ Logged into Monarch Money.")

    # 2. Initialize Amazon Client
    amazon_client = AmazonClient(cookie_file=args.amazon_cookies)
    if not amazon_client.is_authenticated():
        print(f"⚠️  Notice: Amazon session at {args.amazon_cookies} is unauthenticated or missing.", file=sys.stderr)
        print("   Export active Amazon session cookies to that path or pass --amazon-cookies.", file=sys.stderr)

    # 3. Initialize State Store
    state_store = ReconciliationStateStore()

    # 4. Initialize Engine
    engine = ReconciliationEngine(
        monarch_client=monarch_client,
        amazon_client=amazon_client,
        state_store=state_store,
        lookback_days=args.lookback_days,
        window_days=args.window_days,
        tolerance=args.tolerance,
        dry_run=is_dry_run,
    )

    print("\n🔄 Running multi-tier reconciliation pipeline...")
    matches, unmatched_orders, unmatched_txs = engine.run()

    print(f"\n📊 Reconciliation Results:")
    print(f"   • Matched Orders: {len(matches)}")
    print(f"   • Unmatched Orders: {len(unmatched_orders)}")
    print(f"   • Unmatched Retail Transactions: {len(unmatched_txs)}")

    if matches:
        cat_map: Dict[str, str] = {}
        if monarch_client.token:
            try:
                cat_map = {c["id"]: c["name"] for c in monarch_client.get_categories() if c.get("id") and c.get("name")}
            except Exception:
                pass
        print("\n" + render_comparison_table(matches, category_id_to_name=cat_map))
        if is_dry_run:
            print("\n💡 To commit these updates to Monarch Money, run with --execute.")
        else:
            print(f"\n✓ Successfully synchronized and tagged {len(matches)} transactions in Monarch Money!")
    else:
        print("\nNo new matches found in this run.")


if __name__ == "__main__":
    main()
