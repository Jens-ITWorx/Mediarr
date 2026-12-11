export interface OffsiteSettings {
  enabled: boolean; endpoint: string; bucket: string; region: string; prefix: string;
  addressing: "path" | "virtual"; allowHttp: boolean;
}
export interface OffsiteSettingsView {
  source: "environment" | "interface"; editable: boolean; keyAvailable: boolean;
  unavailable: boolean; credentialsPresent: boolean; settings: OffsiteSettings;
}
export type OffsiteSettingsDraft = OffsiteSettings & { accessKeyId: string; secretAccessKey: string; passphrase: string };
const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
export function readOffsiteSettings(value: unknown): OffsiteSettingsView | null {
  if (!record(value) || !["environment", "interface"].includes(String(value.source)) || !record(value.settings)) return null;
  const settings = value.settings;
  if (![value.editable, value.keyAvailable, value.unavailable, value.credentialsPresent, settings.enabled, settings.allowHttp].every(item => typeof item === "boolean") ||
    ![settings.endpoint, settings.bucket, settings.region, settings.prefix].every(item => typeof item === "string") || !["path", "virtual"].includes(String(settings.addressing))) return null;
  // Explicitly project public fields: unknown server fields can never become browser credentials.
  return { source: value.source === "environment" ? "environment" : "interface", editable: value.source === "interface" && value.editable === true && value.keyAvailable === true, keyAvailable: value.keyAvailable === true,
    unavailable: value.unavailable === true, credentialsPresent: value.credentialsPresent === true,
    settings: { enabled: settings.enabled === true, endpoint: String(settings.endpoint), bucket: String(settings.bucket), region: String(settings.region), prefix: String(settings.prefix), addressing: settings.addressing === "virtual" ? "virtual" : "path", allowHttp: settings.allowHttp === true } };
}
export const offsiteDraft = (view: OffsiteSettingsView): OffsiteSettingsDraft => ({ ...view.settings, accessKeyId: "", secretAccessKey: "", passphrase: "" });
export function offsitePayload(draft: OffsiteSettingsDraft) {
  const { accessKeyId, secretAccessKey, passphrase, ...publicFields } = draft;
  return { ...publicFields, ...(draft.enabled && accessKeyId ? { accessKeyId } : {}), ...(draft.enabled && secretAccessKey ? { secretAccessKey } : {}), ...(draft.enabled && passphrase ? { passphrase } : {}) };
}
export function offsiteNeedsCredentials(draft: OffsiteSettingsDraft, view: OffsiteSettingsView) {
  if (!draft.enabled) return false;
  const supplied = [draft.accessKeyId, draft.secretAccessKey, draft.passphrase].filter(Boolean).length;
  return (view.unavailable || !view.credentialsPresent) && supplied !== 3 || supplied > 0 && supplied < 3 || supplied === 3 && draft.passphrase.length < 16;
}
