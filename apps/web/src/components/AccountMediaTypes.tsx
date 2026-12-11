import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { ACCOUNT_MEDIA_TYPES, accountMediaTypes, mediaTypesToSave, type AccountMediaType } from "../lib/account-media-types.js";
import { t } from "../i18n/messages.js";
import { Button, FormField, SelectInput, Toggle } from "./ui/index.js";

/**
 * SN097: per account, which media types appear in its menu, search and Start — separate from the
 * Adult permission. Presentation only: the account can still open a page by its address, and the
 * text says so instead of pretending it is an access control.
 */
export function AccountMediaTypes({ users }: { users: { id: string; username: string; mediaTypes?: string[] | null }[] }) {
  const qc = useQueryClient();
  const [userId, setUserId] = useState(users[0]?.id ?? "");
  const user = users.find((entry) => entry.id === userId) ?? users[0];
  const stored = accountMediaTypes(user?.mediaTypes) ?? [...ACCOUNT_MEDIA_TYPES];
  const [draft, setDraft] = useState<AccountMediaType[] | null>(null);
  const selected = draft ?? stored;
  const save = useMutation({
    mutationFn: () =>
      api<{ mediaTypes: string[] | null }>(`/admin/users/${encodeURIComponent(user!.id)}/media-types`, {
        method: "PUT",
        body: JSON.stringify({ mediaTypes: mediaTypesToSave(selected) }),
      }),
    onSuccess: () => {
      setDraft(null);
      void qc.invalidateQueries({ queryKey: ["admin", "users"] });
      void qc.invalidateQueries({ queryKey: ["session"] });
    },
  });
  if (!user) return null;
  const dirty = draft !== null && JSON.stringify([...draft].sort()) !== JSON.stringify([...stored].sort());
  return (
    <section aria-labelledby="account-media-types" className="mt-6 border-t border-rule pt-4">
      <h3 id="account-media-types" className="text-ui font-semibold">{t("sn097.title")}</h3>
      <p className="mt-1 text-meta text-ink-3">{t("sn097.hint")}</p>
      <div className="mt-3 max-w-sm">
        <FormField label={t("sn097.account")} htmlFor="account-media-types-user">
          <SelectInput
            id="account-media-types-user"
            value={user.id}
            onChange={(event) => {
              setUserId(event.target.value);
              setDraft(null);
              save.reset();
            }}
          >
            {users.map((entry) => (
              <option key={entry.id} value={entry.id}>{entry.username}</option>
            ))}
          </SelectInput>
        </FormField>
      </div>
      <div role="group" aria-label={t("sn097.types")} className="mt-3 grid gap-2 sm:grid-cols-2">
        {ACCOUNT_MEDIA_TYPES.map((type) => (
          <Toggle
            key={type}
            id={`media-type-${type}`}
            label={t(`sn097.type.${type}`)}
            checked={selected.includes(type)}
            // at least one media type stays: an empty menu helps nobody
            disabled={selected.length === 1 && selected.includes(type)}
            onChange={(checked) =>
              setDraft(checked ? [...selected, type] : selected.filter((entry) => entry !== type))
            }
          />
        ))}
      </div>
      <p className="mt-2 text-meta text-ink-2">
        {mediaTypesToSave(selected) === null ? t("sn097.all") : t("sn097.some", { count: selected.length })}
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button variant="primary" disabled={!dirty || save.isPending} onClick={() => save.mutate()}>
          {save.isPending ? t("sn097.saving") : t("sn097.save")}
        </Button>
        {dirty && <Button variant="ghost" onClick={() => setDraft(null)}>{t("sn097.cancel")}</Button>}
        {save.isSuccess && !dirty && <span role="status" className="text-meta text-success">{t("sn097.saved", { username: user.username })}</span>}
        {save.isError && <span role="alert" className="text-meta text-danger">{save.error.message}</span>}
      </div>
    </section>
  );
}
