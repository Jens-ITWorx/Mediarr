import { createElement, type ComponentType, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SecurityPage } from "./SecurityPage.js";
import { SsoPage } from "./SsoPage.js";

vi.mock("@tanstack/react-router", async () => {
  const { createElement: element } = await import("react");
  return { Link: ({ children, to }: { children?: ReactNode; to?: string }) => element("a", { href: to }, children) };
});

let client: QueryClient;
beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: Infinity, gcTime: Infinity } } });
  client.setQueryData(["session"], { user: { id: "actor", username: "operator", role: "user" } });
  vi.stubGlobal("window", { location: { pathname: "/security", search: "" } });
});
afterEach(() => { client.clear(); vi.unstubAllGlobals(); });

function render(page: ComponentType): string {
  return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(page)));
}
async function fail(queryKey: string[]) {
  await client.fetchQuery({ queryKey, staleTime: 0, queryFn: () => Promise.reject(new Error("synthetic offline")) }).catch(() => undefined);
}

it("does not claim MFA is off or offer enrollment when its status read failed", async () => {
  await fail(["auth", "mfa"]);
  const html = render(SecurityPage);
  expect(html).toContain("Unknown");
  expect(html).toContain("This could not be loaded.");
  expect(html).toContain("Retry");
  expect(html).not.toContain("Enable two-factor authentication");
});

it("does not revive cached disabled MFA as actionable after a failed refresh", async () => {
  client.setQueryData(["auth", "mfa"], { enrolled: false, confirmed: false, recoveryCodesRemaining: 0 });
  await fail(["auth", "mfa"]);
  expect(render(SecurityPage)).not.toContain("Enable two-factor authentication");
  client.setQueryData(["auth", "mfa"], { enrolled: false, confirmed: false, recoveryCodesRemaining: 0 });
  expect(render(SecurityPage)).toContain("Enable two-factor authentication");
});

it("does not report an OIDC read failure as an unconfigured deployment", async () => {
  await fail(["auth", "oidc-status"]);
  const html = render(SsoPage);
  expect(html).toContain("This could not be loaded.");
  expect(html).toContain("Retry");
  expect(html).not.toContain("OIDC is not configured");
});

it("replaces endless issuer loading with unknown and Retry after link read failure", async () => {
  client.setQueryData(["auth", "oidc-status"], { enabled: true, providerName: "Example", externalMfaMappingConfigured: true });
  await fail(["auth", "oidc-link"]);
  const html = render(SsoPage);
  expect(html).toContain("Unknown");
  expect(html).toContain("Retry");
  expect(html).not.toContain("Loading");
});

it("blocks re-verification from stale link state and restores it after a successful read", async () => {
  client.setQueryData(["auth", "oidc-status"], { enabled: true, providerName: "Example", externalMfaMappingConfigured: true });
  client.setQueryData(["auth", "oidc-link"], { linked: true, issuer: "https://example.invalid", providerName: "Example" });
  await fail(["auth", "oidc-link"]);
  expect(render(SsoPage)).toMatch(/<button[^>]*disabled=""[^>]*>Re-verify with SSO<\/button>/);
  client.setQueryData(["auth", "oidc-link"], { linked: true, issuer: "https://example.invalid", providerName: "Example" });
  expect(render(SsoPage)).toMatch(/<button(?![^>]* disabled="")[^>]*>Re-verify with SSO<\/button>/);
});
