import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { Button } from "./ui/index.js";

interface DiscoveredApp {
  app: string;
  container: string;
  image: string;
  running: boolean;
  internalUrl: string | null;
  publishedPort: number | null;
}

/**
 * Apps usually sit on their own Docker network, so the address that works is this server's address
 * (the one the browser uses) with the app's published port; the container name is the fallback.
 */
export function suggestedUrl(found: Pick<DiscoveredApp, "publishedPort" | "internalUrl">, location: Pick<Location, "protocol" | "hostname"> = window.location): string {
  if (found.publishedPort !== null) return `http://${location.hostname}:${found.publishedPort}`;
  return found.internalUrl ?? "";
}

type DiscoveryResponse ={ available: false } | { available: true; apps: DiscoveredApp[]; unreachable?: true };

/**
 * SN066: the *arr apps found as containers on this host (through a read-only socket proxy the
 * operator set up). Choosing one only fills the form; nothing is contacted until Preview.
 */
export function ArrDiscovery({ onUse }: { onUse: (app: string, url: string) => void }) {
  const [requested, setRequested] = useState(false);
  const query = useQuery({
    queryKey: ["migration-discover"],
    queryFn: () => api<DiscoveryResponse>("/migration/discover"),
    enabled: requested,
    staleTime: 30_000,
  });
  const data = query.data;
  return (
    <div className="w-full space-y-2 text-meta">
      <Button variant="ghost" onClick={() => (requested ? void query.refetch() : setRequested(true))} disabled={query.isFetching}>
        {query.isFetching ? t("sn066.searching") : t("sn066.find")}
      </Button>
      {data && !data.available && <p className="text-ink-3">{t("sn066.unavailable")}</p>}
      {data?.available && data.unreachable && <p role="alert" className="text-danger">{t("sn066.unreachable")}</p>}
      {data?.available && !data.unreachable && data.apps.length === 0 && <p className="text-ink-3">{t("sn066.none")}</p>}
      {data?.available && data.apps.length > 0 && (
        <ul className="space-y-1">
          {data.apps.map((found) => (
            <li key={found.container} className="flex flex-wrap items-center gap-2 text-ink-2">
              <span className="font-medium">{found.app}</span>
              <span className="text-ink-3">{found.container}</span>
              {!found.running && <span className="text-warning">{t("sn066.stopped")}</span>}
              {(found.publishedPort !== null || found.internalUrl) && (
                <Button variant="ghost" onClick={() => onUse(found.app, suggestedUrl(found))}>
                  {t("sn066.use")}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
