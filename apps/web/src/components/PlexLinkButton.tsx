import { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { Button } from "./ui/index.js";

interface PlexPin {
  pinId: number;
  code: string;
  linkUrl: string;
  expiresAt: string;
}

/**
 * ST080: link this Plex integration with a code entered at plex.tv/link. The page polls the server,
 * which asks plex.tv; once linked, the token is stored server-side and never shown here.
 */
export function PlexLinkButton({ integrationId, disabled, disabledReason }: { integrationId: string; disabled: boolean; disabledReason: string }) {
  const qc = useQueryClient();
  const [pin, setPin] = useState<PlexPin | null>(null);
  const [linked, setLinked] = useState(false);
  const start = useMutation({
    mutationFn: () => api<PlexPin>(`/integrations/${encodeURIComponent(integrationId)}/plex-link`, { method: "POST" }),
    onSuccess: (value) => {
      setPin(value);
      setLinked(false);
    },
  });
  const check = useMutation({
    mutationFn: (pinId: number) =>
      api<{ linked: boolean }>(`/integrations/${encodeURIComponent(integrationId)}/plex-link/${pinId}/check`, { method: "POST" }),
    onSuccess: (result) => {
      if (!result.linked) return;
      setLinked(true);
      setPin(null);
      void qc.invalidateQueries({ queryKey: ["integrations"] });
    },
    onError: () => setPin(null),
  });
  useEffect(() => {
    if (!pin) return undefined;
    const timer = window.setInterval(() => {
      if (Date.parse(pin.expiresAt) <= Date.now()) setPin(null);
      else if (!check.isPending) check.mutate(pin.pinId);
    }, 3_000);
    return () => window.clearInterval(timer);
  }, [pin, check]);
  return (
    <div className="mt-2 text-meta">
      {pin ? (
        <p role="status" className="text-ink-2">
          {t("st080.enterCode")}{" "}
          <a className="underline" href={pin.linkUrl} target="_blank" rel="noopener noreferrer">
            plex.tv/link
          </a>
          : <span className="text-ui font-semibold tabular-nums text-ink">{pin.code}</span>
          <span className="ml-2 text-ink-3">{t("st080.waiting")}</span>
        </p>
      ) : (
        <Button onClick={() => start.mutate()} disabled={disabled || start.isPending}>
          {t("st080.link")}
        </Button>
      )}
      {disabled && disabledReason && <p className="text-meta text-ink-3">{disabledReason}</p>}
      {linked && <p role="status" className="mt-1 text-success">{t("st080.linked")}</p>}
      {(start.isError || check.isError) && <p role="alert" className="mt-1 text-danger">{t("st080.failed")}</p>}
    </div>
  );
}
