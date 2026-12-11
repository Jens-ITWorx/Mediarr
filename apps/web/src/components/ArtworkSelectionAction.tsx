import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import type { ArtworkDomain } from "../lib/artwork-selection.js";
import { ArtworkChooser } from "./ArtworkChooser.js";
import { Button } from "./ui/index.js";
import { UiIcon } from "./UiIcon.js";
import { t } from "../i18n/messages.js";

export function artworkRefreshKeys(domain: ArtworkDomain, id: string): string[][] {
  return [[domain, id], [domain === "series" ? "series" : `${domain}s`]];
}

export function ArtworkSelectionAction({
  domain,
  identityId,
  title,
  detailReady,
}: {
  domain: ArtworkDomain;
  identityId: string;
  title: string;
  detailReady: boolean;
}) {
  const session = useSession();
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  if (session.data?.user.role !== "admin") return null;
  return (
    <>
      <Button variant="secondary" disabled={!detailReady} onClick={() => setOpen(true)}>
        <UiIcon name="image" />{t("artworkSelectionAction.chooseArtwork")}</Button>
      {open && (
        <ArtworkChooser
          key={`${domain}:${identityId}`}
          domain={domain}
          identityId={identityId}
          title={title}
          onClose={() => setOpen(false)}
          onApplied={() => {
            setOpen(false);
            for (const queryKey of artworkRefreshKeys(domain, identityId)) {
              void client.invalidateQueries({ queryKey });
            }
          }}
        />
      )}
    </>
  );
}
