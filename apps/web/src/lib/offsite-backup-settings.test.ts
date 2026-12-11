import { expect, it } from "vitest";
import { offsiteDraft, offsiteNeedsCredentials, offsitePayload, readOffsiteSettings } from "./offsite-backup-settings.js";
const view = { source: "interface" as const, editable: true, keyAvailable: true, unavailable: false, credentialsPresent: true, settings: { enabled: true, endpoint: "https://s3.example", bucket: "backups", region: "us-east-1", prefix: "mediarr/", addressing: "path" as const, allowHttp: false } };
it("keeps saved credentials out of browser drafts and omits blank replacement fields", () => {
  const parsed = readOffsiteSettings({ ...view, passphrase: "must-not-project", settings: { ...view.settings, secretAccessKey: "must-not-project" } })!;
  expect(JSON.stringify(parsed)).not.toContain("must-not-project");
  const draft = offsiteDraft(parsed);
  expect(offsitePayload(draft)).toEqual(view.settings);
  expect(offsiteNeedsCredentials(draft, parsed)).toBe(false);
});
it("requires complete repair credentials, while disabling an unreadable target needs none", () => {
  const broken = { ...view, unavailable: true }, draft = offsiteDraft(broken);
  expect(offsiteNeedsCredentials(draft, broken)).toBe(true);
  expect(offsiteNeedsCredentials({ ...draft, accessKeyId: "id", secretAccessKey: "secret", passphrase: "short" }, broken)).toBe(true);
  expect(offsiteNeedsCredentials({ ...draft, accessKeyId: "id", secretAccessKey: "secret", passphrase: "long-encryption-passphrase" }, broken)).toBe(false);
  const stopped = { ...draft, enabled: false, passphrase: "not-transported" };
  expect(offsiteNeedsCredentials(stopped, broken)).toBe(false);
  expect(offsitePayload(stopped)).not.toHaveProperty("passphrase");
  expect(readOffsiteSettings({ ...view, editable: undefined })).toBeNull();
  expect(readOffsiteSettings({ ...view, settings: { ...view.settings, enabled: "true" } })).toBeNull();
});
