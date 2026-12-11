import { createHash } from "node:crypto";
import type { ImportPolicy } from "@mediarr/storage";

/**
 * Workbench dry-run planner (M30). Turns candidate mappings into a preview of directories, links,
 * copies, moves, storage delta and ownership impact. It has no execution primitive: the only
 * filesystem executor is WorkbenchPlanExecutor, which reloads a server-persisted immutable plan by
 * id. Torrent-owned sources are projected as preserved (hardlink/copy), never moved.
 */

export type ImportStrategy = "hardlink" | "copy" | "move" | "register";

export interface WorkbenchMapping {
  filePath: string;
  domain: string;
  targetPath: string;
  strategy: ImportStrategy;
  sizeBytes: number;
  /** true when the source must be preserved (torrent-owned / cross-seeded) — blocks "move" */
  preserveSource: boolean;
}

export interface WorkbenchPlanItem {
  filePath: string;
  targetPath: string;
  strategy: ImportStrategy;
  ops: string[];
  storageDeltaBytes: number;
  preserveSource: boolean;
  warnings: string[];
}

export interface WorkbenchPlan {
  items: WorkbenchPlanItem[];
  totalStorageDeltaBytes: number;
  createdAt: string;
}

export function policyFor(strategy: ImportStrategy): {
  policy: ImportPolicy;
  preserveSource: boolean;
} {
  switch (strategy) {
    case "register": throw new Error("Inventory registration has no filesystem placement policy");
    case "hardlink":
      return {
        policy: { preferHardlink: true, allowReflink: true, allowMove: false },
        preserveSource: true,
      };
    case "copy":
      return {
        policy: { preferHardlink: false, allowReflink: false, allowMove: false },
        preserveSource: true,
      };
    case "move":
      return {
        policy: { preferHardlink: false, allowReflink: false, allowMove: true },
        preserveSource: false,
      };
  }
}

/** Dry-run preview — never touches disk. */
export function buildPlan(mappings: WorkbenchMapping[]): WorkbenchPlan {
  const items = mappings.map((m): WorkbenchPlanItem => {
    const warnings: string[] = [];
    if(m.strategy==="register") return {filePath:m.filePath,targetPath:m.targetPath,strategy:"register",ops:["register existing file (no media bytes changed)"],storageDeltaBytes:0,preserveSource:true,warnings:[]};
    let strategy = m.strategy;
    if (m.preserveSource && strategy === "move") {
      strategy = "hardlink";
      warnings.push("source must be preserved (owned by a torrent) — downgraded move → hardlink");
    }
    const ops = ["mkdir(target dir)"];
    if (strategy === "hardlink") ops.push("hardlink(source → target)");
    else if (strategy === "copy") ops.push("copy(source → target)");
    else ops.push("move(source → target)");
    const storageDeltaBytes = strategy === "copy" ? m.sizeBytes : 0;
    if (strategy === "copy")
      warnings.push(`copy duplicates ${m.sizeBytes} bytes (cross-device or preserve-source)`);
    return {
      filePath: m.filePath,
      targetPath: m.targetPath,
      strategy,
      ops,
      storageDeltaBytes,
      preserveSource: m.preserveSource,
      warnings,
    };
  });
  return {
    items,
    totalStorageDeltaBytes: items.reduce((a, b) => a + b.storageDeltaBytes, 0),
    createdAt: new Date().toISOString(),
  };
}

/**
 * Deterministic presentation hash for an ephemeral dry-run. This is useful for recognising a changed
 * preview but is deliberately NOT execution authority: execution accepts only a server-persisted
 * immutable plan id, whose stronger hash includes captured filesystem identity. `createdAt` is
 * excluded so the preview hash remains stable for identical input.
 */
export function planHash(plan: WorkbenchPlan): string {
  const shape = plan.items.map((i) => ({
    filePath: i.filePath,
    targetPath: i.targetPath,
    strategy: i.strategy,
    preserveSource: i.preserveSource,
  }));
  return createHash("sha256").update(JSON.stringify(shape)).digest("hex");
}
