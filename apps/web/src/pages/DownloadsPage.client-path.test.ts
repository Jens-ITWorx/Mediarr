import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type * as ReactQuery from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";

const mutation = vi.hoisted(() => ({ state: {} as Record<string, unknown> }));
vi.mock("@tanstack/react-query", async (original) => ({
  ...(await original<typeof ReactQuery>()),
  useMutation: () => ({ mutate: vi.fn(), isPending: false, isError: false, ...mutation.state }),
}));
vi.mock("../lib/observe-mode.js", () => ({ useObserveMode: () => ({ data: { observe: false }, mutationsAllowed: true }) }));
vi.mock("@tanstack/react-router", () => ({ Link: ({ children }: { children?: unknown }) => children }));

const { ClientPathBadge } = await import("./DownloadsPage.js");

describe("download client path check", () => {
  it("shows why a new check failed instead of nothing", () => {
    const render = () =>
      renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client: new QueryClient() },
          createElement(ClientPathBadge, { client: { id: "c1", name: "qBittorrent", lastPathCheck: null } as never })
        )
      );
    mutation.state = {};
    expect(render()).not.toContain('role="alert"');
    mutation.state = { isError: true, error: new Error("client unreachable") };
    const html = render();
    expect(html).toContain('role="alert"');
    expect(html).toContain("The paths could not be checked again");
  });
});
