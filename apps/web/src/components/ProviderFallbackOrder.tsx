import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { activeProvider, moveProvider, parseProviderOrderView, type ProviderAvailability } from "../lib/provider-order.js";
import { t, type MessageKey } from "../i18n/messages.js";
import { Button, StateChip } from "./ui/index.js";

const DOMAIN_KEYS: Readonly<Record<string, MessageKey>> = {
  movie: "st055.domain.movie",
  series: "st055.domain.series",
  book: "st055.domain.book",
  comic: "st055.domain.comic",
};

/**
 * ST067: per domain, the order in which metadata providers are asked and which one answers right
 * now. Only domains whose refresh path uses more than one provider can be reordered. Loaded on open.
 */
export function ProviderFallbackOrder({
  providers,
  disabled,
  disabledReason,
}: {
  providers: (ProviderAvailability & { displayName: string })[];
  disabled: boolean;
  disabledReason: string;
}) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const query = useQuery({
    queryKey: ["metadata-provider-order"],
    enabled: open,
    queryFn: async ({ signal }) => {
      const rows = parseProviderOrderView(await api<unknown>("/metadata/provider-order", { signal }));
      if (!rows) throw new Error(t("st067.invalid"));
      return rows;
    },
  });
  const save = useMutation({
    mutationFn: (input: { domain: string; order: string[] | null }) =>
      api<unknown>("/metadata/provider-order", { method: "PUT", body: JSON.stringify(input) }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["metadata-provider-order"] }),
  });
  const name = (key: string) => providers.find((provider) => provider.key === key)?.displayName ?? key;
  const locked = disabled || save.isPending;
  return (
    <details className="mb-4 text-ui" onToggle={(event) => setOpen((event.target as HTMLDetailsElement).open)}>
      <summary className="flex min-h-11 cursor-pointer items-center font-medium text-ink-2 md:min-h-0">{t("st067.title")}</summary>
      <p className="mt-1 text-meta text-ink-3">{t("st067.description")}</p>
      {disabled ? <p className="mt-1 text-meta text-ink-3">{disabledReason}</p> : null}
      {query.isPending && open ? (
        <p role="status" className="mt-2 text-meta text-ink-3">
          {t("st067.loading")}
        </p>
      ) : null}
      {query.isError ? (
        <p role="alert" className="mt-2 text-danger">
          {query.error.message}
        </p>
      ) : null}
      {query.data ? (
        <ul className="mt-3 grid gap-3">
          {query.data.map((row) => {
            const active = activeProvider(row.order, providers);
            const label = DOMAIN_KEYS[row.domain] ? t(DOMAIN_KEYS[row.domain]!) : row.domain;
            return (
              <li key={row.domain} className="rounded-control border border-rule bg-raised p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <h4 className="text-ui font-medium">{label}</h4>
                  {row.custom ? <StateChip tone="info">{t("st067.custom")}</StateChip> : null}
                  {row.custom ? (
                    <Button variant="ghost" disabled={locked} onClick={() => save.mutate({ domain: row.domain, order: null })}>
                      {t("st067.reset")}
                    </Button>
                  ) : null}
                </div>
                <ol className="mt-2 grid gap-1" aria-label={t("st067.orderFor", { domain: label })}>
                  {row.order.map((key, index) => (
                    <li key={key} className="flex flex-wrap items-center gap-2 text-meta">
                      <span className="w-5 text-right tabular-nums text-ink-3">{index + 1}.</span>
                      <span className="min-w-0 flex-1 text-ink">{name(key)}</span>
                      {key === active ? <StateChip tone="success">{t("st067.active")}</StateChip> : null}
                      {row.order.length > 1 ? (
                        <>
                          <Button
                            variant="ghost"
                            disabled={locked || index === 0}
                            aria-label={t("st067.moveUp", { provider: name(key), domain: label })}
                            onClick={() => save.mutate({ domain: row.domain, order: moveProvider(row.order, index, -1) })}
                          >
                            {t("st067.up")}
                          </Button>
                          <Button
                            variant="ghost"
                            disabled={locked || index === row.order.length - 1}
                            aria-label={t("st067.moveDown", { provider: name(key), domain: label })}
                            onClick={() => save.mutate({ domain: row.domain, order: moveProvider(row.order, index, 1) })}
                          >
                            {t("st067.down")}
                          </Button>
                        </>
                      ) : null}
                    </li>
                  ))}
                </ol>
                {active === null ? <p className="mt-1 text-meta text-warning">{t("st067.noneActive")}</p> : null}
                {row.order.length === 1 ? <p className="mt-1 text-meta text-ink-3">{t("st067.single")}</p> : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      {save.isError ? (
        <p role="alert" className="mt-2 text-danger">
          {save.error.message}
        </p>
      ) : null}
    </details>
  );
}
