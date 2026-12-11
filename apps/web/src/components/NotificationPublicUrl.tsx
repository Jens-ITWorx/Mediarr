import { useEffect, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { t } from "../i18n/messages.js";
import { api, ApiRequestError } from "../lib/api.js";
import { Button, FormField, TextInput } from "./ui/index.js";

interface PublicUrlState {
  value: string | null;
  deploymentPublicUrl: string | null;
}

/**
 * ST124: the address links in messages point at. Empty means "not set": then the deployment's own
 * public address is used if there is one, otherwise messages carry no link. It changes nothing
 * about sign-in or what Mediarr exposes.
 */
export function NotificationPublicUrl({ disabled, disabledReason }: { disabled: boolean; disabledReason: string }) {
  const qc = useQueryClient();
  const query = useQuery({
    queryKey: ["notification-public-url"],
    queryFn: () => api<PublicUrlState>("/notifications/public-url"),
  });
  const [draft, setDraft] = useState("");
  useEffect(() => {
    if (query.data) setDraft(query.data.value ?? "");
  }, [query.data]);
  const save = useMutation({
    mutationFn: (value: string | null) =>
      api<PublicUrlState>("/notifications/public-url", { method: "PUT", body: JSON.stringify({ value }) }),
    onSuccess: (data) => {
      qc.setQueryData(["notification-public-url"], data);
      void qc.invalidateQueries({ queryKey: ["notification-preview"] });
    },
  });
  if (!query.data) return null;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    save.mutate(draft.trim() === "" ? null : draft.trim());
  };
  const dirty = draft.trim() !== (query.data.value ?? "");
  const invalid = save.error instanceof ApiRequestError && save.error.status === 400;
  return (
    <form onSubmit={submit} className="space-y-2">
      <FormField
        label={t("st124.label")}
        htmlFor="notification-public-url"
        hint={
          query.data.deploymentPublicUrl
            ? t("st124.hintDeployment", { url: query.data.deploymentPublicUrl })
            : t("st124.hintEmpty")
        }
        error={invalid ? t("st124.invalid") : null}
      >
        <TextInput
          id="notification-public-url"
          type="url"
          inputMode="url"
          placeholder="https://mediarr.example.org"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          disabled={disabled}
        />
      </FormField>
      <Button type="submit" disabled={disabled || !dirty || save.isPending}>
        {t("st124.save")}
      </Button>
      {disabled && disabledReason && <p className="text-meta text-ink-3">{disabledReason}</p>}
      {save.isError && !invalid && <p role="alert" className="text-meta text-danger">{t("st124.failed")}</p>}
    </form>
  );
}
