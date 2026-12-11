import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { Button, SelectInput } from "./ui/index.js";

const endpoint = "/migration/registration-roots";
const domainNames = { music: "nav.music", book: "nav.books", audiobook: "nav.audiobooks" } as const;
type Domain = keyof typeof domainNames;
interface Review { domain: Domain; path: string; registeredId: string | null; revision: string }
interface Applied extends Review { created: boolean; backup: string | null }

export function MigrationRegistrationRoots() {
  const [domain, setDomain] = useState<Domain>("music");
  const observe = useObserveMode();
  const canApply = observe.observing && (observe.data?.takeoverMode ?? "observe") === "observe";
  const queryClient = useQueryClient();
  const preview = useMutation({ mutationFn: (selected: Domain) => api<Review>(`${endpoint}?domain=${selected}`) });
  const apply = useMutation({
    mutationFn: ({ domain, revision }: Pick<Review, "domain" | "revision">) => api<Applied>(endpoint, {
      method: "POST", body: JSON.stringify({ domain, revision }),
    }),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["root-folders"] }),
        queryClient.invalidateQueries({ queryKey: ["migration-takeover-resources"] }),
      ]);
    },
  });
  const busy = preview.isPending || apply.isPending;
  const reviewed = preview.data?.domain === domain ? preview.data : null;
  const result = apply.data?.domain === domain ? apply.data : null;

  return (
    <details className="my-4 space-y-3 rounded-control border border-rule p-3 text-ui">
      <summary className="cursor-pointer font-medium">{t("migrationPage.registrationRootsTitle")}</summary>
      <p className="text-ink-2">{t("migrationPage.registrationRootsHint")}</p>
      <div className="flex flex-wrap items-end gap-2">
        <label className="grid gap-1">
          {t("migrationPage.registrationRootsLibrary")}
          <SelectInput value={domain} disabled={busy} onChange={(event) => {
            setDomain(event.currentTarget.value as Domain);
            preview.reset();
            apply.reset();
          }}>
            {Object.entries(domainNames).map(([key, name]) => <option key={key} value={key}>{t(name)}</option>)}
          </SelectInput>
        </label>
        <Button disabled={busy} onClick={() => { apply.reset(); preview.mutate(domain); }}>
          {t("migrationPage.registrationRootsReview")}
        </Button>
      </div>
      {reviewed && (
        <div className="space-y-2">
          <code className="block break-all">{reviewed.path}</code>
          {result?.backup ? (
            <p role="status">{t("migrationPage.registrationRootsApplied", { backup: result.backup })}</p>
          ) : (result?.registeredId ?? reviewed.registeredId) ? (
            <p role="status">{t("migrationPage.registrationRootsPresent")}</p>
          ) : (
            <>
              {!canApply && <p>{t("migrationPage.registrationRootsObserve")}</p>}
              <Button disabled={busy || !canApply || apply.isError} onClick={() => apply.mutate(reviewed)}>
                {t("migrationPage.registrationRootsApply")}
              </Button>
            </>
          )}
        </div>
      )}
      {(preview.error || apply.error) && <p role="alert" className="text-danger">{(preview.error ?? apply.error)?.message}</p>}
    </details>
  );
}
