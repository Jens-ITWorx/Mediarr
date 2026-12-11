import { createElement } from "react";
import type * as ReactTypes from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { ActivityFeed } from "./ActivityFeed.js";
import { purgeAdultQueries } from "../auth.js";

const captured = vi.hoisted(() => ({ effects: [] as (() => void | (() => void))[] }));
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof ReactTypes>();
  return {
    ...actual,
    useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => {
      if (deps?.length === 3 && typeof deps[1] === "string" && typeof deps[2] === "boolean")
        captured.effects.push(effect);
      return actual.useEffect(effect, deps);
    },
  };
});
afterEach(() => {
  captured.effects.length = 0;
  vi.unstubAllGlobals();
});

it("ignores queued SSE callbacks after scope revocation, actor change and stream disposal", () => {
  // MA029: live events apply once per 500 ms batch; each send below flushes that batch.
  vi.useFakeTimers();
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity, staleTime: Infinity } },
  });
  const listeners: Record<string, (event: MessageEvent) => void> = {};
  let closed = 0;
  vi.stubGlobal(
    "EventSource",
    class {
      onopen = null;
      onerror = null;
      addEventListener(type: string, callback: (event: MessageEvent) => void) {
        listeners[type] = callback;
      }
      close() {
        closed++;
      }
    }
  );
  qc.setQueryData(["session"], { user: { id: "actor", role: "admin" }, features: { adult: true } });
  const privateKey = ["jobs-recent", "actor", true];
  const publicKey = ["jobs-recent", "actor", false];
  const row = {
    id: "shared-job",
    type: "owned.task",
    status: "running",
    queuedAt: "2026-11-05T00:00:00Z",
    phase: "before",
    progressCurrent: 0,
    progressTotal: 10,
  };
  qc.setQueryData(privateKey, { jobs: [row] });
  renderToStaticMarkup(
    createElement(QueryClientProvider, { client: qc }, createElement(ActivityFeed))
  );
  expect(captured.effects).toHaveLength(1);
  const cleanup = captured.effects[0]!();
  const queue = (phase: string) =>
    listeners.job!(
      new MessageEvent("job", {
        data: JSON.stringify({
          jobId: row.id,
          type: row.type,
          status: "running",
          phase,
          progressCurrent: 5,
          progressTotal: 10,
        }),
      })
    );
  const send = (phase: string) => {
    queue(phase);
    vi.advanceTimersByTime(600);
  };
  try {
    send("current scoped progress");
    expect(qc.getQueryData<{ jobs: { phase: string }[] }>(privateKey)?.jobs[0]?.phase).toBe(
      "current scoped progress"
    );
    qc.setQueryData(["session"], {
      user: { id: "actor", role: "admin" },
      features: { adult: false },
    });
    qc.setQueryData(publicKey, { jobs: [{ ...row, phase: "public state" }] });
    purgeAdultQueries(qc);
    send("late private event");
    expect(qc.getQueryData(privateKey)).toBeUndefined();
    // an event already waiting in the batch when the scope is revoked never lands either
    qc.setQueryData(["session"], { user: { id: "actor", role: "admin" }, features: { adult: true } });
    qc.setQueryData(privateKey, { jobs: [{ ...row, phase: "private again" }] });
    queue("queued before revocation");
    qc.setQueryData(["session"], { user: { id: "actor", role: "admin" }, features: { adult: false } });
    purgeAdultQueries(qc);
    vi.advanceTimersByTime(600);
    expect(qc.getQueryData(privateKey)).toBeUndefined();
    expect(qc.getQueryData<{ jobs: { phase: string }[] }>(publicKey)?.jobs[0]?.phase).toBe(
      "public state"
    );
    qc.setQueryData(["session"], {
      user: { id: "next-actor", role: "admin" },
      features: { adult: true },
    });
    qc.setQueryData(["jobs-recent", "next-actor", true], {
      jobs: [{ ...row, phase: "next actor state" }],
    });
    send("late prior actor event");
    expect(
      qc.getQueryData<{ jobs: { phase: string }[] }>(["jobs-recent", "next-actor", true])?.jobs[0]
        ?.phase
    ).toBe("next actor state");
    if (typeof cleanup === "function") cleanup();
    qc.setQueryData(["session"], {
      user: { id: "actor", role: "admin" },
      features: { adult: true },
    });
    qc.setQueryData(privateKey, { jobs: [{ ...row, phase: "new generation" }] });
    send("disposed stream event");
    expect(qc.getQueryData<{ jobs: { phase: string }[] }>(privateKey)?.jobs[0]?.phase).toBe(
      "new generation"
    );
    expect(closed).toBe(1);
  } finally {
    qc.clear();
    vi.useRealTimers();
  }
});
