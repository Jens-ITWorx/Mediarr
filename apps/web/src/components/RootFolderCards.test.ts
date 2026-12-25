import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";

const session = vi.hoisted(() => ({ role: "admin" as string }));
vi.mock("../auth.js", () => ({ useSession: () => ({ data: { user: { role: session.role } } }) }));
vi.mock("../lib/observe-mode.js", () => ({ useObserveMode: () => ({ mutationsAllowed: true }) }));

const { RootFolderCards } = await import("./RootFolderCards.js");

function render(): string {
  const qc = new QueryClient();
  qc.setQueryData(["root-folders", "cards"], {
    rootFolders: [{ id: "r1", path: "/data/movies", label: "Films", domain: "movie", freeBytes: 10, totalBytes: 100, titleCount: 4 }],
  });
  return renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, createElement(RootFolderCards)));
}

describe("root folder cards", () => {
  it("lets an administrator add and remove root folders", () => {
    session.role = "admin";
    const html = render();
    expect(html).toContain("Add root folder");
    expect(html).toContain("Remove root folder Films");
    expect(html).toContain("Movies");
  });

  it("stays read-only for other users", () => {
    session.role = "user";
    const html = render();
    expect(html).toContain("/data/movies");
    expect(html).not.toContain("Add root folder");
    expect(html).not.toContain("Remove root folder");
  });
});
