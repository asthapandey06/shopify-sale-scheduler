/**
 * The variant metafield that marks "discount codes are not allowed on this item". The app writes it
 * (Admin API) and the checkout Function reads it (`extensions/saleahead-no-codes`), so both must use the
 * same namespace and key. `$app` is Shopify's reserved namespace for the app's own metafields.
 * A test fails if the Function's input query and these values disagree.
 */
export const CODE_BLOCK_NAMESPACE = "$app";
export const CODE_BLOCK_KEY = "no_codes";
