export const PRODUCTS_QUERY = `#graphql
  query ProductsForInventoryRisk($first: Int! = 50) {
    products(first: $first) {
      nodes {
        id
        title
        variants(first: 100) {
          nodes {
            id
            title
            sku
            inventoryQuantity
          }
        }
      }
    }
  }
`;

export const PRODUCTS_FOR_SYNC_QUERY = `#graphql
  query ProductsForSync($first: Int! = 50, $variantsFirst: Int! = 50, $after: String) {
    products(first: $first, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id
        title
        updatedAt
        variants(first: $variantsFirst) {
          pageInfo { hasNextPage endCursor }
          nodes {
            id
            title
            sku
            price
            inventoryQuantity
            createdAt
            updatedAt
          }
        }
      }
    }
  }
`;

export const INVENTORY_LEVELS_QUERY = `#graphql
  query InventoryLevels($inventoryItemId: ID!) {
    inventoryItem(id: $inventoryItemId) {
      id
      inventoryLevels(first: 20) {
        nodes {
          id
          available
          location {
            id
            name
          }
        }
      }
    }
  }
`;

export const ORDERS_FOR_SALES_VELOCITY_QUERY = `#graphql
  query OrdersForSalesVelocity(
    $first: Int! = 100
    $after: String
    $query: String!
    $lineItemsFirst: Int! = 100
  ) {
    orders(first: $first, after: $after, query: $query, sortKey: CREATED_AT, reverse: true) {
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        id
        createdAt
        updatedAt
        cancelledAt
        lineItems(first: $lineItemsFirst) {
          pageInfo { hasNextPage endCursor }
          nodes {
            quantity
            currentQuantity
            variant {
              id
            }
            title
            name
          }
        }
      }
    }
  }
`;

export const PRODUCT_VARIANTS_PAGE_QUERY = `#graphql
  query ProductVariantsPage($id: ID!, $after: String!) {
    product(id: $id) {
      variants(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { id title sku price inventoryQuantity createdAt updatedAt }
      }
    }
  }
`;
export const ORDER_LINE_ITEMS_PAGE_QUERY = `#graphql
  query OrderLineItemsPage($id: ID!, $after: String!) {
    order(id: $id) {
      lineItems(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { quantity currentQuantity variant { id } title name }
      }
    }
  }
`;
