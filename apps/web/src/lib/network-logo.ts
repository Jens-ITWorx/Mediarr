/** Logos are server-owned, exact-version same-origin resources, never a provider URL from the browser. */
export function seriesNetworkLogoUrl(value: unknown): string | null {
  return typeof value === "string" &&
    /^\/api\/v1\/artwork\/network\/[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\?v=[a-f0-9]{64}$/i.test(
      value
    )
    ? value
    : null;
}
