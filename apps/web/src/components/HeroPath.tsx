import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { hasActiveDownload, pollWhileActive } from "../lib/polling.js";
import { titlePathState } from "../lib/title-path.js";
import { TitlePath } from "./TitlePath.js";

export interface TransferActivity {
  id: string;
  title: string;
  status: string;
  progress: number | null;
  failureReason: string | null;
  grabbedAt: string;
  completedAt: string | null;
}

/** One title's grabs; the hero and the evidence section share this query (one request). */
export function useTitleTransfers(resourceRef: string) {
  return useQuery({
    queryKey: ["downloads", resourceRef],
    queryFn: () =>
      api<{ downloads: TransferActivity[] }>(
        `/downloads?resourceRef=${encodeURIComponent(resourceRef)}&limit=20`
      ),
    refetchInterval: pollWhileActive(hasActiveDownload, 15_000),
  });
}

/** The path on the hero; it stays away until the transfers are read, rather than guess a place. */
export function HeroPath({
  resourceRef,
  complete,
  monitored,
  held,
}: {
  resourceRef: string;
  complete: boolean;
  monitored: boolean;
  held: boolean;
}) {
  const transfers = useTitleTransfers(resourceRef);
  if (!transfers.data?.downloads) return <div className="h-16 border-t border-rule" aria-hidden="true" />;
  return (
    <TitlePath
      state={titlePathState({ complete, monitored, held, transfers: transfers.data.downloads })}
    />
  );
}
