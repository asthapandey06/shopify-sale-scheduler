import type { AdminApiContext } from "@shopify/shopify-app-react-router/server";
import { createQuery } from "./shopify-gateway.server.ts";

/**
 * The "no codes on sale items" Function only runs through an automatic discount. This makes sure the store has one,
 * and that it is active. It gives no discount itself. Needs the write_discounts scope.
 */
export const CODE_BLOCK_TITLE = "SaleAhead: no codes on sale items";
const FUNCTION_HANDLE = "saleahead-no-codes";

type UserErrors = { userErrors: { message: string }[] };

function check(payload: UserErrors | null | undefined): void {
  const message = payload ? payload.userErrors[0]?.message : "Shopify did not confirm the change";
  if (message) throw new Error(`Couldn't set up code blocking: ${message}`);
}

export async function ensureCodeBlockDiscount(
  admin: Pick<AdminApiContext, "graphql">,
  shop: string,
  options: { sleep?: (ms: number) => Promise<void>; now?: Date } = {},
): Promise<void> {
  const query = createQuery(admin, shop, options.sleep);
  const found = await query<{
    discountNodes: { nodes: { id: string; discount: { title?: string; status?: string } }[] };
  }>(
    `#graphql
    query SaleAheadCodeBlock($query: String!) {
      discountNodes(first: 10, query: $query) {
        nodes { id discount { ... on DiscountAutomaticApp { title status } } }
      }
    }`,
    { query: `title:'${CODE_BLOCK_TITLE}'` },
  );
  const existing = found.discountNodes.nodes.find((n) => n.discount.title === CODE_BLOCK_TITLE);
  if (existing?.discount.status === "ACTIVE") return;

  if (existing) {
    const data = await query<{ discountAutomaticActivate: UserErrors | null }>(
      `#graphql
      mutation SaleAheadActivateCodeBlock($id: ID!) {
        discountAutomaticActivate(id: $id) { userErrors { message } }
      }`,
      { id: existing.id.replace("/DiscountNode/", "/DiscountAutomaticNode/") },
    );
    check(data.discountAutomaticActivate);
    return;
  }

  const data = await query<{ discountAutomaticAppCreate: UserErrors | null }>(
    `#graphql
    mutation SaleAheadCreateCodeBlock($discount: DiscountAutomaticAppInput!) {
      discountAutomaticAppCreate(automaticAppDiscount: $discount) { userErrors { message } }
    }`,
    {
      discount: {
        title: CODE_BLOCK_TITLE,
        functionHandle: FUNCTION_HANDLE,
        discountClasses: ["PRODUCT"],
        startsAt: (options.now ?? new Date()).toISOString(),
        combinesWith: { orderDiscounts: true, productDiscounts: true, shippingDiscounts: true },
      },
    },
  );
  check(data.discountAutomaticAppCreate);
}
