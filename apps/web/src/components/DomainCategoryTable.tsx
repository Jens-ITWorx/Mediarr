import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSettingsClientRead } from "../lib/settings-client-read.js";
import {
  categoryCellProblem,
  changedCells,
  clientCategoryCells,
  parseDomainCategoryMatrix,
  type CategoryDomain,
  type CategorySource,
  type DomainCategoryMatrix,
} from "../lib/domain-categories.js";
import { t, type MessageKey } from "../i18n/messages.js";
import { Button, SelectInput, TextInput } from "./ui/index.js";
import { DirtyFormActions } from "./DirtyFormActions.js";
import { useSettingsPanelState, useSettingsWrite } from "./SettingsPanelProtection.js";

const DOMAIN_KEYS: Readonly<Record<CategoryDomain, MessageKey>> = {
  movie: "st055.domain.movie",
  series: "st055.domain.series",
  music: "st055.domain.music",
  book: "st055.domain.book",
  comic: "st055.domain.comic",
  audiobook: "st055.domain.audiobook",
};
const REVIEWED_DELUGE_CATEGORIES: Partial<Record<CategoryDomain, string>> = { movie: "movies", series: "tv-shows", music: "music" };
const SOURCE_KEYS: Readonly<Record<CategorySource, MessageKey>> = {
  domain: "st055.source.domain",
  client: "st055.source.client",
  default: "st055.source.default",
};

type Drafts = Record<string, Partial<Record<CategoryDomain, string>>>;

const isReceipt = (value: unknown): value is { categories: Record<string, string> } =>
  !!value && typeof value === "object" && typeof (value as { categories?: unknown }).categories === "object";

/**
 * ST055: which category every domain uses on every download client, in one table. Loaded only when
 * opened; available edits depend on the current mode. Shared categories on a client are flagged.
 */
export function DomainCategoryTable({
  allowGeneralEdit,
  observeDelugeIds,
}: {
  allowGeneralEdit: boolean;
  observeDelugeIds: ReadonlySet<string>;
}) {
  const qc = useQueryClient();
  const read = useSettingsClientRead();
  const write = useSettingsWrite("client-domain-categories");
  const [open, setOpen] = useState(false);
  const [drafts, setDrafts] = useState<Drafts>({});
  const key = ["download-client-domain-categories", ...(read.scope ?? [null, null]), read.role ?? null];
  const state = useQuery({
    queryKey: key,
    enabled: open && read.allowed,
    retry: false,
    queryFn: async ({ signal }) => {
      const parsed = parseDomainCategoryMatrix(await read.read<unknown>("/download-clients/domain-categories", signal));
      if (!parsed) throw new Error(t("st055.invalid"));
      return parsed;
    },
  });
  useEffect(() => {
    if (!open) void qc.cancelQueries({ queryKey: key, exact: true });
  }, [open, qc, JSON.stringify(key)]);
  const matrix: DomainCategoryMatrix | undefined = state.data;
  const changes = (matrix?.clients ?? [])
    .map((client) => ({ client, cells: changedCells(client, drafts[client.id] ?? {}) }))
    .filter((entry) => Object.keys(entry.cells).length > 0);
  const dirty = changes.length > 0;
  const canSave = allowGeneralEdit || changes.every(({ client, cells }) =>
    client.enabled && observeDelugeIds.has(client.id) &&
    Object.entries(cells).every(([domain, value]) => REVIEWED_DELUGE_CATEGORIES[domain as CategoryDomain] === value)
  );
  useSettingsPanelState("client-domain-categories", { dirty });
  const invalid = Object.values(drafts).some((draft) =>
    Object.values(draft).some((value) => categoryCellProblem((value ?? "").trim()) !== null)
  );
  const save = useMutation({
    mutationFn: async () => {
      for (const { client, cells } of changes)
        await write.request(
          `/download-clients/${encodeURIComponent(client.id)}/domain-categories`,
          { method: "PUT", body: JSON.stringify({ categories: cells }) },
          isReceipt
        );
    },
    onSuccess: () => {
      setDrafts({});
      void qc.invalidateQueries({ queryKey: key });
    },
  });
  const busy = save.isPending || write.pending || write.uncertain;
  return (
    <details className="mt-6 text-ui" onToggle={(event) => setOpen((event.target as HTMLDetailsElement).open)}>
      <summary className="flex min-h-11 cursor-pointer items-center font-medium text-ink-2 md:min-h-0">
        {t("st055.title")}
      </summary>
      <p className="mt-1 text-meta text-ink-3">{t("st055.description")}</p>
      {state.isPending && open ? (
        <p role="status" className="mt-2 text-meta text-ink-3">
          {t("st055.loading")}
        </p>
      ) : null}
      {state.isError ? (
        <p role="alert" className="mt-2 text-danger">
          {state.error.message}
        </p>
      ) : null}
      {matrix && matrix.clients.length === 0 ? <p className="mt-2 text-meta text-ink-2">{t("st055.noClients")}</p> : null}
      {matrix && matrix.clients.length > 0 ? (
        <fieldset disabled={busy} className="mt-3 min-w-0">
          <legend className="sr-only">{t("st055.title")}</legend>
          <div className="w-full min-w-0 overflow-x-auto">
            <table className="w-full min-w-[520px] border-collapse text-meta">
              <caption className="sr-only">{t("st055.caption")}</caption>
              <thead>
                <tr className="border-b border-rule">
                  <th scope="col" className="py-2 pr-3 text-left font-medium text-ink-2">
                    {t("st055.domainColumn")}
                  </th>
                  {matrix.clients.map((client) => (
                    <th key={client.id} scope="col" className="px-2 py-2 text-left font-medium text-ink-2">
                      {client.name}
                      {!client.enabled ? <span className="ml-1 text-ink-3">{t("st055.disabled")}</span> : null}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {matrix.domains.map(({ domain }) => (
                  <tr key={domain} className="border-b border-rule align-top last:border-b-0">
                    <th scope="row" className="py-2 pr-3 text-left font-normal text-ink-2">
                      {t(DOMAIN_KEYS[domain])}
                    </th>
                    {matrix.clients.map((client) => {
                      const cells = clientCategoryCells(matrix, client, drafts[client.id]);
                      const cell = cells[domain];
                      const saved = client.categories[domain] ?? "";
                      const reviewed = client.enabled && observeDelugeIds.has(client.id)
                        ? REVIEWED_DELUGE_CATEGORIES[domain]
                        : undefined;
                      const draft = drafts[client.id]?.[domain];
                      const value = draft ?? saved;
                      const problem = categoryCellProblem(value.trim());
                      const noteId = `st055-${client.id}-${domain}`;
                      const control = {
                        className: "w-44",
                        "aria-label": t("st055.cellLabel", { domain: t(DOMAIN_KEYS[domain]), client: client.name }),
                        "aria-describedby": noteId,
                      };
                      const change = (next: string) => setDrafts((current) => ({
                        ...current,
                        [client.id]: { ...current[client.id], [domain]: next },
                      }));
                      return (
                        <td key={client.id} className="px-2 py-2">
                          {!allowGeneralEdit && reviewed && reviewed !== saved ? (
                            <SelectInput
                              {...control}
                              value={value === reviewed ? reviewed : saved}
                              onChange={(event) => change(event.target.value)}
                            >
                              <option value={saved}>{saved || t(client.clientCategory ? SOURCE_KEYS.client : SOURCE_KEYS.default)}</option>
                              <option value={reviewed}>{reviewed}</option>
                            </SelectInput>
                          ) : (
                            <TextInput
                              {...control}
                              value={allowGeneralEdit ? value : saved}
                              placeholder={cell.source === "domain" ? "" : cell.effective}
                              aria-invalid={problem !== null}
                              readOnly={!allowGeneralEdit}
                              onChange={(event) => change(event.target.value)}
                            />
                          )}
                          <p id={noteId} className="mt-0.5 text-ink-3">
                            {problem ? (
                              <span className="text-danger">{t(problem === "reserved" ? "st055.reserved" : "st055.invalidCell")}</span>
                            ) : (
                              <>
                                {t(SOURCE_KEYS[cell.source])}
                                {cell.duplicate ? <span className="ml-1 text-warning">{t("st055.duplicate")}</span> : null}
                              </>
                            )}
                          </p>
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-2 text-meta text-ink-3">{t("st055.adultNote")}</p>
          <DirtyFormActions
            dirty={dirty}
            revision={JSON.stringify(drafts)}
            busy={busy}
            label={t("st055.save")}
            onCancel={() => setDrafts({})}
            className="mt-2 flex flex-wrap gap-2"
          >
            <Button disabled={!dirty || !canSave || invalid || busy || !write.readReady} onClick={() => save.mutate()}>
              {t("st055.save")}
            </Button>
          </DirtyFormActions>
          {save.isError ? (
            <p role="alert" className="mt-2 text-danger">
              {save.error.message}
            </p>
          ) : null}
          {save.isSuccess && !dirty ? (
            <p role="status" className="mt-2 text-ink-2">
              {t("st055.saved")}
            </p>
          ) : null}
        </fieldset>
      ) : null}
    </details>
  );
}
