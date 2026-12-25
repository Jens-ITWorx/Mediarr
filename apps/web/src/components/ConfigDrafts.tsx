import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { applyRequest, kindLabel, parseConfigDrafts, type ConfigDraft } from "../lib/config-drafts.js";
import { formatRecent } from "../lib/format.js";
import { Button, ExactTime, QueryErrorState, SectionLabel } from "./ui/index.js";
import { confirmDestructive } from "./ConfirmHost.js";
import { confirmThen } from "../lib/confirm-then.js";

/** ST004: drafts prepared during Observe, applied one by one through the normal guarded routes. */
export function ConfigDrafts({ observe }: { observe: boolean | undefined }) {
  const session = useSession();
  const actor = session.data?.user.id ?? null;
  const admin = session.data?.user.role === "admin";
  const qc = useQueryClient();
  const [messages, setMessages] = useState<Record<string, { ok: boolean; text: string }>>({});
  const drafts = useQuery({
    queryKey: ["config-drafts", actor],
    enabled: admin && actor !== null,
    queryFn: async ({ signal }) => parseConfigDrafts(await api<unknown>("/config-drafts", { signal })),
  });
  const settle = (id: string, ok: boolean, text: string) => setMessages((all) => ({ ...all, [id]: { ok, text } }));
  const apply = useMutation({
    mutationFn: async (draft: ConfigDraft) => {
      const request = applyRequest(draft);
      await api<unknown>(request.path, { method: request.method, body: request.body });
      await api<unknown>(`/config-drafts/${draft.id}/applied`, { method: "POST" });
    },
    onSuccess: (_result, draft) => settle(draft.id, true, t("configDrafts.applied")),
    onError: (error, draft) =>
      settle(draft.id, false, t("configDrafts.applyFailed", { reason: error instanceof Error ? error.message : "" })),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ["config-drafts"] });
      void qc.invalidateQueries({ queryKey: ["policy-profiles"] });
    },
  });
  const discard = useMutation({
    mutationFn: (draft: ConfigDraft) => api<unknown>(`/config-drafts/${draft.id}`, { method: "DELETE" }),
    onSettled: () => void qc.invalidateQueries({ queryKey: ["config-drafts"] }),
  });
  if (!admin) return null;
  const now = Date.now();
  const list = drafts.data ?? [];
  if (drafts.isSuccess && list.length === 0 && Object.keys(messages).length === 0) return null;
  return (
    <section id="config-drafts" className="mt-8 scroll-mt-6" aria-labelledby="config-drafts-title">
      <SectionLabel>
        <span id="config-drafts-title">{t("configDrafts.title")}</span>
      </SectionLabel>
      <p className="text-meta text-ink-3">{t(observe ? "configDrafts.hintObserve" : "configDrafts.hint")}</p>
      {drafts.isError && <QueryErrorState error={drafts.error} onRetry={() => void drafts.refetch()} />}
      {discard.isError && <p role="alert" className="mt-2 text-ui text-danger">{discard.error.message || t("settings.error.request")}</p>}
      <ul className="mt-2 grid gap-2">
        {list.map((draft) => (
          <li key={draft.id} className="grid gap-1 border-t border-rule py-4">
            <p className="flex flex-wrap items-baseline gap-x-2 text-ui text-ink">
              <span className="font-medium">{draft.label}</span>
              <span className="text-meta text-ink-2">{kindLabel(draft)}</span>
            </p>
            <p className="text-meta text-ink-2">
              <ExactTime at={draft.updatedAt}>
                {t("configDrafts.savedBy", {
                  age: formatRecent(draft.updatedAt, now),
                  who: draft.actor?.username ?? t("settingsHistory.actor.removed"),
                })}
              </ExactTime>
            </p>
            <div className="flex flex-wrap gap-2">
              <Button
                variant="primary"
                disabled={observe !== false || apply.isPending}
                onClick={() => apply.mutate(draft)}
              >
                {t("configDrafts.apply")}
              </Button>
              <Button
                onClick={() =>
                  void confirmThen(
                    (question) => confirmDestructive(question, { confirmLabel: t("configDrafts.discard") }),
                    t("configDrafts.discardQuestion", { kind: kindLabel(draft) }),
                    () => discard.mutate(draft)
                  )
                }
                disabled={discard.isPending}
              >
                {t("configDrafts.discard")}
              </Button>
            </div>
            {observe !== false && <p className="text-meta text-ink-3">{t("configDrafts.applyAfterObserve")}</p>}
          </li>
        ))}
      </ul>
      {Object.entries(messages).map(([id, message]) => (
        <p key={id} role="status" aria-live="polite" className={`mt-2 text-ui ${message.ok ? "text-ink" : "text-danger"}`}>
          {message.text}
        </p>
      ))}
    </section>
  );
}
