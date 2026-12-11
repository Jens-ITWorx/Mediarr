import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { BooksLibraryPage } from "./BooksLibraryPage.js";

vi.mock("@tanstack/react-router", async () => {
  const { createElement: createReactElement } = await import("react");
  return {
    Link: ({
      children,
      className,
    }: {
      children?: ReactNode;
      className?: string;
    }) => createReactElement("a", { href: "#", className }, children),
    useNavigate: () => () => undefined,
    useSearch: () => ({}),
    useRouter: () => ({ history: { push: () => undefined } }),
    useRouterState: ({ select }: { select: (state: unknown) => unknown }) =>
      select({ location: { pathname: "/books", searchStr: "" } }),
  };
});

function clientWithVerifiedAdmin(): QueryClient {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, retryOnMount: false } },
  });
  client.setQueryData(["session"], {
    user: { id: "admin-id", username: "administrator", role: "admin" },
  });
  client.setQueryData(["operations-observe"], { observe: false });
  return client;
}

function renderPage(client: QueryClient): string {
  return renderToStaticMarkup(
    createElement(QueryClientProvider, { client }, createElement(BooksLibraryPage))
  );
}

describe("Books read-model states", () => {
  it("renders unknown metrics and loading states while authoritative reads are pending", () => {
    const html = renderPage(clientWithVerifiedAdmin());

    expect(html).not.toContain("0 wanted formats");
    expect(html).toContain("Loading book library");
    expect(html).toContain("Loading wanted formats");
    expect(html).not.toContain("No books yet");
  });

  it("renders zero and true empty states only after successful empty reads", () => {
    const client = clientWithVerifiedAdmin();
    client.setQueryData(["books", "authors"], { authors: [] });
    client.setQueryData(["books", "wanted"], { wanted: [] });

    const html = renderPage(client);

    expect(html).toContain("0 wanted formats");
    expect(html).toContain("No books yet");
    expect(html).not.toContain("Loading wanted formats");
  });

  it("renders retryable failures instead of successful empty states", async () => {
    const client = clientWithVerifiedAdmin();
    await expect(
      client.fetchQuery({
        queryKey: ["books", "authors"],
        queryFn: async () => Promise.reject(new Error("authors failed")),
        retry: false,
      })
    ).rejects.toThrow("authors failed");
    await expect(
      client.fetchQuery({
        queryKey: ["books", "wanted"],
        queryFn: async () => Promise.reject(new Error("wanted failed")),
        retry: false,
      })
    ).rejects.toThrow("wanted failed");

    const html = renderPage(client);

    expect(html).toContain("authors failed");
    expect(html).toContain("Retry");
    expect(html).toContain("Wanted-format state is unavailable");
    expect(html).toContain("Retry wanted formats");
    expect(html).not.toContain("0 wanted formats");
  });
});
