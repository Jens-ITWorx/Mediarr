import { useQuery, useQueryClient } from "@tanstack/react-query";
import { isCurrentMixedReadScope } from "../auth.js";
import { api } from "../lib/api.js";
import { plainSlotLine } from "../lib/add-profile-plain.js";
import { heroSetup, readHeroProfileCatalogs, type HeroProfileCatalogs } from "../lib/video-hero-clarity.js";
import { t } from "../i18n/messages.js";
import { QueryErrorState } from "./ui/index.js";

export function useHeroProfileCatalogs(kind: "movie" | "series", assignment: string | null | undefined, scope: readonly [string, boolean], role: string, enabled: boolean) {
  const qc = useQueryClient();
  return useQuery({ queryKey: ["edit-representation-profiles", kind, "hero", assignment, ...scope, role], enabled,
    queryFn: async ({ signal }) => {
      const current = () => enabled && isCurrentMixedReadScope(qc, scope) && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === role;
      if (!current()) throw new Error(t("videoClarity.invalidEvidence"));
      const [setups, qualities, subtitles] = await Promise.all([
        api<unknown>(`/representation-profiles?domain=${kind}`, { signal }), api<unknown>("/policy/profiles", { signal }), api<unknown>("/subtitles/profiles", { signal }),
      ]);
      signal.throwIfAborted();
      if (!current()) throw new Error(t("videoClarity.invalidEvidence"));
      return readHeroProfileCatalogs(setups, qualities, subtitles, kind);
    }, retry: false, staleTime: Infinity, refetchOnMount: "always", refetchOnWindowFocus: false, refetchOnReconnect: false,
  });
}

export function HeroProfileIntent({ kind, assignment, catalogs, pending, error, retry }: {
  kind: "movie" | "series"; assignment: string | null | undefined; catalogs: HeroProfileCatalogs | undefined; pending: boolean; error: Error | null; retry: () => void;
}) {
  const setup = catalogs ? heroSetup(catalogs, assignment) : null;
  return <div className="min-w-0 space-y-2 rounded-control border border-rule p-2">
    <h3 className="font-medium">{t("videoClarity.setupTitle")}</h3>
    <p className="text-ink-3">{t("videoClarity.setupIntent")}</p>
    {error ? <QueryErrorState error={error} onRetry={retry} code="HERO-PROFILE" /> : pending || !catalogs ? <p role="status">{t("heroLanguage.loading")}</p> : !setup ? <p>{t("videoClarity.setupUnknown")}</p> : <>
      <p>{setup.name} · {t(assignment === null ? "videoClarity.inherited" : "videoClarity.assigned")}</p>
      {setup.slots.length === 0 && <p>{t("videoClarity.noSlots")}</p>}
      {setup.slots.map(slot => <div key={slot.key} className="min-w-0 space-y-1 break-words"><h4 className="font-medium">{slot.label || slot.key}</h4>
        <p>{plainSlotLine(slot, kind, catalogs.qualities, catalogs.subtitles) ?? t("videoClarity.profileUnknown")}</p>
        {(!catalogs.qualities.some(profile => slot.qualityProfileId === null ? profile.isDefault : profile.id === slot.qualityProfileId)) && <p>{t("videoClarity.profileUnknown")}</p>}
        {slot.lifecycle?.subtitlesEnabled !== false && (slot.lifecycle?.subtitleProfileId ? !catalogs.subtitles.some(profile => profile.id === slot.lifecycle?.subtitleProfileId) : !catalogs.subtitles.some(profile => profile.isDefault)) && <p>{t("videoClarity.subtitleUnknown")}</p>}
      </div>)}
    </>}
  </div>;
}
