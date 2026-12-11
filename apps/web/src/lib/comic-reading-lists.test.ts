import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { ComicReadingLists } from "../components/ComicReadingLists.js";
import {
  comicReadingListChange,
  comicReadingListDetailQueryKey,
  comicReadingListMetadataOptions,
  comicReadingListAcknowledgement,
  comicReadingListLifecycleAcknowledgement,
  comicReadingListCreateAckSchema,
  comicReadingListCreation,
  comicReadingListIssuePageSchema,
  comicReadingListPageSchema,
  parseComicReadingListPage,
  parseComicReadingListIssuePage,
  comicReadingListDraftFromSnapshot,
  comicReadingListHasChanges,
  comicReadingListMemberChanges,
  comicReadingListMemberLabel,
  comicReadingListSourceLabel,
  parseComicReadingListSnapshot,
  requestComicReadingListWrite,
  readComicReadingListState,
  comicReadingListReviewQuerySignature,
  type ComicReadingListSnapshot,
} from "./comic-reading-lists.js";

const snapshot: ComicReadingListSnapshot = {
  id: "list-id",
  name: "Imported order",
  description: null,
  source: "cbl",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  archivedAt: null,
  revision: "a".repeat(64),
  items: [
    {
      position: 0,
      seriesTitle: "  Raw Series  ",
      issueIdentifier: "Annual 01",
      issueIdentityId: null,
      linkedIssue: null,
    },
    {
      position: 1,
      seriesTitle: "Canonical Series",
      issueIdentifier: "2",
      issueIdentityId: "issue-id",
      linkedIssue: {
        state: "valid",
        identityId: "issue-id",
        seriesIdentityId: "series-id",
        seriesTitle: "Canonical Series",
        issueIdentifier: "2",
      },
    },
  ],
};

it("verifies lifecycle acknowledgements without accepting membership or identity changes", () => {
  const archived = {
    ...snapshot,
    archivedAt: "2026-01-02T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    revision: "b".repeat(64),
  };
  expect(comicReadingListLifecycleAcknowledgement(archived, snapshot, true)).toEqual(archived);
  const restored = {
    ...archived,
    archivedAt: null,
    updatedAt: "2026-01-03T00:00:00.000Z",
    revision: "c".repeat(64),
  };
  expect(comicReadingListLifecycleAcknowledgement(restored, archived, false)).toEqual(restored);
  for (const change of [
    { id: "other" },
    { name: "Other" },
    { items: [] },
    { source: "manual" },
    { archivedAt: null },
    { revision: snapshot.revision },
    { updatedAt: snapshot.updatedAt },
  ])
    expect(() =>
      comicReadingListLifecycleAcknowledgement({ ...archived, ...change }, snapshot, true)
    ).toThrow();
  const missing = { ...snapshot } as Record<string, unknown>;
  delete missing.archivedAt;
  expect(() => parseComicReadingListSnapshot(missing)).toThrow();
  expect(() => parseComicReadingListSnapshot({ ...snapshot, archivedAt: "unknown" })).toThrow();
});

describe("Comic reading-list semantic review signature", () => {
  const keys = [["session"], ["operations-observe"], comicReadingListDetailQueryKey(snapshot.id)];
  const initial = [{ user: { id: "actor", role: "admin" } }, { observe: false }, snapshot];
  const signature = (client: QueryClient) =>
    comicReadingListReviewQuerySignature(keys.map((key) => client.getQueryState(key)));
  it.each([0, 1, 2])(
    "preserves unchanged successful review evidence while watched query %s refetches",
    async (index) => {
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
      });
      keys.forEach((key, at) => client.setQueryData(key, initial[at]));
      let resolve!: (value: unknown) => void;
      const response = new Promise<unknown>((done) => {
        resolve = done;
      });
      const observer = new QueryObserver(client, {
        queryKey: keys[index]!,
        queryFn: () => response,
        staleTime: Infinity,
        retry: false,
      });
      const unsubscribe = observer.subscribe(() => {});
      const before = signature(client);
      const polling = observer.refetch();
      try {
        expect(observer.getCurrentResult().isFetching).toBe(true);
        expect(signature(client)).toBe(before);
        resolve(structuredClone(initial[index]));
        await polling;
        expect(observer.getCurrentResult().isFetching).toBe(false);
        expect(signature(client)).toBe(before);
      } finally {
        resolve(initial[index]);
        await polling;
        unsubscribe();
        client.clear();
      }
    }
  );
  it.each([
    ["role", 0, { user: { id: "actor", role: "viewer" } }],
    ["actor", 0, { user: { id: "another-actor", role: "admin" } }],
    ["Observe", 1, { observe: true }],
    ["detail", 2, { ...snapshot, revision: "b".repeat(64) }],
  ] as const)("invalidates review evidence for changed %s data", (_field, index, value) => {
    const client = new QueryClient();
    try {
      keys.forEach((key, at) => client.setQueryData(key, initial[at]));
      const before = signature(client);
      client.setQueryData(keys[index]!, value);
      expect(signature(client)).not.toBe(before);
    } finally {
      client.clear();
    }
  });
  it.each([0, 1, 2])(
    "invalidates review evidence for explicit invalidation of watched query %s",
    async (index) => {
      const client = new QueryClient();
      try {
        keys.forEach((key, at) => client.setQueryData(key, initial[at]));
        const before = signature(client);
        await client.invalidateQueries({
          queryKey: keys[index]!,
          exact: true,
          refetchType: "none",
        });
        expect(signature(client)).not.toBe(before);
      } finally {
        client.clear();
      }
    }
  );
  it.each([0, 1, 2])(
    "invalidates review evidence for a failed refetch of watched query %s",
    async (index) => {
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
      });
      keys.forEach((key, at) => client.setQueryData(key, initial[at]));
      const before = signature(client);
      const observer = new QueryObserver(client, {
        queryKey: keys[index]!,
        queryFn: async () => {
          throw new Error("authority read failed");
        },
        retry: false,
        staleTime: Infinity,
      });
      const unsubscribe = observer.subscribe(() => {});
      try {
        await observer.refetch();
        expect(observer.getCurrentResult().isError).toBe(true);
        expect(signature(client)).not.toBe(before);
      } finally {
        unsubscribe();
        client.clear();
      }
    }
  );
});

describe("Comic reading-list draft helpers", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("refreshes cached metadata when a remounted editor selects its list", async () => {
    const client = new QueryClient();
    client.setQueryData(comicReadingListDetailQueryKey(snapshot.id), snapshot);
    let acknowledge!: (response: Response) => void;
    const fetchState = vi.fn(() => new Promise<Response>((resolve) => (acknowledge = resolve)));
    vi.stubGlobal("fetch", fetchState);
    const observer = new QueryObserver(client, comicReadingListMetadataOptions(null));
    const unsubscribe = observer.subscribe(() => {});
    try {
      observer.setOptions(comicReadingListMetadataOptions(snapshot.id));
      expect(fetchState).toHaveBeenCalledExactlyOnceWith(
        `/api/v1/comics/reading-lists/${snapshot.id}/metadata`,
        { credentials: "same-origin", cache: "no-store" }
      );
      expect(observer.getCurrentResult().isFetching).toBe(true);
      const committed = { ...snapshot, name: "Held Acknowledgement", revision: "b".repeat(64) };
      acknowledge(Response.json(committed));
      await vi.waitFor(() => {
        expect(observer.getCurrentResult().isFetching).toBe(false);
        expect(observer.getCurrentResult().data).toEqual(committed);
      });
    } finally {
      unsubscribe();
      client.clear();
    }
  });
  it("rejects index and picker pagination outside their separate server bounds", () => {
    expect(() =>
      comicReadingListPageSchema.parse({
        lists: [],
        pagination: { limit: 51, offset: 0, hasMore: false },
      })
    ).toThrow();
    expect(() =>
      comicReadingListIssuePageSchema.parse({
        issues: [],
        pagination: { limit: 25, offset: 10001, hasMore: false },
      })
    ).toThrow();
  });
  it("binds each unknown page response to the exact requested range", () => {
    const index = { lists: [], pagination: { limit: 50, offset: 50, hasMore: false } };
    expect(parseComicReadingListPage(index, 50)).toEqual(index);
    expect(() => parseComicReadingListPage(index, 0)).toThrow();
    expect(() =>
      parseComicReadingListPage(
        { ...index, pagination: { limit: 50, offset: 50, hasMore: true } },
        50
      )
    ).toThrow();
    const picker = { issues: [], pagination: { limit: 25, offset: 25, hasMore: false } };
    expect(parseComicReadingListIssuePage(picker, 25)).toEqual(picker);
    expect(() => parseComicReadingListIssuePage(picker, 0)).toThrow();
  });
  it("preserves raw legacy descriptors and exact linked IDs through reorder serialization", () => {
    const draft = comicReadingListDraftFromSnapshot(snapshot);
    const reordered = [draft[1]!, draft[0]!];
    expect(comicReadingListMemberChanges(reordered)).toEqual([
      {
        kind: "existing",
        position: 1,
        seriesTitle: "Canonical Series",
        issueIdentifier: "2",
        issueIdentityId: "issue-id",
      },
      {
        kind: "existing",
        position: 0,
        seriesTitle: "  Raw Series  ",
        issueIdentifier: "Annual 01",
        issueIdentityId: null,
      },
    ]);
    expect(comicReadingListMemberLabel(draft[0]!)).toBe("  Raw Series   #Annual 01");
    expect(comicReadingListMemberLabel(draft[1]!)).toBe("Canonical Series #2");
  });

  it("keeps unresolved additions unresolved and links only through an exact selected identity", () => {
    const members = [
      ...comicReadingListDraftFromSnapshot(snapshot),
      {
        key: "descriptor:1",
        kind: "descriptor" as const,
        seriesTitle: "Future Series",
        issueIdentifier: "Special 3",
      },
      {
        key: "issue:1",
        kind: "issue" as const,
        issueId: "exact-issue-id",
        expectedIssueRevision: "c".repeat(64),
        seriesIdentityId: "current-series-id",
        seriesTitle: "Current Series",
        issueIdentifier: "4",
        title: "Four",
      },
    ];
    expect(comicReadingListMemberChanges(members).slice(-2)).toEqual([
      { kind: "descriptor", seriesTitle: "Future Series", issueIdentifier: "Special 3" },
      { kind: "issue", issueId: "exact-issue-id", expectedIssueRevision: "c".repeat(64) },
    ]);
  });

  it("detects metadata or order changes and retains CBL origin as read-only display data", () => {
    const draft = comicReadingListDraftFromSnapshot(snapshot);
    expect(
      comicReadingListHasChanges(snapshot, { name: snapshot.name, description: "", members: draft })
    ).toBe(false);
    expect(
      comicReadingListChange(snapshot, { name: snapshot.name, description: "", members: draft })
    ).toEqual({});
    expect(
      comicReadingListHasChanges(snapshot, {
        name: snapshot.name,
        description: "Changed",
        members: draft,
      })
    ).toBe(true);
    expect(
      comicReadingListChange(snapshot, {
        name: snapshot.name,
        description: "Changed",
        members: draft,
      })
    ).toEqual({ description: "Changed" });
    expect(
      comicReadingListHasChanges(snapshot, {
        name: snapshot.name,
        description: "",
        members: [...draft].reverse(),
      })
    ).toBe(true);
    expect(comicReadingListSourceLabel(snapshot.source)).toBe("ComicBookLover import");
  });

  it("accepts only the exact reviewed acknowledgement and preserves omitted membership", () => {
    const draft = {
      name: "Reviewed",
      description: "",
      members: comicReadingListDraftFromSnapshot(snapshot),
    };
    const acknowledgement = {
      ...snapshot,
      name: "Reviewed",
      revision: "b".repeat(64),
      updatedAt: "2026-01-02T00:00:00.000Z",
    };
    expect(comicReadingListAcknowledgement(acknowledgement, snapshot, draft)).toEqual(
      acknowledgement
    );
    for (const corruption of [
      { unrelated: true },
      { id: "other-list" },
      { name: "Not reviewed" },
      { source: "manual" },
      { createdAt: "other" },
      { description: "Not reviewed" },
      { revision: snapshot.revision },
      { updatedAt: snapshot.updatedAt },
      { items: [] },
    ])
      expect(() =>
        comicReadingListAcknowledgement({ ...acknowledgement, ...corruption }, snapshot, draft)
      ).toThrow();
    expect(draft).toEqual({
      name: "Reviewed",
      description: "",
      members: comicReadingListDraftFromSnapshot(snapshot),
    });
  });

  it("requires exact canonical members and positions for a reviewed replacement", () => {
    const draft = {
      name: snapshot.name,
      description: "",
      members: [...comicReadingListDraftFromSnapshot(snapshot)].reverse(),
    };
    const acknowledgement = {
      ...snapshot,
      revision: "b".repeat(64),
      updatedAt: "2026-01-02T00:00:00.000Z",
      items: [...snapshot.items].reverse().map((item, position) => ({ ...item, position })),
    };
    expect(comicReadingListAcknowledgement(acknowledgement, snapshot, draft)).toEqual(
      acknowledgement
    );
    expect(() =>
      comicReadingListAcknowledgement(
        { ...acknowledgement, items: snapshot.items },
        snapshot,
        draft
      )
    ).toThrow();
    expect(() =>
      comicReadingListAcknowledgement(
        {
          ...acknowledgement,
          items: acknowledgement.items.map((item) => ({ ...item, position: 0 })),
        },
        snapshot,
        draft
      )
    ).toThrow();
  });

  it("rejects malformed DTOs, unbound picker choices and non-exact create acknowledgements", () => {
    expect(() =>
      parseComicReadingListSnapshot({
        ...snapshot,
        items: [{ ...snapshot.items[0], issueIdentityId: "unbound" }],
      })
    ).toThrow();
    expect(() => parseComicReadingListSnapshot({ ...snapshot, extra: true })).toThrow();
    expect(() => parseComicReadingListSnapshot({ ...snapshot, name: "x".repeat(257) })).toThrow();
    expect(() =>
      comicReadingListIssuePageSchema.parse({
        issues: [
          {
            id: "issue-id",
            seriesIdentityId: "series-id",
            seriesTitle: "Series",
            issueIdentifier: "1",
            title: null,
          },
        ],
        pagination: { limit: 25, offset: 0, hasMore: false },
      })
    ).toThrow();
    expect(
      comicReadingListCreateAckSchema.parse({ id: "00000000-0000-4000-8000-000000000001" })
    ).toEqual({ id: "00000000-0000-4000-8000-000000000001" });
    expect(() =>
      comicReadingListCreateAckSchema.parse({
        id: "00000000-0000-4000-8000-000000000001",
        name: "Echo",
      })
    ).toThrow();
  });

  it("confirms a new list only from the exact manual empty server snapshot", () => {
    const created = { ...snapshot, source: "manual", items: [] };
    const draft = { name: snapshot.name, description: "" };
    expect(comicReadingListCreation(created, snapshot.id, draft)).toEqual(created);
    for (const corruption of [
      { source: "cbl" },
      { id: "another-list" },
      { name: "other" },
      { description: "other" },
      { items: snapshot.items },
    ])
      expect(() =>
        comicReadingListCreation({ ...created, ...corruption }, snapshot.id, draft)
      ).toThrow();
  });

  it.each([200, 202, 409, 500])("never retries or accepts HTTP %s for create", async (status) => {
    const fetcher = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ id: "00000000-0000-4000-8000-000000000001" }), { status })
      );
    vi.stubGlobal("fetch", fetcher);
    await expect(
      requestComicReadingListWrite("/comics/reading-lists", "POST", { name: "Exact draft" })
    ).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("requires HTTP 200 and bypasses cached reads for fresh confirmation", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify(snapshot), { status: 202 }));
    vi.stubGlobal("fetch", fetcher);
    await expect(
      readComicReadingListState("/comics/reading-lists/list-id/metadata")
    ).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(
      "/api/v1/comics/reading-lists/list-id/metadata",
      { credentials: "same-origin", cache: "no-store" }
    );
  });
});

describe("Comic reading-list operator SSR", () => {
  function render(session: unknown, observe: unknown) {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    client.setQueryData(["session"], session);
    client.setQueryData(["operations-observe"], observe);
    client.setQueryData(["comics", "reading-lists", "active"], {
      pages: [{ lists: [], pagination: { limit: 50, offset: 0, hasMore: false } }],
      pageParams: [0],
    });
    const html = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client },
        createElement(ComicReadingLists, { onLibrary: () => undefined })
      )
    );
    client.clear();
    return html;
  }
  it("renders the operator entry and empty index under explicit current admin authority", () => {
    const html = render({ user: { id: "signed-admin", role: "admin" } }, { observe: false });
    expect(html).toContain("No reading lists yet.");
    const create = html.match(/<button[^>]*>(?:(?!<button)[\s\S])*?New list<\/button>/)?.[0];
    expect(create).toBeDefined();
    expect(create).not.toContain(' disabled=""');
    expect(html).not.toContain('role="dialog"');
    expect(html).not.toContain("<main");
  });
  it.each([
    [{ user: { id: "signed-admin", role: "user" } }, { observe: false }],
    [{ user: { id: "signed-admin", role: "admin" } }, { observe: true }],
    [{ user: { id: "signed-admin", role: "admin" } }, { observe: "false" }],
    [{ user: null }, { observe: false }],
  ])("keeps creation closed for an unavailable or denied authority", (session, observe) => {
    const html = render(session, observe);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>[\s\S]*?New list<\/button>/);
    expect(html).not.toContain('role="dialog"');
  });
});
