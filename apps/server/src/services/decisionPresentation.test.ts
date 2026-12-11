import { describe, expect, it, vi } from "vitest";
import { successMessage, type SuccessMessageKey } from "@mediarr/contracts/success-messages";
import type { Db } from "@mediarr/database";
import { MutationGuard, RuntimeModeService } from "./operations.js";

describe("mutation decision presentation", () => {
  it.each(["normal", "paused", "maintenance", "safe", "drain"] as const)("describes real %s decisions without changing their raw reason", async (mode) => {
    const modes = new RuntimeModeService({} as Db);
    vi.spyOn(modes, "get").mockResolvedValue(mode);
    for (const observe of [false, true]) {
      const guard = new MutationGuard(modes, async () => observe);
      for (const risk of ["read", "acquire", "schedule", "destructive", "mutate", "maintenance"] as const) {
        const decision = await guard.authorize("fixture.operation", risk);
        expect(decision.mode).toBe(mode);
        expect(decision.reasonMessage).toBeDefined();
        expect(successMessage(decision.reasonMessage!.key as SuccessMessageKey).message).toBe(decision.reason);
        if (observe && risk !== "read") {
          expect(decision.allowed).toBe(false);
          expect(decision.reasonMessage?.key).toBe("successMessage.guard.observe");
        }
      }
    }
  });
});
