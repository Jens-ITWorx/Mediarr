import { useId, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { canonicalBookIsbn } from "@mediarr/contracts";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { ApiRequestError } from "../lib/api.js";
import { bookTranslationCreditsPayload, readBookEditionFacts } from "../lib/book-edition-facts.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { t } from "../i18n/messages.js";
import { Button, FormField, TextInput } from "./ui/index.js";
import { useSettingsWrite } from "./SettingsPanelProtection.js";
import { DirtyFormActions } from "./DirtyFormActions.js";

interface Props { workId: string; editionId: string; isbn: string | null; kind: string; facts: unknown; detailReady: boolean }
export function BookEditionBibliography(props: Props) {
  const session = useSession(), scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope || session.data?.user.role !== "admin" || props.kind !== "ebook") return null;
  return <ScopedBibliography key={JSON.stringify([props.workId, props.editionId, ...scope])} {...props} scope={scope} />;
}
function ScopedBibliography({ workId, editionId, isbn, facts: raw, detailReady, scope }: Props & { scope: readonly [string, boolean] }) {
  const qc = useQueryClient(), base = useId(), mode = useObserveMode(), write = useSettingsWrite(`book-bibliography:${editionId}`);
  const [draft, setDraft] = useState<{ originalTitle: string; translators: string } | null>(null);
  const [conflict, setConflict] = useState(false);
  const pending = useRef<{ kind: "refresh" } | { kind: "credits"; originalTitle: string | null; translators: string[] | null; expectedRevision: string } | null>(null);
  const facts = detailReady ? readBookEditionFacts(raw, editionId) : null;
  const detailKey = ["books", "work", workId] as const;
  const currentEdition = () => {
    if (!isCurrentMixedReadScope(qc, scope) || qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role !== "admin" || !detailReady) return null;
    const state = qc.getQueryState(detailKey), value = qc.getQueryData<{ work: { identityId: string; editions: { id: string; bibliographicFacts?: unknown }[] } }>(detailKey);
    if (state?.status !== "success" || state.fetchStatus !== "idle" || value?.work.identityId !== workId || !Array.isArray(value.work.editions)) return null;
    return value.work.editions.find(edition => edition.id === editionId) ?? null;
  };
  const reload = () => qc.invalidateQueries({ queryKey: detailKey, exact: true });
  const mutation = useMutation({ mutationFn: async () => {
    const request = pending.current; pending.current = null;
    const edition = currentEdition();
    if (!request || !edition || !mode.mutationsAllowed) throw new Error();
    if (request.kind === "credits" && readBookEditionFacts(edition.bibliographicFacts)?.revision !== request.expectedRevision) throw new Error();
    return write.request(`/books/editions/${encodeURIComponent(editionId)}/${request.kind === "refresh" ? "bibliography/refresh" : "translation-credits"}`, {
      method: request.kind === "refresh" ? "POST" : "PUT",
      body: JSON.stringify(request.kind === "refresh" ? {} : { originalTitle: request.originalTitle, translators: request.translators, expectedRevision: request.expectedRevision }),
    }, (value): value is { bibliographicFacts: NonNullable<ReturnType<typeof readBookEditionFacts>> } => !!value && typeof value === "object" && "bibliographicFacts" in value && readBookEditionFacts(value.bibliographicFacts, editionId) !== null);
  }, onSuccess: () => { if (currentEdition()) { setDraft(null); setConflict(false); void reload(); } }, onError: error => { if (error instanceof ApiRequestError && error.status === 409) setConflict(true); void reload(); } });
  const busy = mutation.isPending || write.pending || write.uncertain;
  const blocked = !detailReady || !facts || !write.readReady || !mode.mutationsAllowed || busy;
  const value = draft ?? { originalTitle: facts?.originalTitle ?? "", translators: facts?.translators?.join("\n") ?? "" };
  const payload = facts ? bookTranslationCreditsPayload(value.originalTitle, value.translators, facts.revision) : null;
  return <details className="min-w-44 rounded-control border border-rule p-2">
    <summary className="min-h-11 cursor-pointer text-meta md:min-h-8">{t("bookBibliography.title")}</summary>
    <p className="my-2 max-w-prose text-meta text-ink-3">{t("bookBibliography.scope")}</p>
    <Button variant="secondary" disabled={!canonicalBookIsbn(isbn) || !detailReady || !write.readReady || !mode.mutationsAllowed || busy || draft !== null} onClick={() => { pending.current = { kind: "refresh" }; mutation.mutate(); }}>{t(mutation.isPending ? "bookBibliography.working" : "bookBibliography.refresh")}</Button>
    {!canonicalBookIsbn(isbn) && <p className="mt-2 text-meta text-ink-3">{t("bookBibliography.isbnRequired")}</p>}
    {detailReady && !facts && <p role="status" className="mt-2 text-meta text-ink-3">{t("bookBibliography.notAvailable")}</p>}
    <fieldset disabled={blocked} className="mt-3 grid gap-2">
      <legend className="sr-only">{t("bookBibliography.credits")}</legend>
      <FormField htmlFor={`${base}-original`} label={t("bookEditionCards.originalTitle")}><TextInput id={`${base}-original`} maxLength={500} value={value.originalTitle} onChange={event => { setDraft({ ...value, originalTitle: event.target.value }); mutation.reset(); }} /></FormField>
      <FormField htmlFor={`${base}-translators`} label={t("bookBibliography.translators")}><textarea id={`${base}-translators`} rows={3} value={value.translators} onChange={event => { setDraft({ ...value, translators: event.target.value }); mutation.reset(); }} className="w-full rounded-control border border-rule bg-canvas px-2 py-2 text-ui text-ink" /></FormField>
    </fieldset>
    <p className="mt-2 text-meta text-ink-3">{t("bookBibliography.unknown")}</p>
    {conflict && <p role="alert" className="mt-2 text-meta text-warning">{t("bookBibliography.conflict")}</p>}
    {draft !== null && facts && !payload && <p role="alert" className="text-meta text-warning">{t("bookBibliography.invalid")}</p>}
    {(facts || draft !== null) && <DirtyFormActions dirty={draft !== null} revision={JSON.stringify(value)} busy={busy} label={t("bookBibliography.credits")} onCancel={() => { setDraft(null); mutation.reset(); }} className="mt-2 flex flex-wrap gap-2">
      <Button disabled={blocked || !draft || !payload} onClick={() => { if (!blocked && payload && draft) { pending.current = { kind: "credits", ...payload }; mutation.mutate(); } }}>{t(mutation.isPending ? "bookBibliography.working" : "common.save")}</Button>
      <Button variant="ghost" disabled={busy} onClick={() => void reload()}>{t("bookBibliography.reload")}</Button>
    </DirtyFormActions>}
    {mutation.isError && !conflict && <p role="alert" className="mt-2 text-meta text-danger">{t(write.uncertain ? "settingsPanels.uncertain" : "bookBibliography.failed")}</p>}
    {!detailReady && <p role="status" className="text-meta text-ink-3">{t("bookBibliography.readRequired")}</p>}
    {mutation.isSuccess && <p role="status" className="mt-2 text-meta">{t("bookBibliography.saved")}</p>}
  </details>;
}
