import { describe, expect, it } from "vitest";
import type { ActivityItem } from "@mediarr/contracts";
import { groupAttentionByCause, groupAttentionByEntity } from "./activity-groups.js";

const row = (id: string, entityRef: string | null, code?: string): ActivityItem =>
  ({
    id,
    entityRef,
    entityTitle: entityRef ?? id,
    error: code
      ? { code, whatHappened: `cause ${code}`, why: "", mediarrAction: "", userActionRequired: false }
      : null,
  }) as ActivityItem;

describe("OP070 group problems per title", () => {
  it("puts one header over a title that failed more than once and keeps singles as they are", () => {
    const out = groupAttentionByEntity([
      row("a", "movie:dune"),
      row("b", "movie:arrival"),
      row("c", "movie:dune"),
      row("d", null),
    ]);
    expect(out.map((s) => (s.kind === "header" ? `H:${s.header.count}` : s.item.id))).toEqual([
      "H:2",
      "a",
      "c",
      "b",
      "d",
    ]);
  });
});

describe("OP005 group problems per cause", () => {
  it("counts by error code, keeps distinct titles and drops lone causes", () => {
    const groups = groupAttentionByCause([
      row("a", "movie:dune", "NO_SEEDERS"),
      row("b", "movie:dune", "NO_SEEDERS"),
      row("c", "movie:arrival", "NO_SEEDERS"),
      row("d", "movie:x", "DISK_FULL"),
      row("e", "movie:y"),
    ]);
    expect(groups).toEqual([
      { code: "NO_SEEDERS", label: "cause NO_SEEDERS", count: 3, resourceRefs: ["movie:dune", "movie:arrival"] },
    ]);
  });
});
