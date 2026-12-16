"""
Monarch Money GraphQL Client for Transaction Synchronization.
==============================================================
Provides high-performance methods for:
  - Querying transactions across a rolling lookback window
  - Querying and creating tags (dynamically resolving 'Retail Sync' tag ID)
  - Querying household categories
  - Updating transaction notes, categories, and tags (preserving user tags)
  - Splitting multi-item / multi-category transactions via UpdateTransactionSplits
  - Bulk updating transactions
"""

from __future__ import annotations

import datetime
import json
import logging
from typing import Any, Dict, List, Optional, Tuple

import requests

from milkweed.models import BankTransaction

logger = logging.getLogger(__name__)

MONARCH_GQL_URL = "https://api.monarch.com/graphql"
MONARCH_AUTH_URL = "https://api.monarch.com/auth/login/"


class MonarchClient:
    """Robust GraphQL client for Monarch Money API operations."""

    def __init__(self, token: Optional[str] = None):
        self.token = token
        self.session = requests.Session()
        self._setup_headers()

    def _setup_headers(self) -> None:
        headers = {
            "Accept": "application/json",
            "Client-Platform": "web",
            "User-Agent": "milkweed/2.1",
        }
        if self.token:
            headers["Authorization"] = f"Token {self.token}"
        self.session.headers.update(headers)

    def login(self, email: str, password: str, totp_code: Optional[str] = None) -> str:
        """Authenticate with Monarch Money and save API token."""
        payload = {
            "username": email,
            "password": password,
            "supports_mfa": True,
            "trusted_device": False,
        }
        if totp_code:
            payload["totp"] = totp_code

        resp = self.session.post(MONARCH_AUTH_URL, json=payload, timeout=30)
        if resp.status_code == 403:
            code = input("Enter Monarch Money MFA / 2FA code: ").strip()
            payload["totp"] = code
            resp = self.session.post(MONARCH_AUTH_URL, json=payload, timeout=30)

        if resp.status_code != 200:
            raise RuntimeError(f"Monarch login failed (HTTP {resp.status_code}): {resp.text}")

        data = resp.json()
        token = data.get("token")
        if not token:
            raise RuntimeError(f"Unexpected login response: {data}")

        self.token = token
        self._setup_headers()
        return token

    def execute_gql(self, query: str, variables: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        """Execute a GraphQL operation against Monarch."""
        if not self.token:
            raise RuntimeError("Monarch token is required. Pass token or call login().")

        resp = self.session.post(
            MONARCH_GQL_URL,
            json={"query": query, "variables": variables or {}},
            timeout=30,
        )
        if resp.status_code != 200:
            raise RuntimeError(f"GraphQL request failed (HTTP {resp.status_code}): {resp.text}")

        res = resp.json()
        if "errors" in res and res["errors"]:
            raise RuntimeError(f"GraphQL Errors: {res['errors']}")
        return res.get("data", {})

    def _raise_if_mutation_errors(self, payload: Dict[str, Any], op_name: str) -> None:
        """Raise RuntimeError if a GraphQL mutation payload contains validation errors."""
        errors = payload.get("errors") if isinstance(payload, dict) else None
        if errors:
            raise RuntimeError(f"{op_name} mutation failed: {errors}")

    def get_or_create_retail_sync_tag(self, tag_name: str = "Retail Sync") -> str:
        """Fetch tag ID by name, creating the tag if it doesn't already exist."""
        query = """
        query GetHouseholdTransactionTags($search: String) {
            householdTransactionTags(search: $search) {
                id
                name
                color
            }
        }
        """
        data = self.execute_gql(query, {"search": tag_name})
        tags = data.get("householdTransactionTags", [])
        for t in tags:
            if t["name"].strip().lower() == tag_name.lower():
                return t["id"]

        # Create tag if missing
        create_mutation = """
        mutation CreateTag($input: CreateTransactionTagInput!) {
            createTransactionTag(input: $input) {
                tag {
                    id
                    name
                }
                errors {
                    message
                }
            }
        }
        """
        create_res = self.execute_gql(create_mutation, {"input": {"name": tag_name, "color": "#FF9900"}})
        create_payload = create_res.get("createTransactionTag", {})
        self._raise_if_mutation_errors(create_payload, "createTransactionTag")
        new_tag = create_payload.get("tag")
        if new_tag and "id" in new_tag:
            return new_tag["id"]

        raise RuntimeError(f"Could not resolve or create tag '{tag_name}'")

    def get_categories(self) -> List[Dict[str, str]]:
        """Fetch all household categories."""
        query = """
        query GetCategories {
            categories {
                id
                name
                icon
            }
        }
        """
        data = self.execute_gql(query)
        return data.get("categories", [])

    def get_transactions(
        self,
        start_date: datetime.date,
        end_date: datetime.date,
        search: Optional[str] = "Amazon",
        limit: int = 200,
    ) -> List[BankTransaction]:
        """Fetch transactions from Monarch within date range, optionally filtered by search query."""
        query = """
        query GetTransactions($limit: Int, $offset: Int, $filters: TransactionFilterInput, $orderBy: TransactionOrdering) {
            allTransactions(filters: $filters) {
                totalCount
                results(limit: $limit, offset: $offset, orderBy: $orderBy) {
                    id
                    date
                    amount
                    pending
                    plaidName
                    notes
                    hasSplitTransactions
                    merchant {
                        id
                        name
                    }
                    account {
                        id
                        displayName
                    }
                    category {
                        id
                        name
                    }
                    tags {
                        id
                        name
                    }
                }
            }
        }
        """
        filters: Dict[str, Any] = {
            "startDate": start_date.isoformat(),
            "endDate": end_date.isoformat(),
        }
        if search:
            filters["search"] = search

        variables = {
            "limit": limit,
            "offset": 0,
            "orderBy": "date",
            "filters": filters,
        }

        results: List[BankTransaction] = []
        offset = 0

        while True:
            variables["offset"] = offset
            data = self.execute_gql(query, variables)
            all_txs = data.get("allTransactions", {})
            tx_list = all_txs.get("results", [])
            total_count = all_txs.get("totalCount", 0)

            for t in tx_list:
                merchant_name = t.get("merchant", {}).get("name") if t.get("merchant") else (t.get("plaidName") or "")
                account_name = t.get("account", {}).get("displayName") if t.get("account") else None
                category_id = t.get("category", {}).get("id") if t.get("category") else None
                category_name = t.get("category", {}).get("name") if t.get("category") else None
                tag_ids = [tag["id"] for tag in (t.get("tags") or [])]

                results.append(BankTransaction(
                    id=t["id"],
                    date=datetime.date.fromisoformat(t["date"]),
                    amount=float(t["amount"]),
                    merchant_name=merchant_name,
                    account_name=account_name,
                    account_id=t.get("account", {}).get("id") if t.get("account") else None,
                    category_id=category_id,
                    category_name=category_name,
                    notes=t.get("notes"),
                    tag_ids=tag_ids,
                    is_pending=bool(t.get("pending")),
                    original_description=t.get("plaidName"),
                    has_split_transactions=bool(t.get("hasSplitTransactions")),
                ))

            offset += len(tx_list)
            if offset >= total_count or not tx_list:
                break

        return results

    def update_transaction(
        self,
        transaction_id: str,
        notes: Optional[str] = None,
        category_id: Optional[str] = None,
        tag_ids: Optional[List[str]] = None,
    ) -> Dict[str, Any]:
        """Update transaction fields while preserving existing tags/fields."""
        mutation = """
        mutation UpdateTransaction($input: UpdateTransactionMutationInput!) {
            updateTransaction(input: $input) {
                transaction {
                    id
                    notes
                    category {
                        id
                        name
                    }
                    tags {
                        id
                        name
                    }
                }
                errors {
                    message
                }
            }
        }
        """
        input_data: Dict[str, Any] = {"id": transaction_id}
        if notes is not None:
            input_data["notes"] = notes
        if category_id is not None:
            input_data["category"] = category_id

        # Update core fields
        res = self.execute_gql(mutation, {"input": input_data})
        update_payload = res.get("updateTransaction", {})
        self._raise_if_mutation_errors(update_payload, "updateTransaction")

        # Update tags if provided
        if tag_ids is not None:
            tag_mutation = """
            mutation SetTransactionTags($input: SetTransactionTagsInput!) {
                setTransactionTags(input: $input) {
                    transaction {
                        id
                        tags {
                            id
                            name
                        }
                    }
                    errors {
                        message
                    }
                }
            }
            """
            tag_res = self.execute_gql(tag_mutation, {"input": {"transactionId": transaction_id, "tagIds": tag_ids}})
            self._raise_if_mutation_errors(tag_res.get("setTransactionTags", {}), "setTransactionTags")

        return update_payload.get("transaction", {})

    def split_transaction(
        self,
        transaction_id: str,
        splits: List[Dict[str, Any]],
    ) -> Dict[str, Any]:
        """
        Split a transaction into itemized sub-transactions.
        Each split: {"amount": float, "categoryId": str, "notes": str}
        """
        mutation = """
        mutation UpdateTransactionSplit($input: UpdateTransactionSplitMutationInput!) {
            updateTransactionSplit(input: $input) {
                transaction {
                    id
                    hasSplitTransactions
                    splitTransactions {
                        id
                        amount
                        notes
                        category {
                            id
                            name
                        }
                    }
                }
                errors {
                    message
                }
            }
        }
        """
        res = self.execute_gql(mutation, {"input": {"transactionId": transaction_id, "splitData": splits}})
        split_payload = res.get("updateTransactionSplit", {})
        self._raise_if_mutation_errors(split_payload, "updateTransactionSplit")
        return split_payload.get("transaction", {})
