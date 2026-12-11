import type * as AuthModule from "../auth.js";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider, QueryObserver, useQuery } from "@tanstack/react-query";
import type * as ReactQuery from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { ResourcePicker } from "../components/ResourcePicker.js";
import { CommandPalette } from "../components/CommandPalette.js";
import { ExplorerPage } from "../pages/ExplorerPage.js";
import { api } from "./api.js";
import { hasSupportedBookFormat, publicLibraryHits, type LibraryResourceHit } from "./resource-search.js";

vi.mock("@tanstack/react-query", async importOriginal => ({ ...await importOriginal<typeof ReactQuery>(), useQuery: vi.fn() }));
vi.mock("./library-list.js", () => ({ useDebouncedValue: () => "test" }));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn(), useRouter: () => ({ history: { push: vi.fn() } }), useRouterState: ({ select }: { select?: (state: { location: { pathname: string } }) => unknown } = {}) => (select ? select({ location: { pathname: "/" } }) : { location: { pathname: "/" } }) }));
vi.mock("../AppShell.js", () => ({ ALL_NAV: [{ key: "nav.books", to: "/books" }] }));
vi.mock("./api.js", () => ({ api: vi.fn() }));
vi.mock("../auth.js", async importOriginal => ({
  ...await importOriginal<typeof AuthModule>(),
  useSession: () => ({ data: { user: { id: "actor", role: "admin" } }, isSuccess: true }),
}));
vi.mock("./replace-url.js", () => ({ useReplaceUrl: () => vi.fn() }));

const success = (data: unknown) => ({ data, isPending: false, isError: false, refetch: vi.fn() });
function sources(overrides: Record<string, unknown>) {
  vi.mocked(useQuery).mockImplementation((options: unknown) => {
    const { queryKey } = options as { queryKey: string[] };
    return (overrides[queryKey[1]!] ?? success({})) as ReturnType<typeof useQuery>;
  });
}

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

describe("title search partial sources", () => {
  it("keeps Series options selectable while Movies failed and Albums still load", () => {
    sources({
      movies: { ...success(null), isError: true },
      series: success({ series: [{ id: "series-1", title: "Opaque $& Series", episodeFileCount: 0, episodeCount: 1 }] }),
      albums: { ...success(null), isPending: true },
    });
    const html = renderToStaticMarkup(createElement(ResourcePicker, { includeAlbums: true, onPick: vi.fn() }));
    expect(html).toContain("Opaque $&amp; Series");
    expect(html).toContain('role="option"');
    expect(html).toContain('role="status"');
    expect(html).toContain('role="alert"');
    expect(html).toContain('type="button"');
  });

  it("does not call an empty enabled Album search complete while Albums are pending", () => {
    sources({ movies: success({ movies: [] }), series: success({ series: [] }), albums: { ...success(null), isPending: true } });
    const html = renderToStaticMarkup(createElement(ResourcePicker, { includeAlbums: true, onPick: vi.fn() }));
    expect(html).toContain('role="status"');
    expect(html).not.toContain("No matching");
  });

  it("keeps navigation and hides media from a previous debounced query", () => {
    sources({
      resources: success({ items: Array.from({ length: 12 }, (_, id) => ({
        domain: "movie", id: String(id), title: `Movie ${id}`, subtitle: null, year: null, to: `/movie/${id}`, resourceRef: `movie:${id}`,
      })) }),
    });
    const html = renderToStaticMarkup(createElement(CommandPalette, { open: true, onOpenChange: vi.fn() }));
    expect(html).toContain("Books");
    expect(html).toContain('role="combobox"');
    expect(html).toContain("aria-activedescendant=");
    expect(html).not.toContain("Movie 11");
  });

  it("keeps navigation without showing an obsolete query failure", () => {
    sources({ resources: { ...success(null), isError: true } });
    const html = renderToStaticMarkup(createElement(CommandPalette, { open: true, onOpenChange: vi.fn() }));
    expect(html).toContain("Books");
    expect(html).not.toContain('role="alert"');
  });

  it("wires abort signals into every enabled picker source and the bounded palette lookup", async () => {
    sources({});
    renderToStaticMarkup(createElement(ResourcePicker, { includeAlbums: true, includeBooks: true, onPick: vi.fn() }));
    renderToStaticMarkup(createElement(CommandPalette, { open: true, onOpenChange: vi.fn() }));
    const signal = new AbortController().signal;
    // SN043/SN055/SN047: the palette task, path-owner and people lookups are not bounded title searches
    const calls = vi
      .mocked(useQuery)
      .mock.calls.slice(-8)
      .filter(([options]) => !["schedules", "path-owner", "people"].includes(String((options.queryKey as unknown[])[1])));
    expect(calls).toHaveLength(5);
    for (const [options] of calls) {
      await (options.queryFn as (context: { signal: AbortSignal }) => unknown)({ signal });
      expect(vi.mocked(api).mock.lastCall?.[1]).toEqual({ signal });
      expect(vi.mocked(api).mock.lastCall?.[0]).toContain("limit=");
    }
  });

  it("aborts a superseded source request instead of delivering its late result", async () => {
    sources({});
    renderToStaticMarkup(createElement(ResourcePicker, { includeAlbums: true, onPick: vi.fn() }));
    const options = vi.mocked(useQuery).mock.calls.at(-1)![0]; // Book query (disabled); all source functions consume signals.
    const queryFn = options.queryFn as (context: { signal: AbortSignal }) => Promise<unknown>;
    let oldSignal: AbortSignal | undefined;
    let release!: (data: unknown) => void;
    vi.mocked(api).mockImplementationOnce((_url, init) => {
      oldSignal = init?.signal ?? undefined;
      return new Promise(resolve => { release = resolve; });
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    const observer = new QueryObserver(client, { queryKey: ["picker", "books", "old"], queryFn });
    const unsubscribe = observer.subscribe(() => {});
    try {
      const pending = client.getQueryCache().find({ queryKey: ["picker", "books", "old"] })!.promise!.catch(() => undefined);
      observer.setOptions({ queryKey: ["picker", "books", "new"], enabled: false });
      expect(oldSignal?.aborted).toBe(true);
      release({ items: [{ title: "Late stale title" }] });
      await pending;
      expect(observer.getCurrentResult().data).toBeUndefined();
      expect(client.getQueryData(["picker", "books", "old"])).toBeUndefined();
    } finally { unsubscribe(); client.clear(); }
  });

  it("only accepts canonical Book identities for title selection", () => {
    sources({ books: success({ items: [
      { domain: "book", id: "work-1", resourceRef: "book-work:work-1", title: "Opaque Book $&", subtitle: "Author", year: null },
      { domain: "book", id: "external", resourceRef: "book:external", title: "Unverified discovery" },
    ] }) });
    const html = renderToStaticMarkup(createElement(ResourcePicker, { includeBooks: true, onPick: vi.fn() }));
    expect(html).toContain("Opaque Book $&amp;");
    expect(html).not.toContain("Unverified discovery");
  });

  it("requires explicit supported Book formats and keeps video/album deep links unchanged", () => {
    for (const format of ["epub", "pdf", "azw3", "mobi"])
      expect(hasSupportedBookFormat("book-work:known", format)).toBe(true);
    expect(hasSupportedBookFormat("book-edition:known", "")).toBe(false);
    expect(hasSupportedBookFormat("book-work:known", "2160p")).toBe(false);
    expect(hasSupportedBookFormat("movie:known", "2160p")).toBe(true);
    expect(hasSupportedBookFormat("album:known", "")).toBe(true);
  });

  it.each(["", "pdf"])("renders the actual Book format selector for an existing deep link (%s)", format => {
    sources({});
    vi.stubGlobal("window", { location: { search: `?resourceRef=book-work:known&representationTag=${format}`, pathname: "/explorer" } });
    try {
      queryClient.setQueryData(["session"], { user: { id: "actor", role: "admin" } });
      const html = renderToStaticMarkup(createElement(QueryClientProvider, { client: queryClient }, createElement(ExplorerPage)));
      expect(html).toMatch(/<select[^>]*id="explorer-representation"/);
      for (const supported of ["epub", "pdf", "azw3", "mobi"])
        expect(html).toContain(`value="${supported}"`);
      if (format) expect(html).toMatch(/<option value="pdf" selected=""/);
      else expect(html).toMatch(/<button[^>]*type="submit"[^>]*disabled=""/);
    } finally { vi.unstubAllGlobals(); }
  });

  it("rejects private or unsupported palette domains and bounds canonical public results", () => {
    const hit = { domain: "book", id: "known", title: "Book", subtitle: null, year: null, resourceRef: "book-work:known", to: "/books/known" } as const;
    expect(publicLibraryHits([
      { ...hit, domain: "adult" } as unknown as LibraryResourceHit,
      { ...hit, to: "/adult" }, { ...hit, to: "//outside.invalid" }, ...Array.from({ length: 20 }, () => hit),
    ])).toHaveLength(12);
  });
});
