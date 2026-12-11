import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { MqttSensorFacts } from "./HomeAssistantMqttSettings.js";
import { formatBytes } from "../lib/format.js";
it("renders unavailable space as unknown and recorded zero counts without a live broker/HA claim", () => {
  const html = renderToStaticMarkup(
    createElement(MqttSensorFacts, {
      value: {
        sensors: { activeDownloads: 0, freeSpaceBytes: null, attention: 0, newTitlesToday: 1 },
        observedAt: "2026-11-16T12:00:00Z",
        freeSpacePolicy: "minimum-current-root",
        newTitlesDay: "UTC",
        stateExpirySeconds: 180,
      },
    })
  );
  expect(html).toContain("Unknown");
  expect(html).toContain(">0</dd>");
  expect(html).toContain("never a sum");
  expect(html).toContain("UTC registration day");
  expect(html).toContain("does not contact the broker");
  expect(html).not.toContain("Connected");
});
it("renders a measured full root as zero bytes instead of unknown", () => {
  const html = renderToStaticMarkup(
    createElement(MqttSensorFacts, {
      value: {
        sensors: { activeDownloads: 0, freeSpaceBytes: 0, attention: 0, newTitlesToday: 0 },
        observedAt: "2026-11-16T12:00:00Z",
        freeSpacePolicy: "minimum-current-root",
        newTitlesDay: "UTC",
        stateExpirySeconds: 180,
      },
    })
  );
  expect(html).toContain(formatBytes(0));
  expect(html).not.toContain(">Unknown</dd>");
});
