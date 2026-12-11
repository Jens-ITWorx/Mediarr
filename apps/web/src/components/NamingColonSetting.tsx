import { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { t } from "../i18n/messages.js";
import { Button, SelectInput } from "./ui/index.js";

type ColonPolicy = "delete" | "dash" | "space" | "smart";
const POLICIES: readonly ColonPolicy[] = ["dash", "smart", "delete", "space"];
const parse = (value: string | undefined): ColonPolicy =>
  POLICIES.find((policy) => policy === value) ?? "dash";
type MultiEpisodeStyle = "extend" | "repeat" | "scene" | "range" | "prefixedRange";
const STYLES: readonly MultiEpisodeStyle[] = ["extend", "repeat", "scene", "range", "prefixedRange"];
const parseStyle = (value: string | undefined): MultiEpisodeStyle | null =>
  STYLES.find((style) => style === value) ?? null;
const styleLabel = (style: MultiEpisodeStyle | null): string =>
  style === "extend"
    ? "S01E01-02-03"
    : style === "repeat"
      ? "S01E01E02E03"
      : style === "scene"
        ? "S01E01-E02-E03"
        : style === "range"
          ? "S01E01-03"
          : style === "prefixedRange"
            ? "S01E01-E03"
            : t("namingColon.styleDefault");

const policyLabel = (policy: ColonPolicy): string =>
  policy === "smart"
    ? t("namingColon.policy.smart")
    : policy === "delete"
      ? t("namingColon.policy.delete")
      : policy === "space"
        ? t("namingColon.policy.space")
        : t("namingColon.policy.dash");

/** The stored colon replacement per library; absent means Mediarr's " - ". */
export function readColonPolicies(overrides: Record<string, string> | undefined): {
  movie: ColonPolicy;
  episode: ColonPolicy;
  multiEpisodeStyle: MultiEpisodeStyle | null;
} {
  return {
    movie: parse(overrides?.movieColon),
    episode: parse(overrides?.episodeColon),
    multiEpisodeStyle: parseStyle(overrides?.multiEpisodeStyle),
  };
}

/** Radarr/Sonarr "Colon Replacement", per library, next to the naming templates. */
export function NamingColonSetting({
  overrides,
  disabledReason,
}: {
  overrides: Record<string, string> | undefined;
  disabledReason: string | null;
}) {
  const qc = useQueryClient();
  const saved = readColonPolicies(overrides);
  const [draft, setDraft] = useState(saved);
  useEffect(
    () => setDraft(readColonPolicies(overrides)),
    [overrides?.movieColon, overrides?.episodeColon, overrides?.multiEpisodeStyle]
  );
  const save = useMutation({
    mutationFn: async (body: ReturnType<typeof readColonPolicies>) => {
      const result = await api<{ ok?: boolean }>("/naming/colon", {
        method: "PUT",
        body: JSON.stringify(body),
      });
      if (result?.ok !== true) throw new Error(t("studioPage.unverifiedNamingSaveAcknowledgementReloa"));
      return body;
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ["naming-templates"] }),
  });
  const changed =
    draft.movie !== saved.movie ||
    draft.episode !== saved.episode ||
    draft.multiEpisodeStyle !== saved.multiEpisodeStyle;
  const select = (library: "movie" | "episode", label: string) => (
    <label className="flex min-w-0 flex-col gap-1 text-meta text-ink-3">
      {label}
      <SelectInput
        value={draft[library]}
        disabled={!overrides || save.isPending}
        onChange={(event) => {
          const value = parse(event.target.value);
          setDraft((current) => ({ ...current, [library]: value }));
          save.reset();
        }}
      >
        {POLICIES.map((policy) => (
          <option key={policy} value={policy}>
            {policyLabel(policy)}
          </option>
        ))}
      </SelectInput>
    </label>
  );
  return (
    <div className="mt-3 border-t border-rule pt-3">
      <p className="text-ui text-ink">{t("namingColon.title")}</p>
      <p className="text-meta text-ink-3">{t("namingColon.hint")}</p>
      <div className="flex flex-wrap items-end gap-2 py-2">
        {select("movie", t("namingColon.movies"))}
        {select("episode", t("namingColon.series"))}
        <label className="flex min-w-0 flex-col gap-1 text-meta text-ink-3">
          {t("namingColon.multiEpisode")}
          <SelectInput
            value={draft.multiEpisodeStyle ?? ""}
            disabled={!overrides || save.isPending}
            onChange={(event) => {
              const multiEpisodeStyle = parseStyle(event.target.value);
              setDraft((current) => ({ ...current, multiEpisodeStyle }));
              save.reset();
            }}
              >
            {[null, ...STYLES].map((style) => (
              <option key={style ?? "default"} value={style ?? ""}>
                {styleLabel(style)}
              </option>
            ))}
          </SelectInput>
        </label>
        <Button
          type="button"
          variant="primary"
          disabled={!changed || !!disabledReason || save.isPending}
          onClick={() => save.mutate(draft)}
        >
          {save.isPending ? t("studioPage.saving") : t("namingColon.save")}
        </Button>
      </div>
      {save.isError && (
        <p role="alert" className="text-danger">
          {t("studioPage.couldNotSave", { message: save.error.message })}
        </p>
      )}
      {save.isSuccess && !changed && (
        <p role="status" className="text-success">{t("namingColon.saved")}</p>
      )}
    </div>
  );
}
