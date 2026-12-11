import { useId, useState, type FormEvent } from "react";
import { useMutation } from "@tanstack/react-query";
import { t } from "../i18n/messages.js";
import { api, ApiRequestError } from "../lib/api.js";
import { Button, TextInput } from "./ui/index.js";

/**
 * ST107 (owner decision 2026-11-11): download one backup after re-entering the password. The server
 * answers with a single-use ticket that lives one minute; the browser then fetches the file with the
 * session cookie. The password is sent once and never kept.
 */
export function BackupDownloadButton({ name, disabled }: { name: string; disabled: boolean }) {
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState("");
  const id = useId();
  const ticket = useMutation({
    mutationFn: (secret: string) =>
      api<{ ticket: string }>(`/system/backups/${encodeURIComponent(name)}/download-ticket`, {
        method: "POST",
        body: JSON.stringify({ password: secret }),
      }),
    onSuccess: ({ ticket: value }) => {
      setPassword("");
      setOpen(false);
      const link = document.createElement("a");
      link.href = `/api/v1/system/backups/${encodeURIComponent(name)}/download?ticket=${encodeURIComponent(value)}`;
      link.rel = "noopener";
      document.body.append(link);
      link.click();
      link.remove();
    },
  });
  if (!open)
    return (
      <Button onClick={() => setOpen(true)} disabled={disabled}>
        {t("st107.download")}
      </Button>
    );
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (password) ticket.mutate(password);
  };
  const wrong = ticket.error instanceof ApiRequestError && ticket.error.status === 403;
  return (
    <form onSubmit={submit} className="flex flex-wrap items-center gap-2">
      <label htmlFor={id} className="text-meta text-ink-2">
        {t("st107.password")}
      </label>
      <TextInput
        id={id}
        type="password"
        autoComplete="current-password"
        value={password}
        onChange={(event) => setPassword(event.target.value)}
        autoFocus
      />
      <Button type="submit" variant="primary" disabled={!password || ticket.isPending}>
        {t("st107.confirmDownload")}
      </Button>
      <Button
        onClick={() => {
          setOpen(false);
          setPassword("");
          ticket.reset();
        }}
      >
        {t("systemPage.cancel")}
      </Button>
      {ticket.isError && (
        <p role="alert" className="w-full text-meta text-danger">
          {wrong ? t("st107.wrongPassword") : t("st107.downloadFailed")}
        </p>
      )}
    </form>
  );
}
