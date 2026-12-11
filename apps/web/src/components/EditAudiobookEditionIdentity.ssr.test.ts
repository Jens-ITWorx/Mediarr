import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { AudiobookDetailPage } from "../pages/AudiobookDetailPage.js";
const editionId = "16f164f0-8bd4-4b8a-a12f-7bc708d96e51",
  workIdentityId = "54ec14ee-008d-4df6-b51c-8ca16d4b55eb",
  actorId = "a1313cd2-703e-4a7f-b48e-95cfb3b6da36";
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to, className }: { children?: ReactNode; to?: string; className?: string }) =>
    createElement("a", { href: to ?? "#", className }, children),
  useParams: () => ({ id: editionId }),
}));
function render(
  options: {
    role?: string;
    observe?: unknown;
    abridged?: number | null;
    actor?: string;
    identity?: string;
  } = {}
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: Infinity } },
  });
  client.setQueryData(["session"], {
    user: { id: options.actor ?? actorId, role: options.role ?? "admin" },
  });
  client.setQueryData(["operations-observe"], { observe: options.observe ?? false });
  client.setQueryData(["audiobook", editionId], {
    edition: {
      identityId: options.identity ?? editionId,
      workIdentityId,
      title: "Edition",
      author: "Author",
      seriesName: null,
      seriesPosition: null,
      subtitle: null,
      publicationDate: null,
      publisher: null,
      narrators: [" Legacy narrator "],
      language: " legacy language ",
      abridged: Object.hasOwn(options, "abridged") ? options.abridged : null,
      chapters: [],
    },
    monitoring: null,
  });
  client.setQueryData(["audiobook-reps", editionId], { representations: [] });
  client.setQueryData(["integrations"], { integrations: [] });
  client.setQueryData(["audiobook-import-fulfillments", editionId], {
    fulfillments: [],
    reviewOnlyRecords: [],
    truncated: false,
  });
  return renderToStaticMarkup(
    createElement(QueryClientProvider, { client }, createElement(AudiobookDetailPage))
  );
}
const section = (html: string) =>
  html.match(/<section[^>]*aria-label="Audiobook Edition identity"[\s\S]*?<\/section>/)![0];
it("renders the actual detail entry with raw legacy text, unknown state and existing editors", () => {
  const html = render(),
    region = section(html);
  expect(region).toContain("Legacy narrator");
  expect(region).toContain("legacy language");
  expect(region).toContain("Unknown");
  expect(region).not.toMatch(/<button[^>]*\sdisabled(?:=|\s|>)/);
  expect(html).not.toContain('role="dialog"');
  expect(html).toContain("Edit publication date");
  expect(html).toContain("Edit subtitle");
});
it.each([
  { role: "user" },
  { actor: "bad" },
  { observe: true },
  { observe: "false" },
  { identity: actorId },
  { abridged: 2 },
])("keeps unavailable or unauthorized entry closed %j", (options) =>
  expect(section(render(options))).toMatch(/<button[^>]*\sdisabled(?:=|\s|>)/)
);
