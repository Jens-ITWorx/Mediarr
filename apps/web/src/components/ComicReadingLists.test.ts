import { readFileSync } from "node:fs";
import { runInNewContext } from "../i18n/test-context.js";
import ts from "typescript";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import {
  comicReadingListDetailQueryKey as detailQueryKey,
  comicReadingListReviewQuerySignature,
} from "../lib/comic-reading-lists.js";

const source = ts.createSourceFile(
  "ComicReadingLists.tsx",
  readFileSync(new URL("./ComicReadingLists.tsx", import.meta.url), "utf8"),
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX
);
function production(
  expression: "watcher" | "connectivity" | "canWrite",
  globals: Record<string, unknown>
) {
  let found: ts.Node | undefined;
  const visit = (node: ts.Node) => {
    if (
      expression === "canWrite" &&
      ts.isVariableDeclaration(node) &&
      node.name.getText(source) === "canWrite"
    )
      found = node.initializer;
    if (
      expression !== "canWrite" &&
      ts.isCallExpression(node) &&
      node.expression.getText(source) === "useEffect"
    ) {
      const effect = node.arguments[0];
      if (
        effect
          ?.getText(source)
          .includes(
            expression === "watcher"
              ? "qc.getQueryCache().subscribe"
              : 'window.addEventListener("offline"'
          )
      )
        found = effect;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (!found) throw new Error(`Missing production ${expression}`);
  return runInNewContext(
    ts.transpile(`(${found.getText(source)})`, {
      target: ts.ScriptTarget.ES2022,
    }),
    globals
  );
}
function harness() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  qc.setQueryData(["session"], { user: { id: "actor", role: "admin" } });
  qc.setQueryData(["operations-observe"], { observe: false });
  qc.setQueryData(detailQueryKey("list"), { revision: "a".repeat(64) });
  const reviewed = { current: { actor: "actor" } as unknown },
    lifecycle = { current: { mounted: true, epoch: 0, pending: false } };
  const globals = {
    qc,
    selectedId: "list",
    detailQueryKey,
    comicReadingListReviewQuerySignature,
    adopting: { current: false },
    reviewed,
    createReview: null,
    lifecycle,
    setCreateReview: vi.fn(),
    setNeedsFreshReview: vi.fn(),
    setLatestLoaded: vi.fn(),
    setLatestAcknowledged: vi.fn(),
    setNotice: vi.fn(),
  };
  const unsubscribe = (production("watcher", globals) as () => () => void)();
  return {
    ...globals,
    cleanup: () => {
      unsubscribe();
      qc.clear();
    },
  };
}

it("keeps the actual review during an identical Observe poll, blocks writing in flight, then restores eligibility", async () => {
  const h = harness();
  const original = h.reviewed.current;
  let resolve!: (value: { observe: boolean }) => void;
  const response = new Promise<{ observe: boolean }>((done) => {
    resolve = done;
  });
  const observer = new QueryObserver(h.qc, {
    queryKey: ["operations-observe"],
    queryFn: () => response,
    staleTime: Infinity,
  });
  const unsubscribe = observer.subscribe(() => {});
  const allowed = () =>
    production("canWrite", {
      session: { isSuccess: true, isFetching: false },
      isAdmin: true,
      observe: observer.getCurrentResult(),
      modeAllowed: (mode: { observe: boolean }) => mode.observe === false,
      busy: false,
    });
  const polling = observer.refetch();
  try {
    expect(observer.getCurrentResult().isFetching).toBe(true);
    expect(allowed()).toBe(false);
    expect(h.reviewed.current).toBe(original);
    expect(h.lifecycle.current.epoch).toBe(0);
    resolve({ observe: false });
    await polling;
    expect(allowed()).toBe(true);
    expect(h.reviewed.current).toBe(original);
    expect(h.setNeedsFreshReview).not.toHaveBeenCalled();
    expect(h.setNotice).not.toHaveBeenCalled();
  } finally {
    resolve({ observe: false });
    await polling;
    unsubscribe();
    h.cleanup();
  }
});
it.each(["invalidation", "mode", "role", "detail", "error"])(
  "the actual watcher discards review for %s changes",
  async (change) => {
    const h = harness();
    try {
      if (change === "invalidation")
        await h.qc.invalidateQueries({ queryKey: ["operations-observe"], refetchType: "none" });
      if (change === "mode") h.qc.setQueryData(["operations-observe"], { observe: true });
      if (change === "role")
        h.qc.setQueryData(["session"], { user: { id: "actor", role: "viewer" } });
      if (change === "detail")
        h.qc.setQueryData(detailQueryKey("list"), { revision: "b".repeat(64) });
      if (change === "error")
        await h.qc
          .fetchQuery({
            queryKey: ["operations-observe"],
            queryFn: async () => {
              throw new Error("authority unavailable");
            },
          })
          .catch(() => undefined);
      expect(h.reviewed.current).toBeNull();
      expect(h.lifecycle.current.epoch).toBeGreaterThan(0);
      expect(h.setNeedsFreshReview).toHaveBeenCalledWith(true);
      expect(h.setNotice).toHaveBeenCalledWith(
        "Current list or permissions changed. Draft retained; refresh required."
      );
    } finally {
      h.cleanup();
    }
  }
);
it.each(["offline", "hidden"])(
  "the actual lifecycle effect discards review when %s",
  (interruption) => {
    const h = harness();
    const events = new Map<string, () => void>();
    const document = {
      visibilityState: "visible",
      addEventListener: (event: string, handler: () => void) => events.set(event, handler),
      removeEventListener: (event: string) => events.delete(event),
    };
    const window = {
      addEventListener: (event: string, handler: () => void) => events.set(event, handler),
      removeEventListener: (event: string) => events.delete(event),
    };
    const cleanup = (production("connectivity", { ...h, document, window }) as () => () => void)();
    try {
      if (interruption === "hidden") document.visibilityState = "hidden";
      events.get(interruption === "offline" ? "offline" : "visibilitychange")!();
      expect(h.reviewed.current).toBeNull();
      expect(h.setNeedsFreshReview).toHaveBeenCalledWith(true);
      expect(h.setNotice).toHaveBeenCalledWith(
        "Review interrupted. Draft retained; refresh required."
      );
    } finally {
      cleanup();
      h.cleanup();
    }
  }
);
