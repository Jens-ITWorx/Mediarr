import { describe, expect, it } from "vitest";
import { testDialects } from "@mediarr/database/testing";
import { Outbox } from "./outbox.js";

const dialects = await testDialects();

describe.each(dialects)("outbox delivery history [$name]", ({ create }) => {
  it("lists deliveries without payloads, retries dead letters and resends as new rows", async () => {
    const { handle, cleanup } = await create();
    const outbox = new Outbox(handle.db, { backoffBaseMs: 1 });
    try {
      let down = true;
      outbox.registerDeliverer("webhook", async () => {
        if (down) throw new Error("endpoint https://u:HISTORY_SECRET@hooks.invalid down");
      });
      const dead = await outbox.enqueue(
        "webhook",
        { title: "Grabbed The Matrix", url: "https://u:HISTORY_SECRET@hooks.invalid" },
        { maxAttempts: 1 }
      );
      await outbox.dispatchOnce();
      const [listed] = await outbox.list({ status: "dead" });
      expect(listed).toMatchObject({ id: dead, status: "dead", summary: "Grabbed The Matrix" });
      expect(JSON.stringify(listed)).not.toContain("HISTORY_SECRET");
      expect(listed).not.toHaveProperty("payload");

      // Retry moves only a dead row back to pending with a fresh budget.
      expect(await outbox.retryDead(dead)).toBe("retried");
      expect(await outbox.retryDead(dead)).toBe("not_dead");
      down = false;
      await outbox.dispatchOnce();
      expect((await outbox.get(dead))!.status).toBe("delivered");

      // Resend creates a new pending delivery; the delivered history row is untouched.
      const again = await outbox.resend(dead);
      expect(again).not.toBe(dead);
      expect((await outbox.get(again!))!.status).toBe("pending");
      expect((await outbox.get(dead))!.status).toBe("delivered");
      const pending = await outbox.enqueue("webhook", { title: "Pending" });
      expect(await outbox.resend(pending)).toBeNull();
      expect((await outbox.list({ kind: "webhook" })).length).toBe(3);

      // A dead letter superseded by a newer delivery of the same incident is never retried.
      down = true;
      const old = await outbox.enqueue(
        "webhook",
        { title: "Incident" },
        { dedupeKey: "incident:x", maxAttempts: 1 }
      );
      await outbox.dispatchOnce();
      down = false;
      await outbox.enqueue("webhook", { title: "Incident" }, { dedupeKey: "incident:x" });
      expect(await outbox.retryDead(old)).toBe("superseded");
    } finally {
      await cleanup();
    }
  });
});
