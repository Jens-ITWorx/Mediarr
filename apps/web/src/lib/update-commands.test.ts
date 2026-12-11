import { describe, expect, it } from "vitest";
import { rollbackAdvice, updateCommands } from "./update-commands.js";

describe("ST111 copyable update steps", () => {
  it("uses the exact published image reference", () => {
    expect(updateCommands("ghcr.io/example/mediarr:1.4.0")).toEqual({
      pull: "docker pull ghcr.io/example/mediarr:1.4.0",
      compose: "docker compose up -d",
      unraidRepository: "ghcr.io/example/mediarr:1.4.0",
    });
  });
  it("offers no commands without a published reference", () => {
    expect(updateCommands(null)).toBeNull();
    expect(updateCommands(undefined)).toBeNull();
  });
});

describe("ST112 the way back", () => {
  it("says whether going back needs the backup restored", () => {
    expect(rollbackAdvice({ previousVersion: "1.3.2", backupSchemaVersion: "0190" }, "0190")).toEqual({ kind: "sameSchema", previousVersion: "1.3.2" });
    expect(rollbackAdvice({ previousVersion: "1.3.2", backupSchemaVersion: "0190" }, "0210")).toEqual({ kind: "schemaChanged", previousVersion: "1.3.2" });
    expect(rollbackAdvice(null, "0210")).toEqual({ kind: "none" });
  });
});
