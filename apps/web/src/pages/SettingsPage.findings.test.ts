import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { DownloadClientCredentials } from "../components/DownloadClientCredentials.js";
import {
  DownloadClientFinding,
  downloadClientSettingsLocation,
  reviewDownloadClient,
} from "./SettingsPage.js";

describe("download-client configuration findings", () => {
  it("renders an accessible review action with distinct severity text", () => {
    const html = renderToStaticMarkup(
      createElement(DownloadClientFinding, {
        clientName: "Living room SABnzbd",
        finding: {
          code: "never-tested",
          severity: "warning",
          message: "Never tested from Mediarr.",
        },
        onReview: vi.fn(),
      })
    );

    expect(html).toContain("fix");
    expect(html).toContain("Never tested from Mediarr.");
    expect(html).toContain(">Review<");
    expect(html).toContain('type="button"');
    expect(html).toContain(
      'aria-label="Review Living room SABnzbd finding: Never tested from Mediarr."'
    );
  });

  it("fails closed when a review target is not a loaded client", () => {
    const review = vi.fn();
    reviewDownloadClient("unknown", [{ id: "known" }], review);

    expect(review).not.toHaveBeenCalled();
  });

  it("reviews only a loaded client", () => {
    const review = vi.fn();
    reviewDownloadClient("known", [{ id: "known" }], review);

    expect(review).toHaveBeenCalledWith("known");
  });

  it("keeps the Settings query while targeting the download-client editor", () => {
    expect(downloadClientSettingsLocation({ q: "deluge duplicate" })).toEqual({
      to: "/settings",
      search: { q: "deluge duplicate" },
      hash: "download-clients",
    });
  });

  it("focuses the first editable credential when Observe limits review to credentials", () => {
    const html = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: new QueryClient() },
        createElement(DownloadClientCredentials, {
          client: { id: "sab", name: "SABnzbd", kind: "sabnzbd", username: null },
        })
      )
    );

    expect(html).toContain('id="credentials-sab-key"');
    expect(html).toContain('autofocus=""');
  });
});
