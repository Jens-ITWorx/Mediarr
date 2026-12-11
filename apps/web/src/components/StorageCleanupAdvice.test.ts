import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { CleanupAdviceResults } from "./StorageCleanupAdvice.js";
import { advice, mixedAdvice } from "../lib/cleanup-proposals.fixture.js";
vi.mock("@tanstack/react-router", () => ({ Link: ({ children, to, hash }: { children: ReactNode; to: string; hash?: string }) => createElement("a", { href: `${to}${hash ? `#${hash}` : ""}` }, children) }));
it("shows bounded review advice and indexed estimates without a destructive action or immediate-space claim", () => {
  const html = renderToStaticMarkup(createElement(CleanupAdviceResults, { data: { ...advice, truncated: true } }));
  expect(html).toContain("Old watched movie");
  expect(html).toContain("Immediately freed disk space: 0 bytes");
  expect(html).toContain("reached a read budget");
  expect(html).toContain("Open title for a fresh review");
  expect(html).toContain("not a promise of recovered space");
  expect(html).not.toContain("<button");
  expect(html).not.toContain("Delete selected");
});
it("provides real checkboxes for all four sources, read-only recalculation and the persisted duplicate review surface", () => {
  const html = renderToStaticMarkup(createElement(CleanupAdviceResults, { data: mixedAdvice, onCalculate: vi.fn() }));
  expect(html.match(/type="checkbox"/g)).toHaveLength(4);
  expect(html).toContain("Recheck and calculate this selection");
  expect(html).toContain("Uncheck all");
  expect(html).toContain("Redundant representation");
  expect(html).toContain("Recorded full-SHA256 duplicate");
  expect(html).toContain('href="/studio#studio-integrity"');
  expect(html).toContain('href="/storage#representation-retention"');
  expect(html).not.toContain("Delete selected");
});
