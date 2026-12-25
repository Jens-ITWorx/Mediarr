import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { TorrentControls } from "./TorrentControls.js";

async function failed(qc: QueryClient, queryKey: readonly unknown[], message: string) {
  await qc.fetchQuery({ queryKey, queryFn: async () => { throw new Error(message); } }).catch(() => undefined);
}

describe("torrent controls", () => {
  it("says so when the files or trackers cannot be read, instead of showing an empty list", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, retryOnMount: false } } });
    qc.setQueryData(["torrent", "c1", "capabilities"], {
      kind: "qbittorrent",
      capabilities: { supportsFilePriorities: true, reportsTrackers: true, supportedFilePriorities: ["normal", "skip"], filePriorityNormalization: {} },
    });
    await failed(qc, ["torrent", "c1", "x1", "files"], "client timed out");
    await failed(qc, ["torrent", "c1", "x1", "trackers"], "client timed out");
    const html = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(TorrentControls, {
          clientId: "c1",
          externalId: "x1",
          observeActive: false,
          effectsDisabled: false,
          disabledReason: "",
          parentReady: () => true,
        })
      )
    );
    expect(html).toContain("The file list could not be loaded");
    expect(html).toContain("The trackers could not be loaded");
    expect(html.match(/role="alert"/g)).toHaveLength(2);
  });
});
