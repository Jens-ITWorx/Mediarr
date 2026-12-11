import { useRef, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { consumeSensitiveRequest } from "../lib/issued-token.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { Button } from "./ui/index.js";

type Connection = { url: string; apiKey: string; revision?: string };
type Preview = { revision: string; matched: number; changed: number };
type Applied = { changed: number; verified: number; rateLimitedProtocols: string[] };

export function ProwlarrCredentials() {
  const session = useSession();
  const isAdmin = session.data?.user.role === "admin";
  const observe = useObserveMode({ enabled: isAdmin });
  const qc = useQueryClient();
  const secret = useRef<Connection | null>(null);
  const submit = <T,>(action: "preview" | "apply") =>
    consumeSensitiveRequest(secret, (body) =>
      api<T>("/migration/prowlarr/credentials/" + action, { method: "POST", body: JSON.stringify(body) })
    );
  const preview = useMutation({ mutationFn: () => submit<Preview>("preview") });
  const apply = useMutation({
    mutationFn: () => submit<Applied>("apply"),
    onSuccess: () => {
      preview.reset();
      void qc.invalidateQueries({ queryKey: ["indexers"] });
    },
  });
  if (!isAdmin) return null;
  const busy = preview.isPending || apply.isPending;
  const reviewed = preview.data;
  const fieldClass = "w-64 max-w-full rounded-control border border-rule bg-interactive px-3 py-2 text-ui";
  function review(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !observe.observing || !isAdmin) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const url = String(data.get("url") ?? "").trim();
    const apiKey = String(data.get("apiKey") ?? "").trim();
    if (!url || !apiKey) return;
    const isApply = (event.nativeEvent as SubmitEvent).submitter?.getAttribute("value") === "apply";
    const revision = isApply && reviewed?.changed ? reviewed.revision : undefined;
    if (isApply && !revision) return;
    secret.current = { url, apiKey, ...(revision ? { revision } : {}) };
    const field = form.elements.namedItem("apiKey") as HTMLInputElement | null;
    if (field) field.value = "";
    apply.reset();
    if (isApply) apply.mutate();
    else {
      preview.reset();
      preview.mutate();
    }
  }
  return (
    <section className="mt-3 rounded-panel border border-rule p-3" aria-label={t("migration.prowlarrCredentials.title")}>
      <h3 className="font-medium">{t("migration.prowlarrCredentials.title")}</h3>
      {!observe.observing && <p className="mt-1 text-meta text-ink-3">{t("migration.prowlarrCredentials.observe")}</p>}
      <form className="mt-2 flex flex-wrap items-end gap-2" onSubmit={review}>
        <label className="grid min-w-0 gap-1 text-meta">
          {t("migrationPage.prowlarrUrl")}
          <input required name="url" type="url" placeholder="http://host:9696" disabled={busy} className={fieldClass}
            onChange={() => { preview.reset(); apply.reset(); }} />
        </label>
        <label className="grid min-w-0 gap-1 text-meta">
          {t("migrationPage.prowlarrApiKey")}
          <input required name="apiKey" type="password" autoComplete="off" disabled={busy} className={fieldClass} />
        </label>
        <Button type="submit" variant="secondary" disabled={busy || !observe.observing} aria-busy={preview.isPending}>
          {t("migration.prowlarrCredentials.preview")}
        </Button>
        {reviewed && reviewed.changed > 0 && (
          <Button type="submit" variant="primary" value="apply" disabled={busy || !observe.observing} aria-busy={apply.isPending}>
            {t("migration.prowlarrCredentials.apply")}
          </Button>
        )}
      </form>
      {reviewed && <p role="status" className="mt-2 text-meta text-ink-3">
        {t("migration.prowlarrCredentials.reviewed", { matched: reviewed.matched, changed: reviewed.changed })}
        {reviewed.changed > 0 && " " + t("migration.prowlarrCredentials.reenter")}
      </p>}
      {apply.data && <p role="status" className="mt-2 text-meta text-ink-3">
        {t("migration.prowlarrCredentials.applied", { changed: apply.data.changed, verified: apply.data.verified })}
        {apply.data.rateLimitedProtocols.length > 0 && " " + t("migration.prowlarrCredentials.rateLimited", {
          protocols: apply.data.rateLimitedProtocols.join(", "),
        })}
      </p>}
      {(preview.isError || apply.isError) && <p role="alert" className="mt-2 text-meta text-danger">
        {t("migration.prowlarrCredentials.failed")}
      </p>}
    </section>
  );
}
