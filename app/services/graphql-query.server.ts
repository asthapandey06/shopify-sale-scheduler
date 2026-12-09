import type { AdminApiContext } from "@shopify/shopify-app-react-router/server";
import { logger } from "../lib/logger.ts";

const MAX_THROTTLE_RETRIES = 6;
const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface GraphqlErrorLike {
  message?: string;
  body?: { errors?: { graphQLErrors?: { extensions?: { code?: string } }[] } };
}

export function isThrottled(error: unknown): boolean {
  const e = error as GraphqlErrorLike | undefined;
  if (e?.body?.errors?.graphQLErrors?.some((g) => g?.extensions?.code === "THROTTLED")) return true;
  return typeof e?.message === "string" && /throttled/i.test(e.message);
}

/** A GraphQL call that returns `data` and backs off when Shopify throttles. */
export function createQuery(admin: Pick<AdminApiContext, "graphql">, shop: string, sleep: (ms: number) => Promise<void> = defaultSleep) {
  return async function query<T>(operation: string, variables: Record<string, unknown> = {}): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        const response = await admin.graphql(operation, { variables, tries: 3 });
        const json = (await response.json()) as unknown as { data?: T };
        if (!json.data) throw new Error("Shopify returned no data");
        return json.data;
      } catch (error) {
        if (isThrottled(error) && attempt < MAX_THROTTLE_RETRIES) {
          const wait = Math.min(10_000, 1000 * 2 ** attempt);
          logger.warn("Shopify API throttled, backing off", { shop, waitMs: wait });
          await sleep(wait);
          continue;
        }
        throw error;
      }
    }
  };
}
