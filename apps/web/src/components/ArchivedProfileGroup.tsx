import { t } from "../i18n/messages.js";
import type { ArchiveProfile } from "../lib/profile-archive-flow.js";
import { Button } from "./ui/index.js";
export function ArchivedProfileGroup({ profiles, unknownCount, navigationDisabled, restoreDisabled, onOpen, onRestore }: {
  profiles: readonly ArchiveProfile[]; unknownCount: number; navigationDisabled: boolean; restoreDisabled: boolean; onOpen: (id: string) => void; onRestore: (profile: ArchiveProfile) => void;
}) {
  return <div className="mb-4 min-w-0">
    {unknownCount > 0 && <p role="alert" className="text-meta text-warning">{t("archiveGroup.unknown", { count: unknownCount })}</p>}
    <details className="min-w-0 rounded-control border border-rule p-3">
      <summary className="cursor-pointer text-ui font-medium">{t("archiveGroup.title", { count: profiles.length })}</summary>
      {profiles.length === 0 ? <p className="mt-2 text-meta text-ink-3">{t("archiveGroup.empty")}</p> : <ul className="mt-2 divide-y divide-rule">{profiles.map(profile => <li key={profile.id} className="flex min-w-0 flex-wrap items-center justify-between gap-2 py-2">
        <span className="min-w-0 break-words text-ui">{profile.name}</span>
        <div className="flex flex-wrap gap-2">
          <Button variant="ghost" disabled={navigationDisabled} aria-label={t("archiveGroup.openNamed", { name: profile.name })} onClick={() => onOpen(profile.id)}>{t("archiveGroup.open")}</Button>
          <Button disabled={restoreDisabled} aria-label={t("archiveGroup.restoreNamed", { name: profile.name })} onClick={() => onRestore(profile)}>{t("policyExperience.restoreProfile")}</Button>
        </div>
      </li>)}</ul>}
    </details>
  </div>;
}
