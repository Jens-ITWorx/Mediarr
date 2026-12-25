import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";

const session = vi.hoisted(() => ({ role: "admin" }));
vi.mock("../auth.js", () => ({ useSession: () => ({ data: { user: { role: session.role } } }) }));
vi.mock("./observe-mode.js", () => ({ useObserveMode: () => ({ mutationsAllowed: true }) }));

const { canDismissAttention } = await import("./attention-dismiss.js");
const { AttentionDismissButton } = await import("../components/AttentionDismissButton.js");

describe("attention dismissal", () => {
  it("offers dismissal only for a finished failure in Attention", () => {
    expect(canDismissAttention({ bucket: "ATTENTION", phase: "FAILED" })).toBe(true);
    expect(canDismissAttention({ bucket: "ATTENTION", phase: "CANCELLED" })).toBe(true);
    expect(canDismissAttention({ bucket: "ATTENTION", phase: "RECONCILING" })).toBe(false);
    expect(canDismissAttention({ bucket: "ATTENTION", phase: "QUEUED" })).toBe(false);
    expect(canDismissAttention({ bucket: "HISTORY", phase: "FAILED" })).toBe(false);
  });

  it("shows the button to administrators only", () => {
    const render = () =>
      renderToStaticMarkup(
        createElement(QueryClientProvider, { client: new QueryClient() }, createElement(AttentionDismissButton, { activityId: "grab:g1" }))
      );
    session.role = "admin";
    expect(render()).toContain("Dismiss");
    session.role = "user";
    expect(render()).toBe("");
  });
});
