import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { t } from "../i18n/messages.js";
import { FormField, SecretInput, SelectInput, TextInput, Toggle } from "./ui/index.js";

/** One setting a definition asks for; a stored secret is reported, never returned. */
export interface DefinitionSetting {
  name: string;
  type: "text" | "password" | "checkbox" | "select" | "multi-select";
  label: string;
  options: Record<string, string> | null;
  default: string | null;
  stored: boolean;
  value: string | null;
}

export interface DefinitionSettingsAnswer {
  links: string[];
  login: "post" | "cookie" | "get" | "form" | "oneurl" | null;
  /** the fields an account prepared on the server would fill in; their values stay there */
  prepared: string[];
  settings: DefinitionSetting[];
}

/**
 * The fields an indexer definition declares itself: the account to sign in with, sort order and
 * other choices of that site. Only what the operator changes is sent; everything else stays.
 */
export function IndexerDefinitionSettings({
  idPrefix,
  definitionId,
  indexerId,
  values,
  onChange,
  onPickUrl,
  usePrepared,
  onUsePrepared,
  disabled,
}: {
  idPrefix: string;
  definitionId: string;
  indexerId?: string | undefined;
  /** the changes made so far, by setting name */
  values: Readonly<Record<string, string>>;
  /** `secret` marks a value that must never be shown again, also not in the change review */
  onChange: (name: string, value: string, secret: boolean) => void;
  onPickUrl: (url: string) => void;
  usePrepared: boolean;
  onUsePrepared: (use: boolean) => void;
  disabled: boolean;
}) {
  const answer = useQuery({
    queryKey: ["indexer-definition-settings", definitionId, indexerId ?? null],
    queryFn: () =>
      api<DefinitionSettingsAnswer>(
        `/indexers/definitions/${encodeURIComponent(definitionId)}/settings${indexerId ? `?indexerId=${encodeURIComponent(indexerId)}` : ""}`
      ),
    enabled: definitionId !== "",
    retry: false,
  });
  if (definitionId === "") return null;
  if (answer.isError) return <p role="alert" className="text-meta text-danger">{t("indexerDefinitionSettings.missing")}</p>;
  if (!answer.data) return null;
  const { settings, links, prepared } = answer.data;
  if (settings.length === 0 && links.length < 2) return null;

  return (
    <fieldset className="grid gap-3 rounded-panel border border-rule p-4">
      <legend className="px-1 text-meta text-ink-2">{t("indexerDefinitionSettings.title")}</legend>
      {links.length > 1 && (
        <FormField label={t("indexerDefinitionSettings.address")} htmlFor={`${idPrefix}-site`} hint={t("indexerDefinitionSettings.addressHint")}>
          <SelectInput id={`${idPrefix}-site`} value="" onChange={(event) => event.target.value && onPickUrl(event.target.value)} disabled={disabled}>
            <option value="">{t("indexerDefinitionSettings.addressKeep")}</option>
            {links.map((link) => <option key={link} value={link}>{link}</option>)}
          </SelectInput>
        </FormField>
      )}
      {prepared.length > 0 && (
        <Toggle id={`${idPrefix}-prepared`} label={t("indexerDefinitionSettings.prepared", { fields: prepared.join(", ") })} checked={usePrepared} onChange={onUsePrepared} disabled={disabled} />
      )}
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {settings.map((setting) => {
          const id = `${idPrefix}-setting-${setting.name}`;
          const value = values[setting.name] ?? setting.value ?? setting.default ?? "";
          const change = (next: string) => onChange(setting.name, next, setting.type === "password");
          if (setting.type === "checkbox") {
            return (
              <div key={setting.name} className="flex items-end pb-1">
                <Toggle id={id} label={setting.label} checked={value === "true"} onChange={(on) => change(on ? "true" : "false")} disabled={disabled} />
              </div>
            );
          }
          if (setting.type === "password") {
            return (
              <FormField key={setting.name} label={setting.label} htmlFor={id} hint={setting.stored ? t("indexerDefinitionSettings.secretStored") : t("indexersPage.storedEncryptedAndNeverReturned")}>
                <SecretInput id={id} autoComplete="off" value={values[setting.name] ?? ""} onChange={(event) => change(event.target.value)} placeholder={setting.stored ? t("indexersPage.storedUnchanged") : ""} disabled={disabled} />
              </FormField>
            );
          }
          return (
            <FormField key={setting.name} label={setting.label} htmlFor={id}>
              {setting.type === "select" && setting.options ? (
                <SelectInput id={id} value={value} onChange={(event) => change(event.target.value)} disabled={disabled}>
                  {Object.entries(setting.options).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
                </SelectInput>
              ) : (
                <TextInput id={id} autoComplete="off" value={value} onChange={(event) => change(event.target.value)} disabled={disabled} />
              )}
            </FormField>
          );
        })}
      </div>
    </fieldset>
  );
}
