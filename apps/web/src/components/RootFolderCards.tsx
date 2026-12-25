import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { formatNumber } from "../lib/format.js";
import { useObserveMode } from "../lib/observe-mode.js";
import {
  ROOT_FOLDER_DOMAINS,
  rootFolderAddCheck,
  rootFolderCards,
  rootFolderCreateBody,
  suggestRootFolderLabel,
  type RootFolderCard,
  type RootFolderProbe,
  type RootFolderRow,
} from "../lib/root-folder-cards.js";
import { confirmAction, confirmDestructive } from "./ConfirmHost.js";
import { UiIcon } from "./UiIcon.js";
import { Button, DiskSpaceBar, FormField, SectionLabel, SelectInput, TextInput } from "./ui/index.js";
import { Tooltip } from "./ui/Tooltip.js";

/**
 * VI069: each root folder as a disk card with its path, free space as a bar and the number of
 * titles placed there. An unreadable root says so instead of showing a bar. Administrators add a
 * root (after a path probe) and remove one (after confirmation; the server refuses a root that a
 * representation setup or a placed title still uses).
 */
export function RootFolderCards() {
  const session = useSession();
  const isAdmin = session.data?.user.role === "admin";
  const roots = useQuery({
    queryKey: ["root-folders", "cards"],
    queryFn: ({ signal }) => api<{ rootFolders: RootFolderRow[] }>("/root-folders", { signal }),
    staleTime: 60_000,
  });
  const cards = rootFolderCards(roots.data?.rootFolders ?? []);
  return (
    <section aria-labelledby="root-folder-cards-title" className="min-w-0 border-t border-rule py-4">
      <SectionLabel>
        <span id="root-folder-cards-title">{t("rootCards.title")}</span>
      </SectionLabel>
      {roots.isPending && <p className="mt-2 text-meta text-ink-3">{t("rootCards.loading")}</p>}
      {roots.isError && (
        <p role="alert" className="mt-2 text-meta text-danger">
          {t("rootCards.error")}
        </p>
      )}
      {roots.isSuccess && cards.length === 0 && (
        <p className="mt-2 text-meta text-ink-3">{t("rootCards.none")}</p>
      )}
      {cards.length > 0 && (
        <ul className="mt-2 grid gap-2 sm:grid-cols-2">
          {cards.map((card) => (
            <li key={card.id} className="flex min-w-0 gap-3 rounded-control border border-rule bg-canvas p-3">
              <UiIcon name="hard_drive" className={`text-title ${card.unreadable ? "text-ink-3" : card.low ? "text-warning" : "text-ink-2"}`} />
              <span className="flex min-w-0 flex-1 flex-col gap-1">
                <span className="truncate text-ui font-medium text-ink">{card.label}</span>
                <span className="text-meta text-ink-3">{domainLabel(card.domain)}</span>
                <span className="break-all text-meta text-ink-3">{card.path}</span>
                {card.unreadable ? (
                  <span className="text-meta text-warning">{t("rootCards.unreadable")}</span>
                ) : (
                  <DiskSpaceBar freeBytes={card.freeBytes} totalBytes={card.totalBytes} />
                )}
                <span className="text-meta text-ink-2">
                  {t("rootCards.titles", { count: formatNumber(card.titleCount) })}
                </span>
                {isAdmin && <RemoveRootFolder card={card} />}
              </span>
            </li>
          ))}
        </ul>
      )}
      {isAdmin && roots.isSuccess && <AddRootFolder />}
    </section>
  );
}

function domainLabel(domain: string): string {
  return (ROOT_FOLDER_DOMAINS as readonly string[]).includes(domain)
    ? t(`rootCards.domain.${domain as (typeof ROOT_FOLDER_DOMAINS)[number]}`)
    : domain;
}

function RemoveRootFolder({ card }: { card: RootFolderCard }) {
  const qc = useQueryClient();
  const observe = useObserveMode();
  const remove = useMutation({
    mutationFn: () => api(`/root-folders/${encodeURIComponent(card.id)}`, { method: "DELETE" }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["root-folders"] }),
  });
  const ask = async () => {
    const question = card.titleCount > 0
      ? t("rootCards.removeConfirmTitles", { label: card.label, count: formatNumber(card.titleCount) })
      : t("rootCards.removeConfirm", { label: card.label });
    if (await confirmDestructive(question, { confirmLabel: t("rootCards.remove"), cancelLabel: t("rootCards.keep") }))
      remove.mutate();
  };
  return (
    <span className="flex flex-wrap items-center gap-2">
      <Tooltip content={observe.mutationsAllowed ? undefined : t("rootCards.observeBlocked")}>
        <Button
          variant="ghost"
          className="-ml-3 px-3 py-0.5 text-meta"
          disabled={!observe.mutationsAllowed || remove.isPending}
          aria-label={t("rootCards.removeLabel", { label: card.label })}
          onClick={() => void ask()}
        >
          {t("rootCards.remove")}
        </Button>
      </Tooltip>
      {remove.isError && (
        <span role="alert" className="text-meta text-danger">
          {remove.error instanceof Error ? remove.error.message : t("rootCards.removeFailed")}
        </span>
      )}
    </span>
  );
}

function AddRootFolder() {
  const qc = useQueryClient();
  const observe = useObserveMode();
  const [open, setOpen] = useState(false);
  const [domain, setDomain] = useState<string>("movie");
  const [path, setPath] = useState("");
  const [label, setLabel] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const add = useMutation({
    mutationFn: async (body: { domain: string; path: string; label: string }) => {
      const probe = await api<RootFolderProbe>(`/storage/probe?path=${encodeURIComponent(body.path)}`);
      const check = rootFolderAddCheck(probe);
      if (check === "missing") throw new Error(t("rootCards.addMissing"));
      if (check === "not_writable" && !(await confirmAction(t("rootCards.addNotWritable"), {
        confirmLabel: t("rootCards.addAnyway"),
        cancelLabel: t("rootCards.cancel"),
      })))
        return null;
      return api<{ id: string }>("/root-folders", { method: "POST", body: JSON.stringify(body) });
    },
    onSuccess: (created) => {
      if (!created) return;
      setPath("");
      setLabel("");
      setOpen(false);
      void qc.invalidateQueries({ queryKey: ["root-folders"] });
    },
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const body = rootFolderCreateBody({ domain, path, label });
    if (!body) {
      setProblem(t("rootCards.addIncomplete"));
      return;
    }
    setProblem(null);
    add.mutate(body);
  };
  if (!open)
    return (
      <Button className="mt-3" variant="secondary" onClick={() => setOpen(true)}>
        {t("rootCards.add")}
      </Button>
    );
  return (
    <form onSubmit={submit} className="mt-3 grid max-w-xl gap-3 rounded-control border border-rule p-3" aria-label={t("rootCards.add")}>
      <FormField label={t("rootCards.domain")} htmlFor="root-folder-domain">
        <SelectInput id="root-folder-domain" value={domain} onChange={(event) => setDomain(event.target.value)}>
          {ROOT_FOLDER_DOMAINS.map((value) => (
            <option key={value} value={value}>
              {t(`rootCards.domain.${value}`)}
            </option>
          ))}
        </SelectInput>
      </FormField>
      <FormField label={t("rootCards.path")} htmlFor="root-folder-path" hint={t("rootCards.pathHint")}>
        <TextInput
          id="root-folder-path"
          value={path}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => setPath(event.target.value)}
        />
      </FormField>
      <FormField label={t("rootCards.label")} htmlFor="root-folder-label">
        <TextInput
          id="root-folder-label"
          value={label}
          maxLength={64}
          placeholder={path.trim() ? suggestRootFolderLabel(path) : undefined}
          onChange={(event) => setLabel(event.target.value)}
        />
      </FormField>
      {!observe.mutationsAllowed && <p className="text-meta text-ink-3">{t("rootCards.observeBlocked")}</p>}
      {(problem || add.isError) && (
        <p role="alert" className="text-meta text-danger">
          {problem ?? (add.error instanceof Error ? add.error.message : t("rootCards.addFailed"))}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="primary" disabled={!observe.mutationsAllowed || add.isPending} aria-busy={add.isPending}>
          {add.isPending ? t("rootCards.adding") : t("rootCards.addSubmit")}
        </Button>
        <Button variant="ghost" disabled={add.isPending} onClick={() => setOpen(false)}>
          {t("rootCards.cancel")}
        </Button>
      </div>
    </form>
  );
}
