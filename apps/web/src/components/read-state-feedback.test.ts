import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PasskeysPanel } from "./PasskeysPanel.js";
import { UpdateCenter } from "./UpdateCenter.js";
import { MediaLibraryStack } from "./MediaLibraryStack.js";
import { ApiRequestError } from "../lib/api.js";
import { HomePage } from "../pages/HomePage.js";
import { DownloadsPage } from "../pages/DownloadsPage.js";
import { ActivityPage } from "../pages/ActivityPage.js";
import { AdminAccessPanel } from "./AccountSecurity.js";
import { useSession } from "../auth.js";
import { ReleaseFilePicker } from "./ReleaseFileDrop.js";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => createElement("span", null, children),
  useRouterState: () => ({ pathname: "/movies", searchStr: "" }),
  useRouter: () => ({}),
}));

let client: QueryClient;
beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: Infinity, gcTime: Infinity } } });
  client.setQueryData(["session"], { user: { id: "actor", role: "admin" }, features: { adult: true } });
  vi.stubGlobal("window", { PublicKeyCredential: {}, location: { pathname: "/security", search: "" } });
});
afterEach(() => { client.clear(); vi.unstubAllGlobals(); });
function render(node: ReactNode): string {
  return renderToStaticMarkup(createElement(QueryClientProvider, { client }, node));
}
async function fail(queryKey: readonly unknown[], status = 500) {
  await client.fetchQuery({ queryKey, staleTime: 0, queryFn: () => Promise.reject(new ApiRequestError({ code: status === 403 ? "FORBIDDEN" : status === 401 ? "UNAUTHENTICATED" : "INTERNAL", message: "synthetic outage", correlationId: "fixture" }, status)) }).catch(() => undefined);
}
const passkeys = () => createElement(PasskeysPanel, { mfaEnabled: true, stepUpRequired: false });

it("offers the release-file input to administrators and blocks it in Observe", () => {
  client.setQueryData(["operations-observe"], { observe: false });
  const html = render(createElement(ReleaseFilePicker));
  expect(html).toContain('type="file"');
  expect(html).toContain('accept=".torrent,.nzb"');
  expect(html).toContain("Choose release file");
  client.setQueryData(["operations-observe"], { observe: true });
  expect(render(createElement(ReleaseFilePicker))).toMatch(/aria-disabled="true"| disabled=""/);
  client.setQueryData(["session"], { user: { id: "actor", role: "user" } });
  expect(render(createElement(ReleaseFilePicker))).toBe("");
});

it("keeps the Update Center visible with retry when its initial read fails", async () => {
  await fail(["system", "updates"]);
  const html = render(createElement(UpdateCenter));
  expect(html).toContain("Updates");
  expect(html).toContain("synthetic outage");
  expect(html).toContain("Retry");
});

it("distinguishes pending, empty and failed passkey reads", async () => {
  expect(render(passkeys())).toContain("Loading");
  client.setQueryData(["auth", "passkeys"], { passkeys: [] });
  expect(render(passkeys())).toContain("No passkeys registered");
  await fail(["auth", "passkeys"]);
  const html = render(passkeys());
  expect(html).toContain("Retry");
  expect(html).not.toContain("No passkeys registered");
});

it("retains cached passkeys but prevents removal after their read fails", async () => {
  client.setQueryData(["auth", "passkeys"], { passkeys: [{ id: "one", name: "My laptop", deviceType: "singleDevice", backedUp: false, createdAt: "2026-11-16T10:00:00Z", lastUsedAt: null }] });
  await fail(["auth", "passkeys"]);
  const html = render(passkeys());
  expect(html).toContain("My laptop");
  expect(html).toMatch(/<button[^>]* disabled=""[^>]*>Remove<\/button>/);
  expect(html).toContain("Retry");
});

it("does not report server readiness as ready after its read fails", async () => {
  await fail(["auth", "passkeys", "readiness"]);
  const html = render(passkeys());
  expect(html).toContain("Unknown");
  expect(html).not.toMatch(/>ready<\/span>/);
});

function Library() {
  const query = useQuery({ queryKey: ["feedback-library"], queryFn: async () => ({ titles: ["Cached movie"] }) });
  return createElement(MediaLibraryStack<{ titles: string[] }>, { title: "Library", storageKey: "feedback-library", query, emptyText: "Empty library", isEmpty: (data) => data.titles.length === 0, renderGrid: (data) => createElement("p", null, data.titles.join(", ")) });
}
it("retains loaded library content and adds retry after a polling failure", async () => {
  client.setQueryData(["feedback-library"], { titles: ["Cached movie"] });
  await fail(["feedback-library"]);
  const html = render(createElement(Library));
  expect(html).toContain("Cached movie");
  expect(html).toContain("Retry");
  expect(html).not.toContain("Empty library");
});

it.each([401, 403, 404])("hides cached library content when access/validity is refused (%s)", async (status) => {
  client.setQueryData(["feedback-library"], { titles: ["Private cached movie"] });
  await fail(["feedback-library"], status);
  const html = render(createElement(Library));
  expect(html).not.toContain("Private cached movie");
  expect(html).toContain("Retry");
});

it.each([401, 403])("hides cached passkey details after an explicit refusal (%s)", async (status) => {
  client.setQueryData(["auth", "passkeys"], { passkeys: [{ id: "private", name: "Private laptop", deviceType: "singleDevice", backedUp: false, createdAt: "2026-11-16T10:00:00Z", lastUsedAt: null }] });
  await fail(["auth", "passkeys"], status);
  const html = render(passkeys());
  expect(html).not.toContain("Private laptop");
  expect(html).not.toMatch(/>Remove<\/button>/);
  expect(html).toContain("Retry");
});

it.each([401, 403])("hides recent Home movie titles after refusal (%s)", async (status) => {
  const key = ["home", "recent-movies", "actor", true];
  client.setQueryData(key, { movies: [{ id: "private", title: "Private Home movie", year: 2026, posterUrl: null }] });
  await fail(key, status);
  expect(render(createElement(HomePage))).not.toContain("Private Home movie");
});

it.each([401, 403])("hides active/history Downloads titles after refusal (%s)", async (status) => {
  for (const key of [["downloads", "active", null, "actor", true], ["downloads", "history", "", null, "actor", true]]) {
    client.setQueryData(key, { downloads: [{ id: "private", title: "Private download", status: "downloading" }], total: 1, page: { hasMore: false, cursor: null } });
    await fail(key, status);
  }
  expect(render(createElement(DownloadsPage))).not.toContain("Private download");
  expect(client.getQueryCache().findAll({ queryKey: ["downloads", "active"] })).toHaveLength(1);
  expect(client.getQueryCache().findAll({ queryKey: ["downloads", "history"] })).toHaveLength(1);
});

it("keeps the actual Home movie snapshot visible after HTTP 500", async () => {
  const key = ["home", "recent-movies", "actor", true];
  client.setQueryData(key, { movies: [{ id: "cached", title: "Cached Home movie", year: 2026, posterUrl: null, addedAt: "2026-11-16T10:00:00Z" }] });
  await fail(key, 500);
  const html = render(createElement(HomePage));
  expect(html).toContain("Cached Home movie");
  expect(html).toContain("Retry");
});

it.each([401, 403])("hides Activity rows after refusal (%s)", async (status) => {
  // Use the page's exact empty-filter query rather than a parallel test key.
  const query = new URLSearchParams();
  query.set("limit", "50");
  query.set("order", "desc");
  const key = ["activity", "active", query.toString()];
  client.setQueryData(key, { items: [{ id: "private", entityTitle: "Private activity title" }], page: { hasMore: false, cursor: null } });
  await fail(key, status);
  const html = render(createElement(ActivityPage));
  expect(client.getQueryCache().findAll({ queryKey: ["activity", "active"] })).toHaveLength(1);
  expect(html).not.toContain("Private activity title");
  expect(html).toContain("Retry");
});

function SessionRole() {
  const session = useSession();
  return createElement("p", null, session.data?.user.role ?? "unknown role");
}
it("does not expose an earlier admin role while session revalidation has failed", async () => {
  await fail(["session"], 403);
  expect(render(createElement(SessionRole))).toContain("unknown role");
  client.setQueryData(["admin", "users"], { users: [{ id: "private", username: "Private admin user" }], withoutMfa: 0 });
  expect(render(createElement(AdminAccessPanel))).not.toContain("Private admin user");
});
