import { expect, it } from "vitest";
import { clientSpeedModePayload, readClientSpeedMode } from "./client-speed-mode.js";
const now = Date.parse("2026-11-16T10:00:00Z"), token = "11111111-2222-4333-8444-555555555555";
const preview = { supported: true, enabled: false, downloadBytesPerSecond: 0, uploadBytesPerSecond: null, observedAt: new Date(now).toISOString(), expiresAt: new Date(now + 60_000).toISOString(), previewToken: token };
it("distinguishes unsupported, native unlimited and unknown rates, and rejects expired or malformed reads", () => {
  expect(readClientSpeedMode({ supported: false }, now)).toEqual({ supported: false });
  const view = readClientSpeedMode(preview, now);
  expect(view?.supported && view.downloadBytesPerSecond).toBe(0);
  expect(view?.supported && view.uploadBytesPerSecond).toBeNull();
  expect(readClientSpeedMode(preview, now + 60_000)).toBeNull();
  expect(readClientSpeedMode({ ...preview, downloadBytesPerSecond: -1 }, now)).toBeNull();
  expect(readClientSpeedMode({ ...preview, enabled: "false" }, now)).toBeNull();
  expect(readClientSpeedMode({ ...preview, expiresAt: new Date(now + 600_000).toISOString() }, now)).toBeNull();
});
it("sets an explicit boolean from one unexpired receipt, never a blind toggle or unknown retry", () => {
  expect(clientSpeedModePayload(token, false, preview.expiresAt, now)).toEqual({ previewToken: token, enabled: false });
  expect(clientSpeedModePayload(token, true, preview.expiresAt, now)?.enabled).toBe(true);
  expect(clientSpeedModePayload(null, true, preview.expiresAt, now)).toBeNull();
  expect(clientSpeedModePayload(token, true, preview.expiresAt, now + 60_000)).toBeNull();
});
