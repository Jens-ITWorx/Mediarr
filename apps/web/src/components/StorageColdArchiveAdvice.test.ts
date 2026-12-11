import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { ColdArchiveResults } from "./StorageColdArchiveAdvice.js";
import { coldAdvice } from "../lib/cold-archive.fixture.js";
vi.mock("./MoveRootFolder.js", () => ({ MoveRootFolder: ({ resourceRef, title }: { resourceRef: string; title: string }) => createElement("button", { "data-reviewed-ref": resourceRef }, `Reviewed root move: ${title}`) }));
it("hands an exact title to the existing move workflow, with reported-play and no-space-promise wording", () => {
  const html = renderToStaticMarkup(createElement(ColdArchiveResults, { data: coldAdvice, domain: "movie" }));
  expect(html).toContain("Old played movie");
  expect(html).toContain('data-reviewed-ref="movie:11111111-1111-4111-8111-111111111111"');
  expect(html).toContain("Cold archive");
  expect(html).toContain("Last reported play");
  expect(html).toContain("this does not promise freed hot-storage space");
  expect(html).not.toContain("Archive now");
});
it("keeps missing targets and incomplete reads explicit without offering a move", () => {
  const html = renderToStaticMarkup(createElement(ColdArchiveResults, { data: { ...coldAdvice, targets: [], proposals: [], incomplete: true, skipped: { ...coldAdvice.skipped, noColdTarget: 1 } }, domain: "movie" }));
  expect(html).toContain("No eligible registered cold target");
  expect(html).toContain("not a complete archive recommendation");
  expect(html).not.toContain("Reviewed root move");
});
