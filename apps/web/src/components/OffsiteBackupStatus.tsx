import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import { Button } from "./ui/index.js";
import { t } from "../i18n/messages.js";
import { useSession, mixedReadScope, isCurrentMixedReadScope } from "../auth.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { OffsiteBackupSettings } from "./OffsiteBackupSettings.js";

interface OffsiteOutcome {
  at: string;
  ok: boolean;
  name?: string;
  key?: string;
  error?: string;
}

export type OffsiteView =
  | { configured: false; unavailable?: boolean }
  | {
      configured: true;
      target: { endpoint: string; bucket: string; prefix: string; region: string };
      status: { lastUpload: OffsiteOutcome | null; lastVerify: OffsiteOutcome | null };
    };

/** One sentence per outcome: what happened, when, and for which backup. */
export function describeOffsiteOutcome(kind: "upload" | "verify", outcome: OffsiteOutcome | null) {
  if (!outcome)
    return kind === "upload" ? t("offsiteBackupStatus.noOffsiteUploadYet") : t("offsiteBackupStatus.noOffsiteCopyHasBeen");
  const subject = outcome.name ?? outcome.key ?? "backup";
  if (!outcome.ok)
    return t("residual.value0_failed_value1_value2_a0816a", { value0: kind === "upload" ? t("residual.upload_865e89") : t("residual.verification_7140f4"), value1: formatDateTime(outcome.at), value2: outcome.error ?? t("residual.unknown_error_3e4443") });
  return kind === "upload"
    ? t("offsiteBackupStatus.lastUpload", { subject, formatDateTime: formatDateTime(outcome.at) })
    : t("offsiteBackupStatus.lastVerifiedDownloadedDecryptedAnd", { subject, formatDateTime: formatDateTime(outcome.at) });
}

/** Encrypted offsite target status with guarded upload/verify and target settings. */
export function OffsiteBackupStatus({
  offsite,
  newestBackup,
  disabled,
}: {
  offsite: OffsiteView | undefined;
  newestBackup: string | null;
  disabled: boolean;
}) {
  const session = useSession(), scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope || session.data?.user.role !== "admin") return null;
  return <ScopedOffsiteStatus key={JSON.stringify(scope)} offsite={offsite} newestBackup={newestBackup} disabled={disabled} scope={scope} />;
}
function ScopedOffsiteStatus({ offsite, newestBackup, disabled, scope }: { offsite: OffsiteView | undefined; newestBackup: string | null; disabled: boolean; scope: readonly [string, boolean] }) {
  const qc = useQueryClient();
  const mode = useObserveMode();
  const current = () => isCurrentMixedReadScope(qc, scope) && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === "admin";
  const blocked = disabled || !mode.mutationsAllowed;
  const refresh = () => qc.invalidateQueries({ queryKey: ["backups"] });
  const upload = useMutation({
    mutationFn: (name: string) => {
      if (!current() || blocked || !offsite?.configured) throw new Error(t("offsiteBackupStatus.theOffsiteRequestFailed"));
      return api<{ key: string }>(`/system/backups/${encodeURIComponent(name)}/offsite`, {
        method: "POST",
      });
    },
    onSettled: refresh,
  });
  const verify = useMutation({
    mutationFn: () => {
      if (!current() || blocked || !offsite?.configured) throw new Error(t("offsiteBackupStatus.theOffsiteRequestFailed"));
      return api<{ name: string }>("/system/backups/offsite/verify", {
        method: "POST",
        body: JSON.stringify({}),
      });
    },
    onSettled: refresh,
  });
  const lastUpload = offsite?.configured ? offsite.status.lastUpload : null;
  const lastVerify = offsite?.configured ? offsite.status.lastVerify : null;
  const healthy = lastUpload?.ok === true && lastVerify?.ok === true;
  const error = upload.error ?? verify.error;
  return (
    <>{!offsite ? null : !offsite.configured ? <p className="my-1 border-l-2 border-rule py-1 pl-3 text-ui text-ink-3" role={offsite.unavailable ? "alert" : undefined}>{t(offsite.unavailable ? "offsiteSettings.unavailable" : "offsiteBackupStatus.offsiteBackupIsNotConfigured")}</p> : <div
      className={`my-1 border-l-2 py-1 pl-3 text-ui ${healthy ? "border-success" : "border-warning"}`}
    >
      <p className="font-medium text-ink">{t("offsiteBackupStatus.encryptedOffsiteCopy", { bucket: offsite.target.bucket, prefix: offsite.target.prefix, host: new URL(offsite.target.endpoint).host })}
      </p>
      <p role="status" className="text-ink-2">
        {describeOffsiteOutcome("upload", lastUpload)}{" "}
        {describeOffsiteOutcome("verify", lastVerify)}
      </p>
      {error && (
        <p role="alert" className="text-danger">
          {t("offsiteBackupStatus.theOffsiteRequestFailed")}
        </p>
      )}
      <div className="mt-1 flex flex-wrap gap-2">
        <Button
          onClick={() => newestBackup && upload.mutate(newestBackup)}
          disabled={blocked || !newestBackup || upload.isPending || verify.isPending}
        >
          {upload.isPending ? t("offsiteBackupStatus.uploading") : t("offsiteBackupStatus.uploadNewestBackup")}
        </Button>
        <Button
          onClick={() => verify.mutate()}
          disabled={blocked || upload.isPending || verify.isPending}
        >
          {verify.isPending ? t("offsiteBackupStatus.verifyingOffsite") : t("offsiteBackupStatus.verifyLatestOffsiteCopy")}
        </Button>
      </div>
    </div>}<OffsiteBackupSettings disabled={disabled || !offsite || upload.isPending || verify.isPending} recoveryRequired={offsite?.configured === false && offsite.unavailable === true} /></>
  );
}
