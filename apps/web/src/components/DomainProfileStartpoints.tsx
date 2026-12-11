import { useId, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import {
  readDomainProfileStartpoints,
  domainProfileCreation,
  type DomainProfileStartpoint,
} from "../lib/domain-profile-startpoints.js";
import { useSettingsClientRead } from "../lib/settings-client-read.js";
import { useObserveMode, OBSERVE_QUERY_KEY } from "../lib/observe-mode.js";
import { revalidateSessionAfterReadRefusal } from "../lib/query-client.js";
import { formatNumber } from "../lib/format.js";
import { t } from "../i18n/messages.js";
import { useSettingsWrite } from "./SettingsPanelProtection.js";
import { DirtyFormActions } from "./DirtyFormActions.js";
import { Button, FormField, QueryErrorState, SelectInput, TextInput } from "./ui/index.js";

export function DomainProfileStartpoints() {
  const read = useSettingsClientRead();
  return read.allowed ? <StartpointEditor key={JSON.stringify(read.scope)} /> : null;
}
export function DomainStartpointFacts({ point }: { point: DomainProfileStartpoint }) {
  return (
    <div className="space-y-1 text-meta text-ink-3">
      {point.model === "representation-profile" ? (
        <>
          <p>{t("profileStartpoints.musicModel")}</p>
          <p>
            {t("profileStartpoints.musicTarget", {
              codec: point.audioTarget.codec?.toUpperCase() ?? t("profileStartpoints.unspecified"),
              tier: t(
                point.audioTarget.tier === "lossless"
                  ? "profileStartpoints.lossless"
                  : "profileStartpoints.lossy"
              ),
            })}
          </p>
          {point.upgradeCutoff?.minBitrateKbps !== undefined && (
            <p>
              {t("profileStartpoints.bitrate", {
                bitrate: formatNumber(point.upgradeCutoff.minBitrateKbps),
              })}
            </p>
          )}
        </>
      ) : point.model === "audio-quality-profile" ? (
        <p>{t("profileStartpoints.m4bFacts")}</p>
      ) : (
        <p>{t("profileStartpoints.cbzFacts")}</p>
      )}
      <p>{t("profileStartpoints.noActivation")}</p>
    </div>
  );
}
function StartpointEditor() {
  const read = useSettingsClientRead(),
    qc = useQueryClient(),
    id = useId(),
    mode = useObserveMode(),
    write = useSettingsWrite("domain-profile-startpoint"),
    lock = useRef(false),
    pending = useRef<ReturnType<typeof domainProfileCreation>>(null);
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]),
    [choice, setChoice] = useState(""),
    [name, setName] = useState(""),
    [rootId, setRootId] = useState(""),
    [created, setCreated] = useState<string | null>(null),
    after = cursors.at(-1);
  const current = () =>
      read.current() &&
      qc.getQueryState(["session"])?.fetchStatus === "idle" &&
      !qc.getQueryState(["session"])?.isInvalidated,
    key = ["domain-profile-startpoints", after, ...(read.scope ?? [])];
  const query = useQuery({
    queryKey: key,
    enabled: current(),
    retry: false,
    gcTime: 0,
    queryFn: async ({ signal }) => {
      const value = readDomainProfileStartpoints(
        await read.read<unknown>(
          `/profile-startpoints${after ? `?rootAfter=${encodeURIComponent(after)}` : ""}`,
          signal
        ),
        after
      );
      if (!current() || !value) throw new Error();
      return value;
    },
  });
  const known =
      current() && query.isSuccess && !query.isFetching && !qc.getQueryState(key)?.isInvalidated,
    point = known ? query.data.startpoints.find((p) => p.id === choice) : null,
    creation = known ? domainProfileCreation(query.data, choice, name, rootId || null) : null;
  const save = useMutation({
    mutationFn: async () => {
      const value = pending.current;
      pending.current = null;
      if (!value || !current() || !mode.mutationsAllowed || !write.readReady || !known)
        throw new Error();
      const result = await write.request(
        value.path,
        { method: "POST", body: JSON.stringify(value.body) },
        (input): input is { id: string } => z.object({ id: z.uuid() }).safeParse(input).success
      );
      return { id: result.id, name: String(value.body.name) };
    },
    onSuccess: (value) => {
      if (!current()) return;
      setCreated(value.name);
      setName("");
      setChoice("");
      setRootId("");
      void qc.invalidateQueries({ queryKey: ["policy-profiles"] });
      void qc.invalidateQueries({ queryKey: ["representation-profiles"] });
      void qc.invalidateQueries({ queryKey: ["edit-representation-profiles"] });
      void qc.invalidateQueries({ queryKey: ["comic-archive-profile"] });
    },
    onError: (error) => {
      revalidateSessionAfterReadRefusal(qc, error, key);
      void qc.invalidateQueries({ queryKey: OBSERVE_QUERY_KEY });
    },
    onSettled: () => {
      lock.current = false;
    },
  });
  const busy = save.isPending || write.pending || write.uncertain,
    dirty = choice !== "" || name !== "" || rootId !== "";
  return (
    <section className="mb-4 space-y-3 rounded-control border border-rule p-3">
      <h2 className="text-ui font-semibold">{t("profileStartpoints.title")}</h2>
      <p className="text-meta text-ink-3">{t("profileStartpoints.hint")}</p>
      {query.isFetching && <p role="status">{t("common.loading")}</p>}
      {query.isError && (
        <QueryErrorState error={query.error} onRetry={() => void query.refetch()} />
      )}
      <form
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (
            lock.current ||
            busy ||
            !creation ||
            !known ||
            !current() ||
            !mode.mutationsAllowed ||
            !write.readReady
          )
            return;
          lock.current = true;
          pending.current = creation;
          save.mutate();
        }}
      >
        <FormField htmlFor={`${id}-choice`} label={t("profileStartpoints.startpoint")}>
          <SelectInput
            id={`${id}-choice`}
            value={choice}
            disabled={!known || busy}
            onChange={(event) => {
              const selected = query.data?.startpoints.find((p) => p.id === event.target.value);
              setChoice(event.target.value);
              setName(selected ? t(`profileStartpoints.name.${selected.id}`) : "");
              setRootId("");
              setCreated(null);
            }}
          >
            <option value="">{t("profileStartpoints.choose")}</option>
            {known &&
              query.data.startpoints.map((p) => (
                <option key={p.id} value={p.id}>
                  {t(`profileStartpoints.name.${p.id}`)}
                </option>
              ))}
          </SelectInput>
        </FormField>
        {point && (
          <>
            <DomainStartpointFacts point={point} />
            <FormField htmlFor={`${id}-name`} label={t("profileStartpoints.profileName")}>
              <TextInput
                id={`${id}-name`}
                value={name}
                maxLength={point.model === "representation-profile" ? 80 : 120}
                disabled={busy}
                onChange={(event) => setName(event.target.value)}
              />
            </FormField>
            {point.model === "representation-profile" && (
              <>
                <FormField
                  htmlFor={`${id}-root`}
                  label={t("profileStartpoints.musicRoot")}
                  hint={t("profileStartpoints.rootHint")}
                >
                  <SelectInput
                    id={`${id}-root`}
                    value={rootId}
                    disabled={busy || !known}
                    onChange={(event) => setRootId(event.target.value)}
                  >
                    <option value="">{t("profileStartpoints.chooseRoot")}</option>
                    {known &&
                      query.data.musicRoots.map((root) => (
                        <option key={root.id} value={root.id}>
                          {root.label} · {root.id}
                        </option>
                      ))}
                  </SelectInput>
                </FormField>
                {known && query.data.musicRoots.length === 0 && (
                  <p className="text-meta">
                    {t("profileStartpoints.noRoots")}{" "}
                    <Link to="/storage" hash="root-folders" className="text-accent hover:underline">
                      {t("profileStartpoints.configureRoots")}
                    </Link>
                  </p>
                )}
                <div className="flex gap-2">
                  <Button
                    variant="ghost"
                    disabled={busy || cursors.length === 1}
                    onClick={() => {
                      setRootId("");
                      setCursors((old) => old.slice(0, -1));
                    }}
                  >
                    {t("profileStartpoints.previousRoots")}
                  </Button>
                  <Button
                    variant="ghost"
                    disabled={busy || !query.data?.musicRootsNextAfter}
                    onClick={() => {
                      const next = query.data?.musicRootsNextAfter;
                      if (next) {
                        setRootId("");
                        setCursors((old) => [...old, next]);
                      }
                    }}
                  >
                    {t("profileStartpoints.moreRoots")}
                  </Button>
                </div>
              </>
            )}
          </>
        )}
        <DirtyFormActions
          dirty={dirty}
          busy={busy}
          onCancel={() => {
            setChoice("");
            setName("");
            setRootId("");
            save.reset();
          }}
        >
          <Button
            type="submit"
            disabled={!creation || !known || busy || !mode.mutationsAllowed || !write.readReady}
          >
            {t(save.isPending ? "profileStartpoints.creating" : "profileStartpoints.create")}
          </Button>
        </DirtyFormActions>
      </form>
      {!mode.mutationsAllowed && (
        <p className="text-meta text-ink-3">{t("profileStartpoints.modeBlocked")}</p>
      )}
      {save.isError && <QueryErrorState error={save.error} />}
      {write.uncertain && (
        <p role="alert" className="text-meta text-warning">
          {t("profileStartpoints.uncertain")}
        </p>
      )}
      {created && (
        <p role="status" className="text-meta text-success">
          {t("profileStartpoints.created", { name: created })}
        </p>
      )}
    </section>
  );
}
