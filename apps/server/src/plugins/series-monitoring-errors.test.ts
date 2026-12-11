import Fastify from "fastify";
import { expect, it } from "vitest";
import { SeriesSlotMonitoringError, PolicyWriteConflict } from "@mediarr/domain";
import { englishSuccessMessages } from "@mediarr/contracts/success-messages";
import { nlSuccessMessages } from "../../../web/src/i18n/success-nl.js";
import { registerErrorHandling } from "./errors.js";

const cases = [
  ["owner-unavailable", "successMessage.seriesMonitoring.ownerUnavailable"],
  ["slot-unavailable", "successMessage.seriesMonitoring.slotUnavailable"],
  ["revision-changed", "successMessage.seriesMonitoring.revisionChanged"],
  ["revision-exhausted", "successMessage.seriesMonitoring.revisionExhausted"],
] as const;
it.each(cases)(
  "maps typed Series monitoring %s to explicit EN/NL presentation",
  async (reason, key) => {
    const app = Fastify();
    registerErrorHandling(app, { spaFallback: false });
    app.get("/typed", () => {
      throw new SeriesSlotMonitoringError(reason);
    });
    try {
      const response = await app.inject("/typed"),
        body = response.json();
      expect(response.statusCode).toBe(409);
      expect(body.message).toBe(new SeriesSlotMonitoringError(reason).message);
      expect(body.details).toEqual({ reasonCode: reason });
      expect(body.displayMessage).toEqual({ key, params: {} });
      expect(englishSuccessMessages[key]).toBe(body.message);
      expect(nlSuccessMessages[key]).toBeTruthy();
      expect(nlSuccessMessages[key]).not.toBe(body.message);
    } finally {
      await app.close();
    }
  }
);
it("uses class and reasonCode rather than reverse-matching English, retaining raw diagnostics", async () => {
  const app = Fastify();
  registerErrorHandling(app, { spaFallback: false });
  app.get("/plain", () => {
    throw new PolicyWriteConflict("Series monitoring revision changed");
  });
  app.get("/typed", () => {
    const error = new SeriesSlotMonitoringError("revision-changed");
    error.message = "Opaque diagnostic retained verbatim";
    throw error;
  });
  try {
    expect((await app.inject("/plain")).json().displayMessage).toBeUndefined();
    const typed = (await app.inject("/typed")).json();
    expect(typed.message).toBe("Opaque diagnostic retained verbatim");
    expect(typed.displayMessage.key).toBe("successMessage.seriesMonitoring.revisionChanged");
    expect(typed.details).toEqual({ reasonCode: "revision-changed" });
  } finally {
    await app.close();
  }
});
