import { test } from "node:test";
import assert from "node:assert/strict";

import { installUrl, topLevelShop, validShopDomain } from "../app/lib/install-redirect.ts";

const params = (query: string) => new URLSearchParams(query);

test("a top-level request with a valid shop is an install candidate", () => {
  assert.equal(topLevelShop(params("shop=xbbf0y-vp.myshopify.com&hmac=abc&host=x&timestamp=1")), "xbbf0y-vp.myshopify.com");
});

test("embedded loads are never sent to the install screen", () => {
  // Right after the grant Shopify opens the app embedded before any session exists; token exchange handles it.
  assert.equal(topLevelShop(params("shop=a.myshopify.com&embedded=1&host=x")), null);
  assert.equal(topLevelShop(params("shop=a.myshopify.com&id_token=t")), null);
});

test("missing or invalid shops are ignored", () => {
  assert.equal(topLevelShop(params("")), null);
  assert.equal(topLevelShop(params("shop=evil.com")), null);
  assert.equal(topLevelShop(params("shop=a.myshopify.com.evil.com")), null);
  assert.equal(topLevelShop(params("shop=https://a.myshopify.com")), null);
  assert.equal(validShopDomain("-a.myshopify.com"), null);
  assert.equal(validShopDomain(" Shop-1.MyShopify.com "), "shop-1.myshopify.com");
});

test("installUrl points at Shopify's install entry for the store", () => {
  assert.equal(
    installUrl("xbbf0y-vp.myshopify.com", "6f11327982fadfacde57f6b18a004ca8"),
    "https://admin.shopify.com/store/xbbf0y-vp/oauth/install?client_id=6f11327982fadfacde57f6b18a004ca8",
  );
});
