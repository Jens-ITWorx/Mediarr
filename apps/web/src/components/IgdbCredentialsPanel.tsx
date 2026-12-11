import { DirtyFormActions } from "./DirtyFormActions.js";
import { useRef, useState } from "react";
import { useSession } from "../auth.js";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { consumeSensitiveRequest } from "../lib/issued-token.js";
import { Button, TextInput } from "./ui/index.js";
import { t } from "../i18n/messages.js";

export function IgdbCredentialsPanel() {
  const qc = useQueryClient();
  const session = useSession();
  const isAdmin = session.data?.user.role === "admin";
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const provider = useQuery({
    queryKey: ["games", "metadata-status"],
    queryFn: () =>
      api<{ configured: boolean; encryptionAvailable: boolean }>("/games/metadata/status"),
  });
  const pendingSave = useRef<{ clientId: string; clientSecret: string } | null>(null);
  const credentials = useMutation({
    mutationFn: () =>
      consumeSensitiveRequest(pendingSave, (payload) =>
        api("/games/metadata/credentials", {
          method: "PUT",
          body: JSON.stringify(payload),
        })
      ),
    onSuccess: () => {
      setClientId("");
      setClientSecret("");
      void qc.invalidateQueries({ queryKey: ["games", "metadata-status"] });
    },
  });
  return (
    <section
      id="igdb-credentials"
      aria-labelledby="igdb-title"
      className="rounded-panel border border-rule bg-raised p-3 text-meta text-ink-2"
    >
      <h2 id="igdb-title" className="font-medium">{t("igdbCredentialsPanel.igdbGameCovers", { value: provider.isPending
          ? t("residual.checking_credentials_69f03f")
          : provider.isError
            ? t("residual.status_unavailable_7eb5af")
            : provider.data?.configured
              ? t("residual.credentials_saved_9ba4bd")
              : t("residual.setup_required_1a367c") })}
      </h2>
      {provider.data && !provider.data.configured && (
        // ST068: what is lost while IGDB has no credentials
        <p className="mt-2 text-meta text-warning">{t("metadataMissing.igdb")}</p>
      )}
      <p className="mt-2">{t("igdbCredentialsPanel.saveYourTwitchDeveloperApplication")}</p>
      {provider.isError && (
        <Button onClick={() => void provider.refetch()}>{t("igdbCredentialsPanel.retryProviderStatus")}</Button>
      )}
      {isAdmin ? (
        <form
          className="mt-3 grid max-w-lg gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (
              !credentials.isPending &&
              provider.data?.encryptionAvailable &&
              clientId.trim() &&
              clientSecret.trim()
            ) {
              pendingSave.current = {
                clientId: clientId.trim(),
                clientSecret: clientSecret.trim(),
              };
              setClientId("");
              setClientSecret("");
              credentials.mutate();
            }
          }}
        >
          <label>{t("igdbCredentialsPanel.clientId")}<TextInput
              value={clientId}
              onChange={(event) => setClientId(event.target.value)}
              autoComplete="off"
              required
              maxLength={200}
              disabled={credentials.isPending}
            />
          </label>
          <label>{t("igdbCredentialsPanel.clientSecret")}<TextInput
              value={clientSecret}
              onChange={(event) => setClientSecret(event.target.value)}
              type="password"
              autoComplete="new-password"
              required
              maxLength={512}
              disabled={credentials.isPending}
            />
          </label>
          <DirtyFormActions dirty={!!clientId || !!clientSecret} busy={credentials.isPending} label="IGDB" onCancel={() => { setClientId(""); setClientSecret(""); credentials.reset(); }} className="flex flex-wrap gap-2"><Button
            type="submit"
            disabled={
              !clientId.trim() ||
              !clientSecret.trim() ||
              credentials.isPending ||
              !provider.data?.encryptionAvailable
            }
          >
            {credentials.isPending ? t("igdbCredentialsPanel.saving") : t("igdbCredentialsPanel.saveIgdbCredentials")}
          </Button></DirtyFormActions>
          {provider.data && !provider.data.encryptionAvailable && (
            <p role="alert">{t("igdbCredentialsPanel.credentialEncryptionIsUnavailableOn")}</p>
          )}
        </form>
      ) : (
        <p className="mt-2">{t("igdbCredentialsPanel.anAdministratorMustConfigureThe")}</p>
      )}
      {credentials.isError && (
        <p role="alert" className="mt-2 text-danger">
          {credentials.error.message}
        </p>
      )}
      {credentials.isSuccess && (
        <p role="status" className="mt-2">{t("igdbCredentialsPanel.credentialsSavedSecurelyOpenA")}</p>
      )}
      <a
        className="mt-2 inline-block text-accent underline"
        href="https://api-docs.igdb.com/#getting-started"
        target="_blank"
        rel="noreferrer"
      >{t("igdbCredentialsPanel.twitchIgdbApplicationSetup")}</a>
    </section>
  );
}
