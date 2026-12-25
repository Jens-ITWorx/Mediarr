import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";

const session = vi.hoisted(() => ({ role: "admin" }));
vi.mock("../auth.js", () => ({ useSession: () => ({ data: { user: { role: session.role } } }) }));
vi.mock("./observe-mode.js", () => ({ useObserveMode: () => ({ mutationsAllowed: true }) }));

const { titleRefreshSummary } = await import("./title-refresh.js");
const { TitleRefreshButton } = await import("../components/TitleRefreshButton.js");

describe("title refresh", () => {
  it("says what was started for a movie", () => {
    expect(titleRefreshSummary("movie", { metadata: "queued", episodes: "skipped", filesQueued: 2 })).toEqual([
      "Metadata refresh queued.",
      "2 files are read again from disk.",
    ]);
  });

  it("mentions the episode list for a series and a title without files", () => {
    const lines = titleRefreshSummary("series", { metadata: "reused", episodes: "queued", filesQueued: 0 });
    expect(lines).toHaveLength(3);
    expect(lines[1]).toMatch(/episode/i);
    expect(lines[2]).toMatch(/no files/i);
    expect(titleRefreshSummary("movie", { metadata: "failed", episodes: "skipped", filesQueued: 0 })[0]).toMatch(/could not/i);
  });

  it("shows the button to administrators only", () => {
    const render = () =>
      renderToStaticMarkup(
        createElement(QueryClientProvider, { client: new QueryClient() }, createElement(TitleRefreshButton, { kind: "movie", identityId: "m1", pageKey: ["movie", "m1"] }))
      );
    session.role = "admin";
    expect(render()).toContain("Refresh &amp; scan");
    session.role = "user";
    expect(render()).toBe("");
  });
});
