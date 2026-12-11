import { readNativeQualityPolicy, type ProfileTranslationPayload } from "../lib/arr-profile-translation.js";
import { t } from "../i18n/messages.js";

/** Explicit imported evidence; the native ladder is never reconstructed from source IDs or names. */
export function NativeQualityPolicyReview({ payload }: { payload: ProfileTranslationPayload | undefined }) {
  const policy = readNativeQualityPolicy(payload?.translation?.qualityPolicy);
  if (!policy) return null;
  const allowed = new Set(payload?.allowed ?? []);
  return <section aria-label={t("nativeQualityReview.title")} className="mt-3 space-y-2 text-meta">
    <p className="font-medium text-ink">{t("nativeQualityReview.title")}</p>
    <p className="text-warning">{t("nativeQualityReview.noParity")}</p>
    <p className="text-ink-2">{t("nativeQualityReview.order")}: {policy.defaultOrder.join(" → ")}</p>
    <p className="text-ink-2">{t("nativeQualityReview.missing")}: {policy.unrepresentedNativeQualities.length ? policy.unrepresentedNativeQualities.join(", ") : t("nativeQualityReview.none")}</p>
    <p className="text-ink-3">{t("nativeQualityReview.sourceFlags")}</p>
    <div className="overflow-x-auto"><table className="w-full text-left text-meta"><caption className="sr-only">{t("nativeQualityReview.mapping")}</caption><thead><tr className="border-b border-rule"><th scope="col" className="py-2 pr-3">{t("nativeQualityReview.source")}</th><th scope="col" className="pr-3">{t("nativeQualityReview.sourceEnabled")}</th><th scope="col" className="pr-3">{t("nativeQualityReview.native")}</th><th scope="col">{t("nativeQualityReview.appliedEnabled")}</th></tr></thead><tbody>
      {policy.sourceLeaves.map((leaf, index) => <tr key={`${leaf.id}:${index}`} className="border-b border-rule"><th scope="row" className="py-2 pr-3 font-medium">{leaf.name} · #{leaf.id}</th><td className="pr-3">{t(leaf.allowed ? "nativeQualityReview.yes" : "nativeQualityReview.no")}</td><td className="pr-3">{leaf.nativeQuality ?? t("nativeQualityReview.unmapped")}</td><td>{t(leaf.nativeQuality && allowed.has(leaf.nativeQuality) && !policy.unrepresentedNativeQualities.includes(leaf.nativeQuality) ? "nativeQualityReview.yes" : "nativeQualityReview.no")}</td></tr>)}
    </tbody></table></div>
    {policy.sourceGroups.length > 0 && <><p className="text-warning">{t("nativeQualityReview.groups")}</p><ul className="list-disc space-y-1 pl-5 text-ink-2">{policy.sourceGroups.map((group, index) => <li key={`${group.id}:${index}`}>{t("nativeQualityReview.group", { id: group.id, members: group.qualityIds.map(id => `#${id}`).join(", "), enabled: group.allowed === null ? t("status.unknown") : t(group.allowed ? "nativeQualityReview.yes" : "nativeQualityReview.no") })}</li>)}</ul></>}
    {policy.notes.length > 0 && <ul className="list-disc space-y-1 pl-5 text-ink-3">{policy.notes.map((note, index) => <li key={index}>{note}</li>)}</ul>}
  </section>;
}
