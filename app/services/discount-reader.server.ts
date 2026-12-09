import type { AdminApiContext } from "@shopify/shopify-app-react-router/server";
import type { DiscountItems, DiscountReader, DiscountValue, StoreDiscount } from "../lib/stacking.ts";
import { createQuery } from "./shopify-gateway.server.ts";

/**
 * Reads "amount off" discounts (code and automatic) for the stacking warning. Needs the read_discounts scope.
 * Item lists are read per discount, which keeps every query under Shopify's 1,000-point limit.
 */

const DISCOUNT_PAGE = 20;
const MAX_PAGES = 5;
const PRODUCT_BATCH = 10;

interface Page {
  pageInfo: { hasNextPage: boolean };
  nodes: { id: string }[];
}

interface RawDiscount {
  __typename: string;
  title?: string;
  startsAt?: string;
  endsAt?: string | null;
  codes?: { nodes: { code: string }[] };
  customerGets?: {
    appliesOnOneTimePurchase: boolean;
    value: { __typename: string; percentage?: number; amount?: { amount: string }; appliesOnEachItem?: boolean };
  };
}

const VALUE_FIELDS = `
  customerGets {
    appliesOnOneTimePurchase
    value {
      __typename
      ... on DiscountPercentage { percentage }
      ... on DiscountAmount { amount { amount } appliesOnEachItem }
    }
  }`;

function toDiscount(id: string, raw: RawDiscount): StoreDiscount | null {
  const gets = raw.customerGets;
  if (!gets?.appliesOnOneTimePurchase || !raw.startsAt) return null;
  let value: DiscountValue;
  if (gets.value.__typename === "DiscountPercentage" && typeof gets.value.percentage === "number") {
    value = { type: "percentage", fraction: gets.value.percentage };
  } else if (gets.value.__typename === "DiscountAmount" && gets.value.amount) {
    value = { type: "amount", amount: gets.value.amount.amount, eachItem: gets.value.appliesOnEachItem === true };
  } else {
    return null;
  }
  const automatic = raw.__typename === "DiscountAutomaticBasic";
  const label = (automatic ? raw.title : (raw.codes?.nodes[0]?.code ?? raw.title)) ?? "Discount";
  return { id, label, automatic, startsAt: raw.startsAt, endsAt: raw.endsAt ?? null, value };
}

export function createDiscountReader(
  admin: Pick<AdminApiContext, "graphql">,
  shop: string,
  options: { sleep?: (ms: number) => Promise<void> } = {},
): DiscountReader {
  const query = createQuery(admin, shop, options.sleep);

  return {
    async listDiscounts() {
      const discounts: StoreDiscount[] = [];
      let after: string | null = null;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const data: {
          discountNodes: {
            pageInfo: { hasNextPage: boolean; endCursor: string | null };
            nodes: { id: string; discount: RawDiscount }[];
          };
        } = await query(
          `#graphql
          query PriceTideDiscounts($after: String) {
            discountNodes(first: ${DISCOUNT_PAGE}, after: $after, reverse: true, query: "status:active,scheduled") {
              pageInfo { hasNextPage endCursor }
              nodes {
                id
                discount {
                  __typename
                  ... on DiscountCodeBasic { title startsAt endsAt codes(first: 1) { nodes { code } } ${VALUE_FIELDS} }
                  ... on DiscountAutomaticBasic { title startsAt endsAt ${VALUE_FIELDS} }
                }
              }
            }
          }`,
          { after },
        );
        for (const node of data.discountNodes.nodes) {
          const discount = toDiscount(node.id, node.discount);
          if (discount) discounts.push(discount);
        }
        if (!data.discountNodes.pageInfo.hasNextPage) return { discounts, partial: false };
        after = data.discountNodes.pageInfo.endCursor;
      }
      return { discounts, partial: true };
    },

    async discountItems(id: string): Promise<DiscountItems> {
      const fields = `
        customerGets {
          items {
            __typename
            ... on DiscountProducts {
              products(first: 250) { pageInfo { hasNextPage } nodes { id } }
              productVariants(first: 250) { pageInfo { hasNextPage } nodes { id } }
            }
            ... on DiscountCollections { collections(first: 100) { pageInfo { hasNextPage } nodes { id } } }
          }
        }`;
      const data = await query<{
        discountNode: {
          discount: { customerGets?: { items: { __typename: string; products?: Page; productVariants?: Page; collections?: Page } } };
        } | null;
      }>(
        `#graphql
        query PriceTideDiscountItems($id: ID!) {
          discountNode(id: $id) {
            discount {
              ... on DiscountCodeBasic { ${fields} }
              ... on DiscountAutomaticBasic { ${fields} }
            }
          }
        }`,
        { id },
      );
      const items = data.discountNode?.discount.customerGets?.items;
      if (items?.__typename === "AllDiscountItems") return { type: "all" };
      if (items?.__typename === "DiscountCollections") {
        return {
          type: "collections",
          collectionIds: (items.collections?.nodes ?? []).map((n) => n.id),
          complete: !items.collections?.pageInfo.hasNextPage,
        };
      }
      // Products, or a discount deleted since it was listed (which then matches nothing).
      return {
        type: "products",
        productIds: (items?.products?.nodes ?? []).map((n) => n.id),
        variantIds: (items?.productVariants?.nodes ?? []).map((n) => n.id),
        complete: !items?.products?.pageInfo.hasNextPage && !items?.productVariants?.pageInfo.hasNextPage,
      };
    },

    async productCollections(productIds: string[]) {
      const result = new Map<string, Set<string>>();
      for (let i = 0; i < productIds.length; i += PRODUCT_BATCH) {
        const data = await query<{ nodes: ({ id?: string; collections?: { nodes: { id: string }[] } } | null)[] }>(
          `#graphql
          query PriceTideProductCollections($ids: [ID!]!) {
            nodes(ids: $ids) {
              ... on Product { id collections(first: 50) { nodes { id } } }
            }
          }`,
          { ids: productIds.slice(i, i + PRODUCT_BATCH) },
        );
        for (const node of data.nodes) {
          if (node?.id) result.set(node.id, new Set((node.collections?.nodes ?? []).map((c) => c.id)));
        }
      }
      return result;
    },
  };
}
