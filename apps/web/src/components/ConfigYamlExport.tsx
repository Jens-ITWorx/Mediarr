import { useId, useState, type ChangeEvent } from "react";
import { useMutation } from "@tanstack/react-query";
import { ApiRequestError, api } from "../lib/api.js";
import { selectConfigBundle, type ConfigExportCategory } from "../lib/config-export-categories.js";
import { looksLikeConfigYaml, toReadableYaml, yamlLineDiff, type LineDiff } from "../lib/config-yaml.js";
import { t } from "../i18n/messages.js";
import { Button, TextInput } from "./ui/index.js";

const MAX_SHOWN = 200;

async function currentYaml(categories: ReadonlySet<ConfigExportCategory>): Promise<string> {
  const full = await api<Record<string, unknown>>("/config/export", { method: "POST" });
  return toReadableYaml(selectConfigBundle(full, categories), t("configYaml.header", { at: new Date().toISOString() }));
}

/**
 * FE085: the same export as readable YAML (secrets stay references, as in the JSON export) and a
 * comparison with an earlier YAML export, so changes are visible and the file can live in your
 * own version control.
 */
export function ConfigYamlExport({ categories }: { categories: ReadonlySet<ConfigExportCategory> }) {
  const fileId = useId();
  const [fileError, setFileError] = useState<string | null>(null);
  const [diff, setDiff] = useState<LineDiff | null>(null);
  const download = useMutation({
    mutationFn: () => currentYaml(categories),
    onSuccess: (yaml) => {
      const url = URL.createObjectURL(new Blob([yaml], { type: "application/yaml" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = `mediarr-config-${new Date().toISOString().slice(0, 10)}.yaml`;
      link.click();
      URL.revokeObjectURL(url);
    },
  });
  const compare = useMutation({
    mutationFn: async (previous: string) => yamlLineDiff(previous, await currentYaml(categories)),
    onSuccess: setDiff,
  });
  const onFile = async (event: ChangeEvent<HTMLInputElement>) => {
    setFileError(null);
    setDiff(null);
    compare.reset();
    const file = event.currentTarget.files?.[0];
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) {
      setFileError(t("configYaml.tooLarge"));
      return;
    }
    const text = await file.text();
    if (!looksLikeConfigYaml(text)) {
      setFileError(t("configYaml.notYaml"));
      return;
    }
    compare.mutate(text);
  };
  const error = download.error ?? compare.error;
  return (
    <div className="mt-3 grid gap-2">
      <div className="flex flex-wrap items-center gap-3">
        <Button onClick={() => download.mutate()} disabled={download.isPending || categories.size === 0}>
          {download.isPending ? t("configYaml.exporting") : t("configYaml.export")}
        </Button>
        <label htmlFor={fileId} className="text-ui text-ink-2">{t("configYaml.compareLabel")}</label>
        <TextInput
          id={fileId}
          type="file"
          accept=".yaml,.yml,application/yaml,text/yaml"
          onChange={(event) => void onFile(event)}
          disabled={categories.size === 0 || compare.isPending}
          className="max-w-xs text-meta"
        />
      </div>
      <p className="text-meta text-ink-3">{t("configYaml.hint")}</p>
      {fileError && <p role="alert" className="text-ui text-danger">{fileError}</p>}
      {error && (
        <p role="alert" className="text-ui text-danger">
          {error instanceof ApiRequestError ? error.message : t("configYaml.failed")}
        </p>
      )}
      {compare.isPending && <p role="status" className="text-meta text-ink-3">{t("configYaml.comparing")}</p>}
      {diff && (
        <div className="rounded-control border border-rule p-3 text-ui" role="status">
          {diff.added.length === 0 && diff.removed.length === 0 ? (
            <p className="text-ink">{t("configYaml.same")}</p>
          ) : (
            <>
              <p className="text-ink">{t("configYaml.summary", { added: diff.added.length, removed: diff.removed.length, unchanged: diff.unchanged })}</p>
              {diff.removed.length > 0 && (
                <section aria-label={t("configYaml.removedLabel")} className="mt-2">
                  <h4 className="text-meta font-medium text-ink-2">{t("configYaml.removedLabel")}</h4>
                  <ul className="mt-1 grid gap-0.5">
                    {diff.removed.slice(0, MAX_SHOWN).map((line, index) => (
                      <li key={`r${index}`} className="whitespace-pre-wrap break-all text-meta text-danger">− {line}</li>
                    ))}
                  </ul>
                </section>
              )}
              {diff.added.length > 0 && (
                <section aria-label={t("configYaml.addedLabel")} className="mt-2">
                  <h4 className="text-meta font-medium text-ink-2">{t("configYaml.addedLabel")}</h4>
                  <ul className="mt-1 grid gap-0.5">
                    {diff.added.slice(0, MAX_SHOWN).map((line, index) => (
                      <li key={`a${index}`} className="whitespace-pre-wrap break-all text-meta text-success">+ {line}</li>
                    ))}
                  </ul>
                </section>
              )}
              {(diff.added.length > MAX_SHOWN || diff.removed.length > MAX_SHOWN) && (
                <p className="mt-2 text-meta text-ink-3">{t("configYaml.truncated", { max: MAX_SHOWN })}</p>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
