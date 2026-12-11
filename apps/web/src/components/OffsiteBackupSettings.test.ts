import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it } from "vitest";
import { OffsiteBackupSettings } from "./OffsiteBackupSettings.js";
import { readOffsiteSettings, type OffsiteSettingsView } from "../lib/offsite-backup-settings.js";
const data: OffsiteSettingsView = { source: "interface", editable: true, keyAvailable: true, unavailable: false, credentialsPresent: true, settings: { enabled: true, endpoint: "https://s3.example", bucket: "backup-bucket", region: "us-east-1", prefix: "mediarr/", addressing: "path", allowHttp: false } };
function view(value: OffsiteSettingsView, error = false, role = "admin") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(["session"], { user: { id: "actor", role }, features: { adult: false } });
  client.setQueryData(["operations-observe"], { observe: false });
  const key = ["offsite-backup-settings", "actor", false, "admin"];
  client.setQueryData(key, value);
  if (error) client.getQueryCache().find({ queryKey: key })!.setState({ status: "error", error: new Error("must-not-echo-credential") });
  try { return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(OffsiteBackupSettings, { disabled: false }))); }
  finally { client.clear(); }
}
it("explains deployment ownership or missing master key without editable credentials", () => {
  const environment = view(readOffsiteSettings({ ...data, source: "environment" })!);
  expect(environment).toContain("read-only here");
  expect(environment).toContain('<fieldset disabled=""');
  expect(environment).not.toContain('type="password"');
  const noKey = view(readOffsiteSettings({ ...data, keyAvailable: false })!);
  expect(noKey).toContain("encryption key is unavailable");
  expect(noKey).toContain('<fieldset disabled=""');
});
it("offers explicit repair and disable controls while unknown cached reads stay closed", () => {
  const broken = view({ ...data, unavailable: true });
  expect(broken).toContain("saved offsite target is unavailable");
  expect(broken).toContain("Disable unavailable target");
  expect(broken).toContain("old and new encryption passphrases outside Mediarr");
  expect(broken).not.toContain("Saved target enabled");
  expect(broken.match(/type="password"/g)).toHaveLength(3);
  const refused = view(data, true);
  expect(refused).not.toContain("backup-bucket");
  expect(refused).not.toContain("must-not-echo-credential");
  expect(refused).not.toContain('type="password"');
  expect(view(data, false, "user")).toBe("");
});
