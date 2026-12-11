import { useMutation } from "@tanstack/react-query";
import { useRef } from "react";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { Button, FileInput } from "./ui/index.js";

interface QualityBasis {
  name: string;
  allowed: string[];
  cutoff: string;
  qualityGroups?: string[][] | null;
  sizeLimits?: Record<
    string,
    | { unit: "MiB/min"; min?: number; preferred?: number; max?: number }
    | { unit?: "GiB"; minGb?: number; prefGb?: number; maxGb?: number }
  >;
}

interface Preview {
  reportId: string;
  digest: string;
  profiles: QualityBasis[];
}

interface Applied {
  restorePointId: string;
  profiles: { id: string; name: string }[];
}

const endpoint = "/migration/arr/quality-bases";
const basisFields = new Set(["name", "allowed", "cutoff", "qualityGroups", "sizeLimits"]);

async function readBasisFile(file: File) {
  try {
    if (file.size > 256 * 1024) throw new Error();
    const parsed: unknown = JSON.parse(await file.text());
    if (!parsed || typeof parsed !== "object" || !("profiles" in parsed)) throw new Error();
    if (
      Object.keys(parsed).length !== 1 ||
      !Array.isArray(parsed.profiles) ||
      !parsed.profiles.length ||
      parsed.profiles.some(
        (profile: unknown) =>
          !profile ||
          typeof profile !== "object" ||
          Array.isArray(profile) ||
          Object.keys(profile).some((field) => !basisFields.has(field))
      )
    )
      throw new Error();
    return parsed;
  } catch {
    throw new Error(t("arrQualityBases.invalidFile"));
  }
}

export function ArrQualityBases() {
  const pendingApply = useRef(false);
  const preview = useMutation({
    mutationFn: async (file: File) =>
      api<Preview>(`${endpoint}/preview`, {
        method: "POST",
        body: JSON.stringify(await readBasisFile(file)),
      }),
  });
  const apply = useMutation({
    mutationFn: (proof: Pick<Preview, "reportId" | "digest">) =>
      api<Applied>(`${endpoint}/apply`, {
        method: "POST",
        body: JSON.stringify(proof),
      }),
    onSettled: () => {
      pendingApply.current = false;
    },
  });
  const plan = preview.data;
  const error = preview.error ?? apply.error;

  return (
    <details className="mt-3 rounded-control border border-rule p-3 text-ui">
      <summary className="cursor-pointer font-medium">{t("arrQualityBases.title")}</summary>
      <p className="my-2 text-ink-2">{t("arrQualityBases.hint")}</p>
      <label className="flex flex-wrap items-center gap-2">
        <span>{t("arrQualityBases.file")}</span>
        <FileInput
          accept="application/json,.json"
          className="max-w-full"
          disabled={preview.isPending || apply.isPending}
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (!file || pendingApply.current || preview.isPending) return;
            apply.reset();
            preview.mutate(file);
          }}
        />
      </label>
      {preview.isPending && <p role="status">{t("configTransfer.previewingTheImport")}</p>}
      {error && (
        <p role="alert" className="mt-2 text-danger">
          {error.message}
        </p>
      )}
      {plan && (
        <>
          <ul className="my-2 divide-y divide-rule">
            {plan.profiles.map((profile) => (
              <li key={profile.name} className="py-2">
                <p className="break-words font-medium">{profile.name}</p>
                <p>{t("arrQualityBases.allowed", { qualities: profile.allowed.join(", ") })}</p>
                <p>{t("arrQualityBases.cutoff", { quality: profile.cutoff })}</p>
                <p className="text-ink-2">
                  {profile.qualityGroups
                    ? t("arrQualityBases.order", {
                        groups: profile.qualityGroups.map((group) => group.join(" = ")).join(" → "),
                      })
                    : t("arrQualityBases.defaultOrder")}
                </p>
                {Object.entries(profile.sizeLimits ?? {}).map(([quality, bound]) => {
                  const unit = bound.unit ?? "GiB";
                  const [min, preferred, max] =
                    bound.unit === "MiB/min"
                      ? [bound.min, bound.preferred, bound.max]
                      : [bound.minGb, bound.prefGb, bound.maxGb];
                  return (
                    <p key={quality} className="flex flex-wrap gap-x-1.5 text-ink-2">
                      <span>{quality}</span>
                      {min !== undefined && (
                        <span>{t("arrQualityBases.minimum", { value: min, unit })}</span>
                      )}
                      {preferred !== undefined && (
                        <span>{t("arrQualityBases.preferred", { value: preferred, unit })}</span>
                      )}
                      {max !== undefined && (
                        <span>{t("arrQualityBases.maximum", { value: max, unit })}</span>
                      )}
                    </p>
                  );
                })}
              </li>
            ))}
          </ul>
          <Button
            variant="primary"
            disabled={preview.isPending || apply.isPending || apply.isError || apply.isSuccess}
            aria-busy={apply.isPending}
            onClick={() => {
              if (pendingApply.current) return;
              pendingApply.current = true;
              apply.mutate({ reportId: plan.reportId, digest: plan.digest });
            }}
          >
            {t("arrQualityBases.apply")}
          </Button>
        </>
      )}
      {apply.data && (
        <div role="status" className="mt-2 text-success">
          <p>{t("arrQualityBases.created", { count: apply.data.profiles.length })}</p>
          <p>{t("arrQualityBases.restorePoint", { id: apply.data.restorePointId })}</p>
        </div>
      )}
    </details>
  );
}
