import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { AudiobookDetailPage } from "./AudiobookDetailPage.js";
import type { AudiobookImportRecoveryList } from "../lib/audiobook-import-recovery.js";

const EDITION_ID = "16f164f0-8bd4-4b8a-a12f-7bc708d96e51";
const PLAN_ID = "9e9dbe88-b6d0-4722-8a4e-cc3aa566b07e";

vi.mock("@tanstack/react-router", async () => {
  const { createElement: createReactElement } = await import("react");
  return {
    Link: ({
      children,
      className,
      to,
    }: {
      children?: ReactNode;
      className?: string;
      to?: string;
    }) => createReactElement("a", { href: to ?? "#", className }, children),
    useParams: () => ({ id: EDITION_ID }),
  };
});

function renderDetail({
  observe = false,
  identityId = EDITION_ID,
  detailRefreshing = false,
  monitoring = null,
}: {
  observe?: unknown;
  identityId?: string;
  detailRefreshing?: boolean;
  monitoring?: { edition: boolean; work: boolean; author: boolean; effective: boolean } | null;
} = {}): string {
  const client = createDetailClient({ observe, identityId, monitoring });
  if (detailRefreshing) {
    void client.fetchQuery({
      queryKey: ["audiobook", EDITION_ID],
      queryFn: () => new Promise<never>(() => {}),
      staleTime: 0,
    });
  }

  return renderClient(client);
}

function createDetailClient({
  observe = false,
  identityId = EDITION_ID,
  monitoring = null,
}: {
  observe?: unknown;
  identityId?: string;
  monitoring?: { edition: boolean; work: boolean; author: boolean; effective: boolean } | null;
} = {}): QueryClient {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: Infinity } },
  });
  client.setQueryData(["session"], {
    user: { id: "a1313cd2-703e-4a7f-b48e-95cfb3b6da36", username: "administrator", role: "admin" },
  });
  client.setQueryData(["operations-observe"], { observe });
  client.setQueryData(["audiobook", EDITION_ID], {
    edition: {
      identityId,
      workIdentityId: "54ec14ee-008d-4df6-b51c-8ca16d4b55eb",
      title: "Synthetic Recovery Edition",
      author: "Synthetic Author",
      seriesName: null,
      seriesPosition: null,
      subtitle: null,
      narrators: [],
      language: "en",
      abridged: null,
      posterUrl: null,
      totalDurationSeconds: 120,
      chapters: [],
    },
    monitoring,
  });
  client.setQueryData(["audiobook-reps", EDITION_ID], { representations: [] });
  client.setQueryData(["integrations"], { integrations: [] });
  client.setQueryData<AudiobookImportRecoveryList>(["audiobook-import-fulfillments", EDITION_ID], {
    fulfillments: [
      {
        planId: PLAN_ID,
        status: "pending",
        journalStatus: "completed",
        createdAt: "2026-10-04T10:00:00.000Z",
        completedAt: null,
        representationId: null,
        partCount: 1,
        files: ["Synthetic Recovery Edition.mp3"],
      },
    ],
    reviewOnlyRecords: [],
    truncated: false,
  });
  return client;
}

function renderClient(client: QueryClient): string {
  return renderToStaticMarkup(
    createElement(QueryClientProvider, { client }, createElement(AudiobookDetailPage))
  );
}

describe("Audiobook import fulfillment recovery entry point", () => {
  it("does not adopt the obsolete raw-array cache as recoverable records", () => {
    const client = createDetailClient();
    const current = client.getQueryData<AudiobookImportRecoveryList>([
      "audiobook-import-fulfillments",
      EDITION_ID,
    ])!;
    client.setQueryData(["audiobook-import-fulfillments", EDITION_ID], current.fulfillments);
    const html = renderClient(client);
    expect(html).toContain("No import metadata recovery records.");
    expect(html).not.toContain("Review recovery");
    expect(html).not.toContain("Finish metadata recovery");
  });

  it("keeps recovery closed for a malformed cached administrator identity", () => {
    const client = createDetailClient();
    client.setQueryData(["session"], {
      user: { id: "admin-id", username: "administrator", role: "admin" },
    });
    const html = renderClient(client);
    expect(html).toContain("The account or Edition changed after review.");
    expect(html).not.toContain("Finish metadata recovery");
  });

  it("shows the completed journal as retained files and requires explicit review", () => {
    const html = renderDetail();

    expect(html).toContain("Finish imported metadata");
    expect(html).toContain("files are retained");
    expect(html).toContain("Review recovery");
    expect(html).toContain("Synthetic Recovery Edition.mp3");
    expect(html).not.toContain("Finish metadata recovery");
  });

  it.each([
    {
      observe: true,
      identityId: EDITION_ID,
      message: "Observe mode is active. Import metadata recovery is read-only.",
    },
    {
      observe: "false",
      identityId: EDITION_ID,
      message: "Runtime Observe state could not be verified. Recovery is disabled.",
    },
    {
      observe: false,
      identityId: "c7e4fd85-36cf-42c8-99af-a6da2c9b81b3",
      message: "Audiobook detail is stale or belongs to a different Edition. Recovery is disabled.",
    },
  ])("keeps recovery closed when Observe or detail identity is untrusted", (state) => {
    const html = renderDetail(state);

    expect(html).toContain("Finish imported metadata");
    expect(html).toContain(state.message);
    expect(html).not.toContain("Finish metadata recovery");
  });

  it("disables Edition monitoring when detail identity does not match the route", () => {
    const html = renderDetail({
      identityId: "c7e4fd85-36cf-42c8-99af-a6da2c9b81b3",
      monitoring: { edition: false, work: true, author: true, effective: false },
    });

    expect(html).toContain("Resume edition monitoring");
    const monitoringButton = html.match(/<button[^>]*>(?:<span[^>]*>lock<\/span>)?Resume edition monitoring<\/button>/)?.[0];
    expect(monitoringButton).toBeDefined();
    expect(monitoringButton).toMatch(/\sdisabled=/);
  });

  it("closes recovery while the current Edition detail is refreshing", () => {
    const html = renderDetail({ detailRefreshing: true });

    expect(html).toContain("Audiobook detail is stale or belongs to a different Edition");
    expect(html).not.toContain("Finish metadata recovery");
  });

  it("retains the recovery panel on cached detail after a failed refresh and closes writes", async () => {
    const client = createDetailClient();
    await expect(
      client.fetchQuery({
        queryKey: ["audiobook", EDITION_ID],
        queryFn: async () => {
          throw new Error("synthetic detail refresh failure");
        },
        staleTime: 0,
      })
    ).rejects.toThrow("synthetic detail refresh failure");
    const query = client.getQueryCache().find({ queryKey: ["audiobook", EDITION_ID] });
    expect(query?.state.status).toBe("error");
    expect(query?.state.data).toBeTruthy();

    const html = renderClient(client);

    expect(html).toContain("Finish imported metadata");
    expect(html).toContain("Audiobook detail is stale or belongs to a different Edition");
    expect(html).toContain("synthetic detail refresh failure");
    expect(html).toContain(">Retry</button>");
    // Opening the review reads only; its confirmation re-reads access before any write.
    expect(html).toContain(">Review recovery</button>");
    expect(html).not.toContain("Finish metadata recovery");
  });
});
