import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import {
  ResourcePolicyPanel,
  resourcePolicyChanges,
  resourceDraftReducer,
} from "./ResourcePolicyPanel.js";

function setup(role = "admin", observe = false) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, retryOnMount: false } },
  });
  client.setQueryData(["session"], { user: { id: "fixture", role } });
  client.setQueryData(["operations-observe"], { observe });
  client.setQueryData(["resources", "policy"], {
    policy: {
      global: { maxConcurrent: 5, reservedInteractive: 1 },
      workloads: { archival: { priority: 30, concurrency: 2 } },
      pools: { disk: 1 },
      keyLimits: { "client:fixture": 1 },
      windows: {},
      aging: { promoteAfterSeconds: 3600 },
    },
  });
  return client;
}
function render(client: QueryClient) {
  return renderToStaticMarkup(
    createElement(QueryClientProvider, { client }, createElement(ResourcePolicyPanel))
  );
}
describe("resource policy operator surface", () => {
  it("resets uncontrolled inputs after discard even when reloaded policy is unchanged", () => {
    const policy = {
      global: { maxConcurrent: 5, reservedInteractive: 1 },
      workloads: {},
      pools: {},
      keyLimits: {},
      windows: {},
      aging: { promoteAfterSeconds: 3600 },
    };
    const edited = resourceDraftReducer(
      { base: null, dirty: false, revision: 0 },
      { type: "edit", policy }
    );
    // A user can enter 8 while the authoritative saved value remains 1. A late read must
    // preserve the edit baseline; only a successful explicit reload resets the form generation.
    const stillEditing = resourceDraftReducer(edited, {
      type: "edit",
      policy: { ...policy, global: { maxConcurrent: 6, reservedInteractive: 1 } },
    });
    expect(stillEditing.base).toBe(policy);
    expect(stillEditing.revision).toBe(0);
    const reloaded = resourceDraftReducer(stillEditing, { type: "loaded" });
    expect(reloaded).toEqual({ base: null, dirty: false, revision: 1 });
    expect(`${reloaded.revision}:${JSON.stringify(policy)}`).not.toBe(
      `${edited.revision}:${JSON.stringify(policy)}`
    );
  });
  it("renders effective policy without inventing an empty queue while reads load", () => {
    const html = render(setup());
    expect(html).toContain("5 concurrent jobs");
    expect(html).toContain("client:fixture: 1");
    expect(html).toContain("Loading waiting jobs");
    expect(html).not.toContain("No recorded resource wait reasons");
    expect(html).toContain("do not limit RAM");
  });
  it("renders actual admission reasons and active lease count", () => {
    const client = setup();
    client.setQueryData(["resources", "waiting"], {
      waiting: [
        {
          id: "one",
          type: "books.enrich",
          workload: "enrichment",
          waiting_reason: "capacity reserved for interactive work (4/4)",
        },
      ],
    });
    client.setQueryData(["resources", "leases"], { leases: [{ id: "lease" }] });
    const html = render(client);
    expect(html).toContain("capacity reserved for interactive work (4/4)");
    expect(html).toContain("Active Mediarr job leases: 1");
  });
  it("makes Observe and non-admin restrictions explicit", () => {
    expect(render(setup("admin", true))).toContain("Observe mode permits inspection");
    const html = render(setup("user"));
    expect(html).toContain("Only administrators can change resource limits");
    expect(html).not.toContain("Save resource policy");
  });
  it("reports unavailable execution mode without implying permission to save", () => {
    const client = setup();
    client.removeQueries({ queryKey: ["operations-observe"] });
    expect(render(client)).toContain("Execution mode is unavailable");
  });
  it("constructs a partial patch without resetting other governor fields", () => {
    const form = new FormData();
    form.set("maxConcurrent", "6");
    form.set("reservedInteractive", "2");
    form.set("promoteAfterSeconds", "1200");
    expect(resourcePolicyChanges(form)).toEqual({
      global: { maxConcurrent: 6, reservedInteractive: 2 },
      aging: { promoteAfterSeconds: 1200 },
    });
    form.set("reservedInteractive", "6");
    expect(() => resourcePolicyChanges(form)).toThrow("Reserve fewer");
    form.set("reservedInteractive", "1.5");
    expect(() => resourcePolicyChanges(form)).toThrow("whole number");
  });
  it("shows exhausted delayed targets as review work instead of an empty queue", () => {
    const client = setup();
    client.setQueryData(["resources", "waiting"], { waiting: [], delayed: [{ id: "one", resource_ref: "movie:fixture", slot_key: "hd", state: "exhausted", next_at: "2026-09-09T12:00:00.000Z", attempts: 12, reason: "fresh search found no dispatchable candidate" }] });
    const html = render(client);
    expect(html).toContain("Needs review — automatic retry budget exhausted");
    expect(html).toContain("movie:fixture");
    expect(html).toContain("12 retry attempts");
    expect(html).not.toContain("No delayed acquisitions.");
  });
});
