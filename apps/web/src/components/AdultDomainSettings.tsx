import { DirtyFormActions } from "./DirtyFormActions.js";
import { Button } from "./ui/index.js";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { t } from "../i18n/messages.js";

interface AdultSettings {
  enabled: boolean;
  stashdb: { configured: boolean; source: "store" | "env" | null };
}

/**
 * Enable switch of the optional adult domain (TODO 258/259). Rendered only for an administrator
 * who holds the adult permission; everyone else never sees that the domain exists.
 */
export function AdultDomainSettings() {
  const session = useSession();
  const qc = useQueryClient();
  const permitted =
    session.data?.user.role === "admin" && session.data.user.permissions?.includes("adult") === true;
  const settings = useQuery({
    queryKey: ["adult", "settings"],
    enabled: permitted,
    retry: false,
    queryFn: () => api<AdultSettings>("/adult/settings"),
  });
  const [key, setKey] = useState("");
  const toggle = useMutation({
    mutationFn: (body: { enabled?: boolean; stashdbApiKey?: string }) =>
      api<AdultSettings>("/adult/settings", {
        method: "PUT",
        body: JSON.stringify(body),
      }),
    onSuccess: (next) => {
      qc.setQueryData(["adult", "settings"], next);
      setKey("");
      void qc.invalidateQueries({ queryKey: ["session"] });
    },
  });
  const test = useMutation({
    mutationFn: () =>
      api<{ ok: true; account: string }>("/adult/settings/stashdb-test", { method: "POST" }),
  });
  if (!permitted) return null;
  return (
    <section aria-label={t("adultDomainSettings.adultDomain")} className="mt-5 border-t border-rule pt-4 text-ui">
      <h3 className="font-semibold">{t("adultDomainSettings.adultDomain")}</h3>
      <p className="mt-1 text-ink-3">{t("adultDomainSettings.optionalAndOffByDefault")}</p>
      {settings.isError && (
        <p role="alert" className="mt-2 text-danger">
          {settings.error.message}
        </p>
      )}
      {settings.data && (
        <label className="mt-2 flex min-h-11 items-center gap-2 md:min-h-0">
          <input
            type="checkbox"
            checked={settings.data.enabled}
            disabled={toggle.isPending}
            onChange={(event) => toggle.mutate({ enabled: event.target.checked })}
          />{t("adultDomainSettings.enableTheAdultDomain")}</label>
      )}
      {settings.data && (
        <form
          className="mt-3 flex flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (key.trim()) toggle.mutate({ stashdbApiKey: key.trim() });
          }}
        >
          <label className="flex flex-col gap-1">
            <span>{t("adultDomainSettings.stashdbApiKey")}
              <span className="text-ink-3">
                ({settings.data.stashdb.configured ? t("adultDomainSettings.setFrom", { source: settings.data.stashdb.source }) : t("adultDomainSettings.notSet")})
              </span>
            </span>
            <input
              type="password"
              autoComplete="off"
              value={key}
              maxLength={500}
              onChange={(event) => setKey(event.target.value)}
              className="min-h-11 w-64 rounded-control border border-rule bg-canvas px-2 md:min-h-8"
            />
          </label>
          <DirtyFormActions dirty={key.length > 0} revision={key} busy={toggle.isPending} label={t("adultDomainSettings.adultDomain")} onCancel={() => { setKey(""); toggle.reset(); }} className="flex flex-wrap gap-2">          <Button
            type="submit"
            disabled={!key.trim() || toggle.isPending}
            className="min-h-11 rounded-control border border-rule px-3 md:min-h-8"
          >{t("adultDomainSettings.saveKey")}</Button></DirtyFormActions>
          {settings.data.stashdb.configured && (
            <>
              <button
                type="button"
                disabled={test.isPending}
                onClick={() => test.mutate()}
                className="min-h-11 rounded-control border border-rule px-3 md:min-h-8"
              >{t("adultDomainSettings.testKey")}</button>
              {settings.data.stashdb.source === "store" && (
                <button
                  type="button"
                  disabled={toggle.isPending}
                  onClick={() => toggle.mutate({ stashdbApiKey: "" })}
                  className="min-h-11 rounded-control px-3 text-ink-2 md:min-h-8"
                >{t("adultDomainSettings.removeKey")}</button>
              )}
            </>
          )}
          {test.data && (
            <p role="status" className="basis-full text-success">{t("adultDomainSettings.stashdbAcceptedTheKeyAccount", { account: test.data.account })}</p>
          )}
          {test.isError && (
            <p role="alert" className="basis-full text-danger">
              {test.error.message}
            </p>
          )}
        </form>
      )}
      {toggle.isError && (
        <p role="alert" className="mt-2 text-danger">
          {toggle.error.message}
        </p>
      )}
    </section>
  );
}
