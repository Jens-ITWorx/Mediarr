import { useRef, useState, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { consumeSensitiveRequest } from "../lib/issued-token.js";
import { useObserveMode } from "../lib/observe-mode.js";
import {
  takeoverBlock,
  takeoverEligibleIds,
  takeoverPreview,
  type ProwlarrMissingIndexer,
} from "../lib/prowlarr-takeover.js";
import { t } from "../i18n/messages.js";
import { Button, FormField, SecretInput, StateChip } from "./ui/index.js";

interface TakeoverResult {
  reportId: string;
  created: { prowlarrId: number; id: string; name: string }[];
  refused: { prowlarrId: number; name: string | null; reason: string }[];
}

const REFUSAL_KEY = {
  not_in_prowlarr: "st120.refused.notInProwlarr",
  already_in_mediarr: "st120.refused.alreadyInMediarr",
  unknown_protocol: "st120.refused.unknownProtocol",
  no_search: "st120.refused.noSearch",
} as const;

/**
 * ST120 — take over indexers that exist only in Prowlarr, opt-in per indexer. The operator selects
 * indexers ("Take over" per row or "Take over all"), reviews exactly what would be created, then
 * re-enters the Prowlarr API key to apply. The server re-reads Prowlarr and refuses anything that
 * changed; under Observe the apply is refused.
 */
export function ProwlarrTakeover({
  reportId,
  location,
  missing,
}: {
  reportId: string;
  location: string;
  missing: ProwlarrMissingIndexer[];
}) {
  const qc = useQueryClient();
  const session = useSession();
  const isAdmin = session.data?.user.role === "admin";
  const observe = useObserveMode({ enabled: isAdmin && missing.length > 0 });
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [reviewing, setReviewing] = useState(false);
  const secret = useRef<{ reportId: string; url: string; apiKey: string; prowlarrIds: number[] } | null>(null);
  const apply = useMutation({
    mutationFn: () =>
      consumeSensitiveRequest(secret, (body) =>
        api<TakeoverResult>("/migration/prowlarr/takeover", { method: "POST", body: JSON.stringify(body) })
      ),
    onSuccess: async () => {
      setSelected(new Set());
      setReviewing(false);
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["migration-reports"] }),
        qc.invalidateQueries({ queryKey: ["indexers"] }),
      ]);
    },
  });
  if (missing.length === 0) return null;
  const eligible = takeoverEligibleIds(missing);
  const preview = takeoverPreview(location, missing, selected);
  const blocked = !isAdmin || observe.isPending || observe.isError || observe.data?.observe === true;
  const toggle = (id: number) =>
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  return (
    <section aria-label={t("st120.region")} className="mt-3 rounded-panel border border-rule p-3 text-ui">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{t("st120.title")}</span>
        <Button
          variant="secondary"
          disabled={eligible.length === 0 || apply.isPending}
          onClick={() => {
            setSelected(new Set(eligible));
            setReviewing(true);
          }}
        >
          {t("st120.takeOverAll", { count: eligible.length })}
        </Button>
      </div>
      <p className="mt-1 text-meta text-ink-3">{t("st120.hint")}</p>
      <ul className="mt-2 grid gap-1 text-meta">
        {missing.map((item) => {
          const block = takeoverBlock(item);
          const chosen = selected.has(item.prowlarrId);
          return (
            <li key={item.prowlarrId} className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="min-w-0 break-words font-medium text-ink-2">{item.name}</span>
              <span className="text-ink-3">#{item.prowlarrId} · {item.protocol}</span>
              {block ? (
                <StateChip tone="neutral">{t(REFUSAL_KEY[block])}</StateChip>
              ) : (
                <Button
                  variant={chosen ? "primary" : "secondary"}
                  aria-pressed={chosen}
                  disabled={apply.isPending}
                  onClick={() => {
                    toggle(item.prowlarrId);
                    setReviewing(true);
                  }}
                >
                  {chosen ? t("st120.selected") : t("st120.takeOver")}
                </Button>
              )}
            </li>
          );
        })}
      </ul>
      {reviewing && preview.length > 0 ? (
        <form
          className="mt-3 border-t border-rule pt-3"
          onSubmit={(event: FormEvent<HTMLFormElement>) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            const apiKey = String(data.get("apiKey") ?? "").trim();
            if (!apiKey) return;
            secret.current = { reportId, url: location, apiKey, prowlarrIds: preview.map((row) => row.prowlarrId) };
            apply.mutate();
            event.currentTarget.reset();
          }}
        >
          <p className="font-medium">{t("st120.previewTitle", { count: preview.length })}</p>
          <ul className="mt-1 grid gap-1 text-meta">
            {preview.map((row) => (
              <li key={row.prowlarrId} className="min-w-0 break-words">
                <span className="font-medium text-ink-2">{row.name}</span>{" "}
                <span className="text-ink-3">
                  {t("st120.previewRow", {
                    protocol: row.protocol,
                    endpoint: row.endpoint,
                    state: row.enabled ? t("st120.on") : t("st120.off"),
                    priority: row.priority ?? "?",
                  })}
                </span>
              </li>
            ))}
          </ul>
          <p className="mt-2 text-meta text-ink-3">{t("st120.previewNote")}</p>
          <div className="mt-2 flex flex-wrap items-end gap-2">
            <FormField label={t("st120.apiKey")} htmlFor="prowlarr-takeover-key">
              <SecretInput id="prowlarr-takeover-key" name="apiKey" autoComplete="off" className="w-64" disabled={blocked || apply.isPending} />
            </FormField>
            <Button type="submit" variant="primary" disabled={blocked || apply.isPending}>
              {apply.isPending ? t("st120.applying") : t("st120.apply", { count: preview.length })}
            </Button>
            <Button variant="ghost" disabled={apply.isPending} onClick={() => { setReviewing(false); setSelected(new Set()); }}>
              {t("st120.cancel")}
            </Button>
          </div>
          {blocked ? (
            <p className="mt-2 text-meta text-ink-3">
              {observe.data?.observe ? t("ux.observe.mutationsDenied") : !isAdmin ? t("st120.adminOnly") : t("st120.stateUnknown")}
            </p>
          ) : null}
        </form>
      ) : null}
      {apply.error ? (
        <p role="alert" className="mt-2 text-danger">{t("st120.failed", { message: apply.error instanceof Error ? apply.error.message : String(apply.error) })}</p>
      ) : null}
      {apply.data ? (
        <div role="status" className="mt-2 text-meta">
          <p>{t("st120.done", { created: apply.data.created.length, refused: apply.data.refused.length })}</p>
          {apply.data.refused.length > 0 ? (
            <ul className="mt-1 grid gap-0.5 text-ink-3">
              {apply.data.refused.map((item) => (
                <li key={item.prowlarrId}>
                  {item.name ?? `#${item.prowlarrId}`}: {t(REFUSAL_KEY[item.reason as keyof typeof REFUSAL_KEY] ?? "st120.refused.unknown")}
                </li>
              ))}
            </ul>
          ) : null}
          <p className="mt-1 text-ink-3">{t("st120.compareAgain")}</p>
        </div>
      ) : null}
    </section>
  );
}
