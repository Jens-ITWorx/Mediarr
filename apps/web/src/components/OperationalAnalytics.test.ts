import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { OperationalAnalytics, analyticsQueryOptions } from "./OperationalAnalytics.js";
const clients: QueryClient[] = [];
afterEach(() => {
  clients.splice(0).forEach((qc) => qc.clear());
  vi.unstubAllGlobals();
});
function client(role = "admin") {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, retryOnMount: false } },
  });
  clients.push(qc);
  qc.setQueryData(["session"], { user: { id: "actor", role } });
  return qc;
}
function render(qc: QueryClient) {
  return renderToStaticMarkup(
    createElement(QueryClientProvider, { client: qc }, createElement(OperationalAnalytics))
  );
}
it("does not mount an administrator-only report for operators", () => {
  const qc = client("operator");
  const before = qc.getQueryCache().getAll().length;
  expect(render(qc)).toBe("");
  expect(qc.getQueryCache().getAll()).toHaveLength(before);
});
it("offers Retry after a failed report read", async () => {
  const qc = client();
  await expect(
    qc.fetchQuery({
      queryKey: ["operations-analytics", 30, "actor", false],
      queryFn: async () => {
        throw new Error("Offline");
      },
    })
  ).rejects.toThrow();
  expect(render(qc)).toContain("Retry");
});
it("cancels the previous window request instead of mixing its results", async () => {
  const qc = client();
  let signal: AbortSignal | undefined;
  vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
    signal = init.signal ?? undefined;
    return new Promise(() => {});
  });
  const observer = new QueryObserver(qc, analyticsQueryOptions(30, ["actor", false]));
  const stop = observer.subscribe(() => {});
  try {
    await vi.waitFor(() => expect(signal).toBeDefined());
    const first = signal;
    observer.setOptions(analyticsQueryOptions(7, ["actor", false]));
    expect(first?.aborted).toBe(true);
    expect(observer.getCurrentResult().data).toBeUndefined();
  } finally {
    stop();
  }
});

it("gives keyboard users access to horizontally scrolling analytics tables", () => {
 const qc=client();const bucket={key:"total",label:"All",grabs:0,imported:0,failed:0,abandoned:0,inFlight:0,successRate:null,medianHoursToImport:null};
 qc.setQueryData(["operations-analytics",30,"actor",false],{days:30,truncated:false,totals:{...bucket,p90HoursToImport:null,wasted:0},byDomain:[],bySource:[]});
 const html=render(qc); expect(html.match(/tabindex="0"/g)).toHaveLength(2);
});
