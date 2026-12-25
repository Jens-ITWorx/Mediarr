import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { SystemLogViewer } from "../components/SystemLogViewer.js";
import { logContextText, logLevelTone, systemLogsPath, visibleLogEntries, type LogEntryView } from "./system-logs.js";

const entry = (seq: number, level: LogEntryView["level"], msg: string, context: Record<string, unknown> = {}): LogEntryView => ({
  seq,
  time: "2026-12-24T10:00:00.000Z",
  level,
  msg,
  context,
});

describe("system log viewer", () => {
  it("lists the newest line first and filters on message and details", () => {
    const rows = [entry(1, "info", "started"), entry(2, "error", "import failed", { path: "/media/a.mkv" }), entry(3, "warn", "slow disk")];
    expect(visibleLogEntries(rows, "").map((row) => row.seq)).toEqual([3, 2, 1]);
    expect(visibleLogEntries(rows, "A.MKV").map((row) => row.seq)).toEqual([2]);
    expect(rows.map((row) => row.seq)).toEqual([1, 2, 3]);
  });

  it("maps levels to tones and builds the request paths", () => {
    expect([logLevelTone("fatal"), logLevelTone("warn"), logLevelTone("info"), logLevelTone("debug")]).toEqual(["danger", "warning", "info", "neutral"]);
    expect(systemLogsPath("warn")).toBe("/system/logs?level=warn&limit=500");
    expect(systemLogsPath("error", true)).toBe("/system/logs/download?level=error&limit=2000");
    expect(logContextText({})).toBeNull();
    expect(logContextText({ reqId: "r1" })).toContain('"reqId": "r1"');
  });

  it("renders the lines for an administrator and nothing for anyone else", () => {
    const render = (role: string) => {
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
      qc.setQueryData(["session"], { user: { id: "fixture-actor", username: "fixture", role }, features: { adult: false } });
      qc.setQueryData(["system-logs", "info", "fixture-actor", false], { entries: [entry(1, "error", "import failed", { reqId: "r1" })] });
      return renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, createElement(SystemLogViewer)));
    };
    const html = render("admin");
    expect(html).toContain("Server log");
    expect(html).toContain("import failed");
    expect(html).toContain('href="/api/v1/system/logs/download?level=info&amp;limit=2000"');
    expect(render("user")).toBe("");
  });
});
