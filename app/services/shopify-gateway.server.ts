import type { AdminApiContext } from "@shopify/shopify-app-react-router/server";
import { logger } from "../lib/logger.ts";
import { createTtlCache } from "../lib/ttl-cache.ts";
import { createQuery, isThrottled } from "./graphql-query.server.ts";
import { ensureCodeBlockDiscount } from "./code-block.server.ts";
import { CODE_BLOCK_KEY, CODE_BLOCK_NAMESPACE } from "../lib/code-block-marker.ts";
import type { AdminGateway, UpdateResult, VariantPrice, VariantUpdate } from "../lib/sale-types.ts";
import type { TargetType } from "../lib/validation.ts";

export { createQuery, isThrottled };

/**
 * Admin GraphQL implementation of the engine's AdminGateway.
 *
 * Query costs are kept well under Shopify's 1,000-point single-query limit and
 * THROTTLED responses are retried with backoff. Network errors and 429/5xx are
 * retried by the client itself (`tries`).
 */

const VARIANT_PAGE = 250;
const PRODUCT_PAGE = 250;
const NODES_PAGE = 100;
/** Shopify's limit for one metafieldsSet call. */
const METAFIELD_PAGE = 25;

export function createShopifyGateway(
  admin: Pick<AdminApiContext, "graphql">,
  shop: string,
  options: { sleep?: (ms: number) => Promise<void> } = {},
): AdminGateway {
  const query = createQuery(admin, shop, options.sleep);

  async function variantsOfProduct(productId: string, out: VariantPrice[], cap: number): Promise<void> {
    let after: string | null = null;
    do {
      const data: {
        product: {
          variants: {
            pageInfo: { hasNextPage: boolean; endCursor: string | null };
            nodes: { id: string; price: string; compareAtPrice: string | null }[];
          };
        } | null;
      } = await query(
        `#graphql
        query PriceTideProductVariants($id: ID!, $after: String) {
          product(id: $id) {
            variants(first: ${VARIANT_PAGE}, after: $after) {
              pageInfo { hasNextPage endCursor }
              nodes { id price compareAtPrice }
            }
          }
        }`,
        { id: productId, after },
      );
      if (!data.product) return; // deleted since it was selected
      for (const v of data.product.variants.nodes) {
        out.push({ id: v.id, productId, price: v.price, compareAtPrice: v.compareAtPrice });
      }
      if (out.length > cap) return;
      after = data.product.variants.pageInfo.hasNextPage ? data.product.variants.pageInfo.endCursor : null;
    } while (after);
  }

  async function productsOfCollection(collectionId: string, out: Set<string>, cap: number): Promise<void> {
    let after: string | null = null;
    do {
      const data: {
        collection: {
          products: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: { id: string; status?: string }[] };
        } | null;
      } = await query(
        `#graphql
        query PriceTideCollectionProducts($id: ID!, $after: String) {
          collection(id: $id) {
            products(first: ${PRODUCT_PAGE}, after: $after) {
              pageInfo { hasNextPage endCursor }
              nodes { id status }
            }
          }
        }`,
        { id: collectionId, after },
      );
      if (!data.collection) return;
      // Drafts and archived products aren't for sale, so a collection sale leaves them alone.
      for (const p of data.collection.products.nodes) {
        if (p.status !== "DRAFT" && p.status !== "ARCHIVED") out.add(p.id);
      }
      if (out.size > cap) return;
      after = data.collection.products.pageInfo.hasNextPage ? data.collection.products.pageInfo.endCursor : null;
    } while (after);
  }

  return {
    async ensureCodeBlockActive() {
      await ensureCodeBlockDiscount(admin, shop, { sleep: options.sleep });
    },

    async getShopCurrency() {
      const data = await query<{ shop: { currencyCode: string } }>(
        `#graphql
        query PriceTideShopCurrency { shop { currencyCode } }`,
      );
      return data.shop.currencyCode;
    },

    async listTargetVariants(targetType: TargetType, ids: string[], cap: number) {
      let productIds: string[] = ids;
      if (targetType === "COLLECTIONS") {
        const set = new Set<string>();
        for (const id of ids) {
          await productsOfCollection(id, set, cap);
          if (set.size > cap) break;
        }
        productIds = [...set];
      }
      const out: VariantPrice[] = [];
      for (const productId of productIds) {
        await variantsOfProduct(productId, out, cap);
        if (out.length > cap) break;
      }
      return out;
    },

    async getVariantPrices(variantIds: string[]) {
      const result = new Map<string, VariantPrice>();
      for (let i = 0; i < variantIds.length; i += NODES_PAGE) {
        const data = await query<{
          nodes: ({ id: string; price: string; compareAtPrice: string | null; product: { id: string } } | null)[];
        }>(
          `#graphql
          query PriceTideVariantPrices($ids: [ID!]!) {
            nodes(ids: $ids) {
              ... on ProductVariant { id price compareAtPrice product { id } }
            }
          }`,
          { ids: variantIds.slice(i, i + NODES_PAGE) },
        );
        for (const node of data.nodes) {
          if (node && node.id && node.price !== undefined) {
            result.set(node.id, {
              id: node.id,
              productId: node.product.id,
              price: node.price,
              compareAtPrice: node.compareAtPrice,
            });
          }
        }
      }
      return result;
    },

    async setCodeBlock(variantIds: string[], blocked: boolean) {
      if (!blocked) {
        // Delete the marker rather than writing false, so no leftover metafield stays on the variants.
        // Deleting one that isn't there is not an error.
        for (let i = 0; i < variantIds.length; i += METAFIELD_PAGE) {
          const data = await query<{ metafieldsDelete: { userErrors: { message: string }[] } | null }>(
            `#graphql
            mutation SaleAheadUnmarkVariants($metafields: [MetafieldIdentifierInput!]!) {
              metafieldsDelete(metafields: $metafields) { userErrors { message } }
            }`,
            {
              metafields: variantIds
                .slice(i, i + METAFIELD_PAGE)
                .map((ownerId) => ({ ownerId, namespace: CODE_BLOCK_NAMESPACE, key: CODE_BLOCK_KEY })),
            },
          );
          const message = data.metafieldsDelete ? data.metafieldsDelete.userErrors[0]?.message : "Shopify did not confirm the change";
          if (message) throw new Error(`Couldn't clear the discount code setting on products: ${message}`);
        }
        return;
      }
      for (let i = 0; i < variantIds.length; i += METAFIELD_PAGE) {
        const data = await query<{ metafieldsSet: { userErrors: { message: string }[] } | null }>(
          `#graphql
          mutation SaleAheadMarkVariants($metafields: [MetafieldsSetInput!]!) {
            metafieldsSet(metafields: $metafields) { userErrors { message } }
          }`,
          {
            // The app's reserved namespace, the same one the checkout Function reads.
            metafields: variantIds.slice(i, i + METAFIELD_PAGE).map((ownerId) => ({
              ownerId,
              namespace: CODE_BLOCK_NAMESPACE,
              key: CODE_BLOCK_KEY,
              type: "boolean",
              value: String(blocked),
            })),
          },
        );
        const message = data.metafieldsSet ? data.metafieldsSet.userErrors[0]?.message : "Shopify did not confirm the change";
        if (message) throw new Error(`Couldn't update the discount code setting on products: ${message}`);
      }
    },

    async updateVariantPrices(productId: string, updates: VariantUpdate[]): Promise<UpdateResult> {
      const data = await query<{
        productVariantsBulkUpdate: {
          productVariants: { id: string }[] | null;
          userErrors: { field: string[] | null; message: string }[];
        } | null;
      }>(
        `#graphql
        mutation PriceTideUpdatePrices($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
          productVariantsBulkUpdate(productId: $productId, variants: $variants, allowPartialUpdates: true) {
            productVariants { id }
            userErrors { field message }
          }
        }`,
        {
          productId,
          variants: updates.map((u) => ({
            id: u.id,
            // `price` is left out when undefined (JSON drops it), so Shopify keeps the current price.
            ...(u.price !== undefined ? { price: u.price } : {}),
            compareAtPrice: u.compareAtPrice,
          })),
        },
      );

      const payload = data.productVariantsBulkUpdate;
      const requested = new Set(updates.map((u) => u.id));
      const updated = (payload?.productVariants ?? []).map((v) => v.id).filter((id) => requested.has(id));
      const updatedSet = new Set(updated);

      // userErrors.field looks like ["variants", "3", "price"]: map the index back to a variant.
      const messages = new Map<string, string>();
      for (const err of payload?.userErrors ?? []) {
        const index = Number(err.field?.[1]);
        const id = Number.isInteger(index) ? updates[index]?.id : undefined;
        if (id) messages.set(id, err.message);
      }
      const fallback = payload?.userErrors?.[0]?.message ?? "Shopify did not confirm the update";
      const failed = updates
        .filter((u) => !updatedSet.has(u.id))
        .map((u) => ({ id: u.id, message: messages.get(u.id) ?? fallback }));

      return { updated, failed };
    },
  };
}

/** The shop's currency for screens that need it before a sale has been snapshotted; null if the lookup fails. */
export async function fetchShopCurrency(admin: Pick<AdminApiContext, "graphql">, shop: string): Promise<string | null> {
  try {
    const response = await admin.graphql(
      `#graphql
      query PriceTideShopCurrencyForDisplay { shop { currencyCode } }`,
    );
    const json = (await response.json()) as unknown as { data?: { shop?: { currencyCode?: string } } };
    return json.data?.shop?.currencyCode ?? null;
  } catch (error) {
    logger.warn("Shop currency lookup failed", { shop, error: error as Error });
    return null;
  }
}

// A shop's currency almost never changes, and the Sales list only uses it to label sales that haven't started.
const displayCurrencies = createTtlCache<string>(15 * 60_000);

/**
 * fetchShopCurrency, remembered per shop for 15 minutes so the Sales list doesn't wait for Shopify on every load.
 * Only for display: actions that write prices or create sales call fetchShopCurrency. Failures aren't cached.
 */
export async function shopCurrencyForDisplay(admin: Pick<AdminApiContext, "graphql">, shop: string): Promise<string | null> {
  try {
    return await displayCurrencies.get(shop, async () => {
      const currency = await fetchShopCurrency(admin, shop);
      if (!currency) throw new Error("Shop currency unavailable");
      return currency;
    });
  } catch {
    return null;
  }
}

/**
 * Display names ("Snowboard - Blue") for variants, so screens don't show raw ids. Variants that are gone or whose
 * lookup fails are simply missing from the result; callers fall back to the id.
 */
export async function fetchVariantNames(
  admin: Pick<AdminApiContext, "graphql">,
  shop: string,
  variantIds: string[],
): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  try {
    for (let i = 0; i < variantIds.length; i += NODES_PAGE) {
      const response = await admin.graphql(
        `#graphql
        query PriceTideVariantNames($ids: [ID!]!) {
          nodes(ids: $ids) {
            ... on ProductVariant { id displayName }
          }
        }`,
        { variables: { ids: variantIds.slice(i, i + NODES_PAGE) } },
      );
      const json = (await response.json()) as unknown as { data?: { nodes?: ({ id?: string; displayName?: string } | null)[] } };
      for (const node of json.data?.nodes ?? []) {
        if (node?.id && node.displayName) names.set(node.id, node.displayName);
      }
    }
  } catch (error) {
    logger.warn("Variant name lookup failed", { shop, error: error as Error });
  }
  return names;
}
