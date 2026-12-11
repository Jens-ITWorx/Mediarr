import { useSettingsPanelState, useSettingsWrite } from "./SettingsPanelProtection.js";
import { DirtyFormActions } from "./DirtyFormActions.js";
import { useState, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Button, FormField, TextInput, SecretInput } from "./ui/index.js";
import { t } from "../i18n/messages.js";

/** Credential repair stays available while Observe suppresses acquisition and media changes. */
export function DownloadClientCredentials({
  client,
}: {
  client: { id: string; name: string; kind: string; username: string | null };
}) {
  const write = useSettingsWrite(`client:${client.id}`);
  const [username, setUsername] = useState(client.username ?? "");
  const [password, setPassword] = useState("");
  const [apiKey, setApiKey] = useState("");
  const queryClient = useQueryClient();
  const usesApiKey = client.kind === "sabnzbd" || client.kind.startsWith("aria2");
  const usesPassword = ["qbittorrent", "transmission", "deluge", "nzbget", "flood"].includes(
    client.kind
  );
  const prefix = `credentials-${client.id}`;
  const changed = username !== (client.username ?? "") || password.length > 0 || apiKey.length > 0;
  const save = useMutation({
    mutationFn: () =>
      write.request(`/download-clients/${client.id}/credentials`, {
        method: "POST",
        body: JSON.stringify({
          ...(username !== (client.username ?? "") ? { username: username.trim() || null } : {}),
          ...(password ? { password } : {}),
          ...(apiKey ? { apiKey } : {}),
        }),
      }, (value): value is { updated: true } => !!value && typeof value === "object" && "updated" in value && value.updated === true),
    onSuccess: async () => {
      setPassword("");
      setApiKey("");
      await queryClient.invalidateQueries({ queryKey: ["download-clients"] });
    },
  });
  useSettingsPanelState(`client:${client.id}`, { dirty: changed });
  if (!usesPassword && !usesApiKey)
    return (
      <p className="text-ui text-ink-2">{t("downloadClientCredentials.thisClientHasNoConnection")}</p>
    );
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (changed && !save.isPending && !write.pending && !write.uncertain && write.readReady) save.mutate();
  };
  return (
    <form onSubmit={submit} className="space-y-4" aria-label={t("downloadClientCredentials.credentialsFor", { name: client.name })}>
      <fieldset disabled={save.isPending || write.pending || write.uncertain} className="space-y-4">
      <p className="text-ui text-ink-2">{t("downloadClientCredentials.enterTheExistingPasswordOr")}</p>
      <div className="grid gap-4 sm:grid-cols-2">
        {usesPassword && client.kind !== "deluge" ? (
          <FormField label={t("downloadClientCredentials.username")} htmlFor={`${prefix}-username`}>
            <TextInput
              id={`${prefix}-username`}
              autoFocus
              autoComplete="off"
              maxLength={256}
              value={username}
              onChange={(event) => setUsername(event.target.value)}
            />
          </FormField>
        ) : null}
        {usesPassword ? (
          <FormField label={t("downloadClientCredentials.existingConnectionPassword")} htmlFor={`${prefix}-password`}>
            <SecretInput
              id={`${prefix}-password`}
              autoFocus={client.kind === "deluge"}
              autoComplete="off"
              maxLength={4096}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
          </FormField>
        ) : null}
        {usesApiKey ? (
          <FormField label={t("downloadClientCredentials.existingApiKey")} htmlFor={`${prefix}-key`}>
            <SecretInput
              id={`${prefix}-key`}
              autoFocus
              autoComplete="off"
              maxLength={4096}
              value={apiKey}
              onChange={(event) => setApiKey(event.target.value)}
            />
          </FormField>
        ) : null}
      </div>
      {save.isError ? (
        <p role="alert" className="text-ui text-danger">
          {save.error.message}
        </p>
      ) : null}
      {save.isSuccess ? (
        <p role="status" className="text-ui text-ink-2">{t("downloadClientCredentials.credentialsSaved")}
          <Link to="/downloads" className="underline">{t("downloadClientCredentials.checkDownloads")}</Link>{t("downloadClientCredentials.forTheNextConnectionObservation")}</p>
      ) : null}
      <DirtyFormActions dirty={changed} busy={save.isPending || write.pending || write.uncertain} label={client.name} onCancel={() => { setUsername(client.username ?? ""); setPassword(""); setApiKey(""); save.reset(); }} className="flex flex-wrap gap-2"><Button type="submit" disabled={!changed || save.isPending || write.pending || write.uncertain || !write.readReady}>
        {save.isPending ? t("downloadClientCredentials.savingCredentials") : t("downloadClientCredentials.saveChanges")}
      </Button></DirtyFormActions>
      </fieldset>
    </form>
  );
}
