/**
 * Monarch Money GraphQL documents used by MonarchClient.
 */

export const ALL_TRANSACTIONS_QUERY = `
  query GetRetailTransactions(
    $offset: Int
    $limit: Int
    $filters: TransactionFilterInput
    $orderBy: TransactionOrdering
  ) {
    allTransactions(filters: $filters) {
      totalCount
      results(offset: $offset, limit: $limit, orderBy: $orderBy) {
        id
        amount
        date
        pending
        isSplitTransaction
        hasSplitTransactions
        notes
        merchant {
          id
          name
        }
        category {
          id
          name
          group {
            type
          }
        }
        account {
          id
          displayName
        }
        tags {
          id
          name
        }
        plaidName
      }
    }
  }
`;

export const UPDATE_TRANSACTION_MUTATION = `
  mutation UpdateTransaction(
    $input: UpdateTransactionMutationInput!
  ) {
    updateTransaction(input: $input) {
      transaction {
        id
        notes
        category {
          id
          name
        }
      }
      errors {
        message
        code
        fieldErrors {
          field
          messages
        }
      }
    }
  }
`;

export const SET_TRANSACTION_TAGS_MUTATION = `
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
        code
        fieldErrors {
          field
          messages
        }
      }
    }
  }
`;

export const CREATE_TAG_MUTATION = `
  mutation CreateTag($input: CreateTransactionTagInput!) {
    createTransactionTag(input: $input) {
      tag {
        id
        name
      }
      errors {
        message
        code
        fieldErrors {
          field
          messages
        }
      }
    }
  }
`;

export const UPDATE_TRANSACTION_SPLIT_MUTATION = `
  mutation UpdateTransactionSplit($input: UpdateTransactionSplitMutationInput!) {
    updateTransactionSplit(input: $input) {
      transaction {
        id
        hasSplitTransactions
        splitTransactions {
          id
          amount
          notes
          merchant {
            id
            name
          }
          category {
            id
            name
          }
        }
      }
      errors {
        message
        code
        fieldErrors {
          field
          messages
        }
      }
    }
  }
`;

export const GET_CATEGORIES_QUERY = `
  query GetCategories {
    categories {
      id
      name
      isDisabled
      isSystemCategory
      group {
        id
        name
        type
      }
    }
  }
`;

export const GET_CATEGORIES_MINIMAL_QUERY = `
  query GetCategories {
    categories {
      id
      name
      group {
        name
      }
    }
  }
`;

export const GET_TAGS_QUERY = `
  query GetHouseholdTransactionTags {
    householdTransactionTags {
      id
      name
      color
    }
  }
`;

export const ALL_TRANSACTIONS_MINIMAL_QUERY = `
  query GetRetailTransactionsMinimal(
    $offset: Int
    $limit: Int
    $filters: TransactionFilterInput
  ) {
    allTransactions(filters: $filters) {
      totalCount
      results(offset: $offset, limit: $limit) {
        id
        amount
        date
        pending
        isSplitTransaction
        notes
        merchant {
          id
          name
        }
        category {
          id
          name
        }
        account {
          id
          displayName
        }
        tags {
          id
          name
        }
        plaidName
      }
    }
  }
`;

export const INTROSPECT_SCHEMA_QUERY = `
  query IntrospectMonarchSchema {
    queryType: __type(name: "Query") {
      fields {
        name
        args {
          name
          type {
            name
            kind
            ofType { name kind }
          }
        }
        type {
          name
          kind
          fields {
            name
            args {
              name
              type { name kind ofType { name kind } }
            }
          }
          ofType {
            name
            kind
            fields {
              name
              args {
                name
                type { name kind ofType { name kind } }
              }
            }
          }
        }
      }
    }
    allTxConn: __type(name: "TransactionConnection") {
      fields {
        name
        args {
          name
          type { name kind ofType { name kind } }
        }
      }
    }
    txType: __type(name: "Transaction") {
      fields {
        name
      }
    }
    filterInput: __type(name: "TransactionFilterInput") {
      inputFields {
        name
        type { name kind ofType { name kind } }
      }
    }
    updateInput: __type(name: "UpdateTransactionMutationInput") {
      inputFields {
        name
        type { name kind ofType { name kind } }
      }
    }
  }
`;

export const OFFICIAL_RETAIL_ORDERS_QUERY = `
  query RetailSync_GetHouseholdPaginatedRetailOrders($first: Int, $after: String) {
    retailOrdersConnection(first: $first, after: $after) {
      edges {
        cursor
        node {
          id
          vendor
          vendorOrderId
          date
          displayStatus
          inStorePurchase
          totalForProducts
          shipping
          deliveryFee
          additionalCharges
          adjustmentsAmount
          totalBeforeTax
          tax
          tip
          giftCardAmount
          grandTotal
          retailLineItems {
            id
            title
            quantity
            price
            total
            shipped
            refunded
            isAssociatedToRetailTransaction
            category {
              id
              name
            }
          }
          retailTransactions {
            id
            date
            total
            transactionType
            transactionUpdateSkipped
            transaction {
              id
              amount
              hasSplitTransactions
            }
          }
        }
      }
      pageInfo {
        hasNextPage
        endCursor
      }
    }
  }
`;
