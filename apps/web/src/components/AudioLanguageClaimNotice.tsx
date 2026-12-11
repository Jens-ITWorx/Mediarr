import { useRouter } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { canOperate, isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { readAudioLanguageClaim, audioLanguageClaimSearchPath } from "../lib/audio-language-claim.js";
import { languageName } from "../lib/file-languages.js";
import { formatDateTime } from "../lib/format.js";
import { readUiLocale } from "../i18n/locale.js";
import { t } from "../i18n/messages.js";
import { Button } from "./ui/index.js";
import { UiIcon } from "./UiIcon.js";

export function AudioLanguageClaimNotice({ value, search, readReady }: { value: unknown; search: unknown; readReady: boolean }) {
  const claim = readReady ? readAudioLanguageClaim(value) : null;
  if (claim?.state !== "mismatch") return null;
  const label = (tag: string) => languageName(tag, readUiLocale()) ?? tag.toUpperCase();
  return <div className="mb-2 space-y-1 border-l-2 border-warning pl-3 text-meta text-ink-2">
    <p role="note" className="flex items-start gap-1 text-warning"><UiIcon name="translate" className="text-ui" />{t("audioLanguageClaim.mismatch", { claimed: label(claim.claimedLanguage!), measured: label(claim.measuredLanguages[0]!) })}</p>
    <p>{t("audioLanguageClaim.analyzed", { date: formatDateTime(claim.analyzedAt!) })}</p>
    <p className="text-ink-3">{t("audioLanguageClaim.scope")}</p>
    <ReplacementSearch search={search} />
  </div>;
}
function ReplacementSearch({ search }: { search: unknown }) {
  const router = useRouter(), qc = useQueryClient(), session = useSession();
  const scope = mixedReadScope(session.isSuccess ? session.data : undefined), path = audioLanguageClaimSearchPath(search);
  if (!scope || !session.isSuccess || session.fetchStatus !== "idle" || !canOperate(session.data?.user.role)) return null;
  if (!path) return <p className="text-ink-3">{t("audioLanguageClaim.targetUnknown")}</p>;
  return <Button variant="secondary" className="text-meta" onClick={() => {
    if (isCurrentMixedReadScope(qc, scope) && qc.getQueryState(["session"])?.fetchStatus === "idle" && canOperate(qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role)) router.history.push(path);
  }}>{t("audioLanguageClaim.search")}</Button>;
}
