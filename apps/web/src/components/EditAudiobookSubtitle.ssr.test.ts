import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { AudiobookDetailPage } from "../pages/AudiobookDetailPage.js";

const editionId = "16f164f0-8bd4-4b8a-a12f-7bc708d96e51";
const workId = "54ec14ee-008d-4df6-b51c-8ca16d4b55eb";
const actorId = "a1313cd2-703e-4a7f-b48e-95cfb3b6da36";
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to, className }: { children?: ReactNode; to?: string; className?: string }) =>
    createElement("a", { href: to ?? "#", className }, children),
  useParams: () => ({ id: editionId }),
}));

function render(
  options: {
    actor?: unknown;
    role?: string;
    observe?: unknown;
    identity?: string;
    work?: string;
    subtitle?: unknown;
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
      workIdentityId: options.work ?? workId,
      title: "SSR Subtitle Edition",
      author: "SSR Author",
      seriesName: null,
      seriesPosition: null,
      subtitle: Object.hasOwn(options, "subtitle") ? options.subtitle : "Existing subtitle",
      publisher: null,
      narrators: [],
      language: "en",
      abridged: null,
      posterUrl: null,
      totalDurationSeconds: 120,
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

function section(html: string) {
  const match = html.match(/<section[^>]*aria-label="Audiobook subtitle"[\s\S]*?<\/section>/);
  expect(match).not.toBeNull();
  return match![0];
}

describe("Audiobook subtitle detail entry", () => {
  it("renders the actual subtitle editor entry without mounting router/dialog hooks", () => {
    const html = render();
    const region = section(html);
    expect(region).toContain("Subtitle</h2>");
    expect(region).toContain("Existing subtitle");
    expect(region).toContain('aria-label="Edit subtitle"');
    expect(region).not.toMatch(/<button[^>]*\sdisabled(?:=|\s|>)/);
    expect(html).not.toContain('role="dialog"');
    expect(html).toContain("Edit publisher");
  });

  it("shows a genuine absent subtitle without inventing metadata authority", () => {
    expect(section(render({ subtitle: null }))).toContain("Not reported");
  });

  it.each([
    { label: "malformed actor", options: { actor: "admin-id" } },
    { label: "non-admin", options: { role: "viewer" } },
    { label: "Observe enabled", options: { observe: true } },
    { label: "Observe malformed", options: { observe: "false" } },
    { label: "wrong Edition", options: { identity: actorId } },
    { label: "malformed Work", options: { work: "work-id" } },
    { label: "noncanonical subtitle", options: { subtitle: " unreviewed whitespace " } },
  ])("keeps the entry closed for $label", ({ options }) => {
    const region = section(render(options));
    expect(region).toMatch(/<button[^>]*\sdisabled(?:=|\s|>)/);
    expect(region).not.toContain('role="dialog"');
  });
});
