import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type * as ReactQuery from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import { MediaSearchActions } from "./MediaSearchActions.js";

const harness = vi.hoisted(() => ({
  state: {} as Record<string, unknown>,
  options: undefined as undefined | { mutationFn: () => Promise<unknown>; onSettled: () => void; mutationKey: readonly unknown[] },
}));
vi.mock("../lib/api.js", () => ({ api: vi.fn() }));
vi.mock("@tanstack/react-query", async (original) => ({
  ...(await original<typeof ReactQuery>()),
  useMutation: (options: NonNullable<typeof harness.options>) => {
    harness.options = options;
    return {
      mutate: vi.fn(),
      isPending: false,
      isSuccess: false,
      isError: false,
      ...harness.state,
    };
  },
}));

function slot(key = "hd", overrides: Record<string, unknown> = {}) {
  return {
    slot: key,
    result: {
      grabbed: false,
      reason: "no acceptable candidate",
      attemptId: `attempt-${key}`,
      snapshotId: `decision-${key}`,
      grabId: null,
      ...overrides,
    },
  };
}
const pendingUntil = "2026-10-09T10:00:00.000Z";

function client(role = "admin", observe: boolean | null = false) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, retryOnMount: false } },
  });
  qc.setQueryData(["session"], { user: { id: "u", username: "user", role } });
  if (observe !== null) qc.setQueryData(["operations-observe"], { observe });
  return qc;
}
function render(compact = true, qc = client()) {
  const html = renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: qc },
      createElement(MediaSearchActions, {
        resourceRef: "movie:fixture",
        label: "Example Movie",
        compact,
      })
    )
  );
  return html;
}
function completed(data: unknown, compact = true) {
  harness.state = { isSuccess: true, data };
  return render(compact);
}

beforeEach(() => {
  harness.state = {};
  harness.options = undefined;
  vi.mocked(api).mockReset().mockResolvedValue({ grabbed: false, perSlot: [slot()] });
});

describe("MediaSearchActions canonical outcome presentation", () => {
  it.each([true, false])("keeps proved no-match useful (compact: %s)", (compact) => {
    const html = completed({ grabbed: false, perSlot: [slot()] }, compact);
    expect(html).toContain(compact ? "No match" : "Search finished without a download");
    expect(html).not.toContain("Search failed");
  });

  it.each([true, false])("acknowledges a proved sent release (compact: %s)", (compact) => {
    const html = completed(
      { grabbed: true, perSlot: [slot("hd", { grabbed: true, reason: null, grabId: "grab-hd" })] },
      compact
    );
    expect(html).toContain(compact ? "Sent" : "Release sent to the download client.");
    expect(html).not.toContain("No match");
  });

  it.each(["grab failed", "unknown resource", "acquisition blocked: Observe mode"])(
    "shows HTTP 200 refusal instead of no-match: %s",
    (reason) => {
      const html = completed({ grabbed: false, perSlot: [slot("uhd", { reason })] });
      expect(html).toContain(`uhd: ${reason}`);
      expect(html).not.toContain("No match");
    }
  );

  it.each([true, false])("shows a formatted scheduled deadline (compact: %s)", (compact) => {
    const html = completed({ grabbed: false, perSlot: [slot("hd", { pendingUntil })] }, compact);
    expect(html).toContain(formatDateTime(pendingUntil));
    expect(html).not.toContain(pendingUntil);
    expect(html).not.toContain(compact ? "No match" : "Search finished without a download");
  });

  it.each([true, false])(
    "shows failure, sent and deferred facts together (compact: %s)",
    (compact) => {
      const html = completed(
        {
          grabbed: true,
          perSlot: [
            slot("hd", { pendingUntil }),
            slot("uhd", { reason: "grab failed" }),
            slot("sd", { grabbed: true, reason: null, grabId: "grab-sd" }),
          ],
        },
        compact
      );
      expect(html).toContain("uhd: grab failed");
      expect(html).toContain(formatDateTime(pendingUntil));
      expect(html).toContain(compact ? "Sent" : "Release sent to the download client.");
      expect(html).not.toContain(pendingUntil);
      expect(html).not.toContain("No match");
      expect(html).not.toContain("retry");
    }
  );

  it.each([undefined, null, { grabbed: false }, { grabbed: false, perSlot: [] }])(
    "reports incomplete HTTP 200 evidence: %j",
    (response) => {
      const html = completed(response);
      expect(html).toContain("incomplete result evidence");
      expect(html).not.toContain("No match");
    }
  );

  it("retains valid sibling facts when another slot is null", () => {
    const html = completed({
      grabbed: true,
      perSlot: [
        null,
        slot("hd", { pendingUntil }),
        slot("sd", { grabbed: true, reason: null, grabId: "grab-sd" }),
      ],
    });
    expect(html).toContain("incomplete result evidence");
    expect(html).toContain("Sent");
    expect(html).toContain(formatDateTime(pendingUntil));
  });

  it.each([true, false])(
    "bounds compact evidence without shortening long reasons (spaced: %s)",
    (spaced) => {
      const token = "SyntheticClientFailure".repeat(12);
      const reason = `grab failed: ${spaced ? "Synthetic client refused the selected release. ".repeat(6) : ""}${token}`;
      const html = completed({
        grabbed: true,
        perSlot: [
          slot("hd", { pendingUntil }),
          slot("uhd", { reason }),
          slot("sd", { grabbed: true, reason: null, grabId: "grab-sd" }),
        ],
      });
      const wrapper = html.match(/^<div class="([^"]+)"/)?.[1] ?? "";
      // AU-E08: compact actions stay bounded (max-w-xs) but keep both buttons on one line
      expect(wrapper.split(" ")).toEqual(expect.arrayContaining(["max-w-xs", "min-w-0"]));
      const paragraph = html.match(/<p role="alert" class="([^"]+)">([^<]+)<\/p>/);
      expect((paragraph?.[1] ?? "").split(" ")).toEqual(
        expect.arrayContaining(["w-full", "min-w-0", "[overflow-wrap:anywhere]"])
      );
      expect(paragraph?.[2]).toContain(`uhd: ${reason}`);
      expect(paragraph?.[2]).toContain("Sent");
      expect(paragraph?.[2]).toContain(formatDateTime(pendingUntil));
    }
  );

  it.each([true, false])("escapes refusal reasons as text (compact: %s)", (compact) => {
    const html = completed(
      {
        grabbed: false,
        perSlot: [slot("hd", { reason: 'grab failed <script>alert("x")</script>' })],
      },
      compact
    );
    expect(html).toContain("hd: grab failed &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
    expect(html).not.toContain("<script>");
  });

  it("retains both slot identities, reasons and formatted deferred deadlines in full mode", () => {
    const later = "2026-10-10T10:00:00.000Z";
    const html = completed(
      {
        grabbed: false,
        perSlot: [slot("hd", { pendingUntil }), slot("uhd", { pendingUntil: later })],
      },
      false
    );
    const rows = html.match(/<p\b[^>]*>[^<]*<\/p>/g) ?? [];
    expect(rows.find((row) => row.includes(">hd:"))).toContain(formatDateTime(pendingUntil));
    expect(rows.find((row) => row.includes(">uhd:"))).toContain(formatDateTime(later));
    for (const key of ["hd", "uhd"]) {
      expect(rows.find((row) => row.includes(`>${key}:`))).toContain("no acceptable candidate");
    }
    expect(html).not.toContain(pendingUntil);
    expect(html).not.toContain(later);
  });

  it("identifies each failed, scheduled and sent slot in full mode", () => {
    const html = completed(
      {
        grabbed: true,
        perSlot: [
          slot("hd", { pendingUntil }),
          slot("uhd", { reason: "grab failed" }),
          slot("sd", { grabbed: true, reason: null, grabId: "grab-sd" }),
        ],
      },
      false
    );
    const rows = html.match(/<p\b[^>]*>[^<]*<\/p>/g) ?? [];
    expect(rows.find((row) => row.includes(">hd:"))).toContain(formatDateTime(pendingUntil));
    expect(rows.find((row) => row.includes(">uhd:"))).toContain("grab failed");
    expect(rows.find((row) => row.includes(">sd:"))).toContain(
      "Release sent to the download client."
    );
    expect(html).not.toContain("No match");
  });

  it("keeps full-mode sibling rows when another slot is malformed", () => {
    const html = completed(
      {
        grabbed: true,
        perSlot: [
          null,
          slot("hd", { pendingUntil }),
          slot("sd", { grabbed: true, reason: null, grabId: "grab-sd" }),
        ],
      },
      false
    );
    const rows = html.match(/<p\b[^>]*>[^<]*<\/p>/g) ?? [];
    expect(rows.find((row) => row.includes(">hd:"))).toContain(formatDateTime(pendingUntil));
    expect(rows.find((row) => row.includes(">sd:"))).toContain(
      "Release sent to the download client."
    );
    expect(html).toContain("incomplete result evidence");
  });

  it("keeps transport failure separate from completed search", () => {
    harness.state = { isError: true, error: new Error("indexer unavailable") };
    expect(render()).toContain("Search failed");
    expect(render(false)).toContain("indexer unavailable");
    // the fence can be lifted explicitly, by someone who may search
    expect(render(false)).toContain("Allow a new search");
    expect(render(false, client("viewer", false))).not.toContain("Allow a new search");
  });

  it.each([
    { role: "viewer", observe: false },
    { role: "admin", observe: true },
    { role: "admin", observe: null },
  ])("retains authority gating for $role / Observe $observe", ({ role, observe }) => {
    const html = render(true, client(role, observe));
    expect(html).toMatch(
      /<button[^>]*aria-label="Automatically search Example Movie"[^>]*disabled/
    );
    expect(html).toContain('aria-label="Manually search Example Movie"');
  });

  it("lets an operator start an automatic search (TODO 322)", () => {
    const html = render(true, client("operator", false));
    expect(html).not.toMatch(
      /<button[^>]*aria-label="Automatically search Example Movie"[^>]*disabled/
    );
  });

  it("retains the pending disable and no terminal result", () => {
    harness.state = { isPending: true };
    const html = render();
    expect(html).toMatch(
      /<button[^>]*aria-label="Automatically search Example Movie"[^>]*disabled/
    );
    expect(html).not.toContain('role="status"');
  });

  it("preserves the single canonical request and resource-keyed invalidation", async () => {
    const qc = client();
    const invalidate = vi.spyOn(qc, "invalidateQueries");
    render(false, qc);
    const options = harness.options!;
    await options.mutationFn();
    expect(api).toHaveBeenCalledExactlyOnceWith("/search/acquire", {
      method: "POST",
      body: JSON.stringify({ resourceRef: "movie:fixture" }),
    });
    options.onSettled();
    expect(invalidate.mock.calls).toEqual([
      [{ queryKey: ["attempts", "movie:fixture"] }],
      [{ queryKey: ["decisions", "movie:fixture"] }],
    ]);
  });

  it("keys remounts and pending registry by resource and current actor/adult scope", () => {
    const qc = client();
    render(true, qc);
    expect(harness.options!.mutationKey).toEqual(["automatic-acquisition", "movie:fixture", "u", false]);
    qc.setQueryData(["session"], { user: { id: "other", username: "user", role: "admin" }, features: { adult: true } });
    render(true, qc);
    expect(harness.options!.mutationKey).toEqual(["automatic-acquisition", "movie:fixture", "other", true]);
  });
});

it("announces an individual acquisition in the shared pending registry used by Wanted bulk actions", () => {
  render(); expect(harness.options!.mutationKey).toEqual(["automatic-acquisition", "movie:fixture", "u", false]);
});
