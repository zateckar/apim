/**
 * The one subscribe flow (api-subscription-management, "There is one subscribe flow"). Every control
 * that starts a subscription links here, and the wizard reads these decisions back: what the submit
 * button says, and which environment and product it opens on.
 */

/**
 * Whether the publisher must decide, or the request is granted at once. The control plane makes the
 * same call in `createSubscription` (`own` → `activating`, otherwise `pending`), and a product holds
 * only its owner's APIs, so the resource's publisher is the product's owner. The label is said
 * before the click so that "Request sent" is never the first word the reader hears of the outcome.
 */
export function subscribeOutcome(
  consumerApplicationId: string,
  publisherApplicationId: string,
): { automatic: boolean; submit: "Subscribe" | "Request access" } {
  const automatic = consumerApplicationId === publisherApplicationId;
  return { automatic, submit: automatic ? "Subscribe" : "Request access" };
}

/**
 * The wizard's address for a resource, with the environment and product already chosen where the
 * caller knows them. A caller that does not know one leaves it out, and the wizard falls back to the
 * session's environment and the resource's first product.
 */
export function subscribeHref(
  resourceId: string,
  choice: { environment?: string; product?: string } = {},
): string {
  const params = new URLSearchParams();
  if (choice.environment) params.set("environment", choice.environment);
  if (choice.product) params.set("product", choice.product);
  const query = params.toString();
  return `/catalog/${encodeURIComponent(resourceId)}/subscribe${query ? `?${query}` : ""}`;
}

/**
 * What the address asked for. An environment that the portal does not know is dropped, so a stale
 * or hand-typed link opens on the session's environment rather than on nothing.
 */
export function subscribeAsk(
  search: string,
  chain: readonly string[],
): { environment?: string; product?: string } {
  const params = new URLSearchParams(search);
  const environment = params.get("environment");
  const product = params.get("product");
  return {
    ...(environment && chain.includes(environment) ? { environment } : {}),
    ...(product ? { product } : {}),
  };
}
