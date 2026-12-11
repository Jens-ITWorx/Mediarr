import { t } from "../i18n/messages.js";
import { api } from "./api.js";

export interface IssuedTokenResponse {
  id: string;
  token: string;
  scopes: string[];
  expiresAt: string;
}

/**
 * Consume a one-time response without returning it to the caller.
 *
 * TanStack Query retains a mutation's resolved value in its mutation cache. One-time credentials
 * therefore need to be handed directly to component-owned reveal state while the mutation itself
 * resolves with `void`.
 */
export async function consumeOneTimeResponse<T>(
  request: () => Promise<T>,
  reveal: (value: T) => void
): Promise<void> {
  const value = await request();
  reveal(value);
}

/**
 * Hand a secret-bearing request payload to the network layer without capturing it in a long-lived
 * TanStack mutation closure or mutation variables. The ref is cleared before the request starts, so
 * a completed (or failed) mutation retains only this helper and an empty slot.
 */
export function consumeSensitiveRequest<T, R>(
  slot: { current: T | null },
  request: (value: T) => Promise<R>
): Promise<R> {
  const value = slot.current;
  slot.current = null;
  if (value === null) return Promise.reject(new Error(t("residual.sensitive_request_payload_is_unavailable_c2a70a")));
  try {
    return request(value);
  } catch (error) {
    return Promise.reject(error);
  }
}

/**
 * Deliver a one-time token directly to component-owned state without returning the raw value.
 *
 * TanStack Query stores a mutation's resolved value in its mutation cache. Resolving this helper
 * with `void` keeps the raw credential out of that cache while still allowing the issuing surface
 * to display it until the operator explicitly hides it or leaves the page.
 */
export async function issueTokenOnce(
  input: { name: string; scopes: string[]; expiresInDays?: number },
  reveal: (issued: IssuedTokenResponse) => void
): Promise<void> {
  await consumeOneTimeResponse(
    () =>
      api<IssuedTokenResponse>("/tokens", {
        method: "POST",
        body: JSON.stringify(input),
      }),
    reveal
  );
}
