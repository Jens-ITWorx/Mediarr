import { useEffect, useId, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { ApiRequestError } from "../lib/api.js";
import { useSettingsClientRead } from "../lib/settings-client-read.js";
import { revalidateSessionAfterReadRefusal } from "../lib/query-client.js";
import { useObserveMode } from "../lib/observe-mode.js";
import {
  readHomeAssistantMqtt,
  readMqttSensors,
  mqttFields,
  mqttSettingsRequest,
  mqttConnectionChanged,
  mqttSavedAckSchema,
  type HomeAssistantMqttSettings as MqttSettings,
  type HomeAssistantMqttSensors,
  type MqttDraft,
} from "../lib/home-assistant-mqtt.js";
import { formatBytes, formatDateTime, formatNumber } from "../lib/format.js";
import { t } from "../i18n/messages.js";
import { useSettingsWrite } from "./SettingsPanelProtection.js";
import { DirtyFormActions } from "./DirtyFormActions.js";
import { confirmAction } from "./ConfirmHost.js";
import { JobFeedback } from "./JobFeedback.js";
import {
  Button,
  ExactTime,
  FormField,
  QueryErrorState,
  SecretInput,
  TextInput,
  Toggle,
} from "./ui/index.js";
const path = "/integrations/home-assistant-mqtt";
export function MqttSensorFacts({ value }: { value: HomeAssistantMqttSensors }) {
  return (
    <div className="space-y-2 text-meta">
      <p>
        {t("mqttSettings.observed")}{" "}
        <ExactTime at={value.observedAt}>{formatDateTime(value.observedAt)}</ExactTime>
      </p>
      <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-2">
        {(["activeDownloads", "freeSpaceBytes", "attention", "newTitlesToday"] as const).map(
          (key) => (
            <div key={key} className="contents">
              <dt className="text-ink-3">{t(`mqttSettings.sensor.${key}`)}</dt>
              <dd>
                {value.sensors[key] === null
                  ? t("mqttSettings.unknown")
                  : key === "freeSpaceBytes"
                    ? formatBytes(value.sensors[key])
                    : formatNumber(value.sensors[key])}
              </dd>
            </div>
          )
        )}
      </dl>
      <p className="text-ink-3">{t("mqttSettings.sensorScope")}</p>
    </div>
  );
}
export function HomeAssistantMqttSettings() {
  const read = useSettingsClientRead(),
    [opened, setOpened] = useState(false);
  if (!read.allowed) return null;
  return (
    <details
      className="mt-4 rounded-control border border-rule p-3"
      onToggle={(event) => {
        if (event.currentTarget.open) setOpened(true);
      }}
    >
      <summary className="min-h-11 cursor-pointer text-ui font-semibold">
        {t("mqttSettings.title")}
      </summary>
      {opened && <MqttSettingsEditor key={JSON.stringify(read.scope)} />}
    </details>
  );
}
function MqttSettingsEditor() {
  const read = useSettingsClientRead(),
    qc = useQueryClient(),
    id = useId(),
    mode = useObserveMode(),
    write = useSettingsWrite("home-assistant-mqtt"),
    publishWrite = useSettingsWrite("home-assistant-mqtt-publish"),
    lock = useRef(false),
    liveWrite = useRef(false),
    pending = useRef<ReturnType<typeof mqttSettingsRequest>>(null),
    publishRevision = useRef<string | null>(null);
  liveWrite.current = mode.mutationsAllowed && write.readReady && publishWrite.readReady;
  const key = ["home-assistant-mqtt", ...(read.scope ?? [])],
    current = () =>
      read.current() &&
      qc.getQueryState(["session"])?.fetchStatus === "idle" &&
      !qc.getQueryState(["session"])?.isInvalidated;
  const query = useQuery({
    queryKey: key,
    enabled: current(),
    retry: false,
    gcTime: 0,
    queryFn: async ({ signal }) => {
      const value = readHomeAssistantMqtt(await read.read<unknown>(path, signal));
      if (!current() || !value) throw new Error();
      return value;
    },
  });
  const [draft, setDraft] = useState<MqttDraft | null>(null),
    [baseline, setBaseline] = useState<MqttSettings | null>(null),
    [password, setPassword] = useState(""),
    [clearPassword, setClearPassword] = useState(false),
    [conflict, setConflict] = useState(false),
    [savedNotice, setSavedNotice] = useState(false),
    [confirming, setConfirming] = useState(false),
    [job, setJob] = useState<string | null>(null),
    [showSensors, setShowSensors] = useState(false);
  const known =
      current() && query.isSuccess && !query.isFetching && !qc.getQueryState(key)?.isInvalidated,
    saved = baseline ?? (known ? query.data : null),
    value = draft ?? (saved ? mqttFields(saved) : null),
    dirty =
      !!saved &&
      !!value &&
      (JSON.stringify(value) !== JSON.stringify(mqttFields(saved)) ||
        password !== "" ||
        clearPassword),
    request = saved && value ? mqttSettingsRequest(saved, value, password, clearPassword) : null;
  const identityChanged = saved && value ? mqttConnectionChanged(saved, value) : false;
  const set = <K extends keyof MqttDraft>(field: K, value: MqttDraft[K]) => {
    if (!saved || !current()) return;
    if (!baseline) setBaseline(saved);
    setDraft((old) => ({ ...(old ?? mqttFields(saved)), [field]: value }));
    setSavedNotice(false);
  };
  const ready = () =>
    current() &&
    liveWrite.current &&
    qc.getQueryState(key)?.status === "success" &&
    qc.getQueryState(key)?.fetchStatus === "idle" &&
    !qc.getQueryState(key)?.isInvalidated;
  const save = useMutation({
    mutationFn: async () => {
      const value = pending.current;
      pending.current = null;
      if (
        !value ||
        !ready() ||
        qc.getQueryData<MqttSettings>(key)?.revision !== value.expectedRevision
      )
        throw new Error();
      return write.request(
        path,
        { method: "PUT", body: JSON.stringify(value) },
        (input): input is { ok: true; revision: string } => {
          const p = mqttSavedAckSchema.safeParse(input);
          return p.success && p.data.revision !== value.expectedRevision;
        }
      );
    },
    onSuccess: () => {
      if (!current()) return;
      setDraft(null);
      setBaseline(null);
      setPassword("");
      setClearPassword(false);
      setConflict(false);
      setSavedNotice(true);
      void qc.invalidateQueries({ queryKey: key, exact: true });
    },
    onError: (error) => {
      setConflict(error instanceof ApiRequestError && error.status === 409);
      revalidateSessionAfterReadRefusal(qc, error, key);
      void qc.invalidateQueries({ queryKey: key, exact: true });
    },
    onSettled: () => {
      lock.current = false;
    },
  });
  const publish = useMutation({
    mutationFn: async () => {
      const revision = publishRevision.current;
      publishRevision.current = null;
      const state = qc.getQueryState<MqttSettings>(key);
      if (
        !revision ||
        !ready() ||
        state?.data?.revision !== revision ||
        state.data.enabled !== true
      )
        throw new Error();
      return publishWrite.request(
        `${path}/publish`,
        { method: "POST", body: JSON.stringify({ expectedRevision: revision }) },
        (input): input is { jobId: string } =>
          z.object({ jobId: z.uuid() }).strict().safeParse(input).success
      );
    },
    onSuccess: (value) => {
      if (current()) setJob(value.jobId);
    },
    onError: (error) => {
      revalidateSessionAfterReadRefusal(qc, error, key);
      void qc.invalidateQueries({ queryKey: key, exact: true });
    },
    onSettled: () => {
      lock.current = false;
    },
  });
  const busy =
      confirming || save.isPending || publish.isPending || write.pending || publishWrite.pending,
    uncertain = write.uncertain || publishWrite.uncertain;
  const sensors = useQuery({
    queryKey: ["home-assistant-mqtt-sensors", ...(read.scope ?? [])],
    enabled: current() && showSensors,
    retry: false,
    gcTime: 0,
    queryFn: async ({ signal }) => {
      const value = readMqttSensors(await read.read<unknown>(`${path}/sensors`, signal));
      if (!current() || !value) throw new Error();
      return value;
    },
  });
  useEffect(() => {
    if (!current()) {
      pending.current = null;
      publishRevision.current = null;
    }
  });
  async function publishNow() {
    if (
      lock.current ||
      busy ||
      publishWrite.uncertain ||
      !known ||
      dirty ||
      !query.data.enabled ||
      !ready()
    )
      return;
    const revision = query.data.revision;
    lock.current = true;
    setConfirming(true);
    try {
      if (
        !(await confirmAction(t("mqttSettings.publishConfirm"), {
          confirmLabel: t("mqttSettings.publish"),
        }))
      )
        return;
      if (!ready() || qc.getQueryData<MqttSettings>(key)?.revision !== revision) return;
      publishRevision.current = revision;
      publish.mutate();
    } finally {
      setConfirming(false);
      if (!publishRevision.current) lock.current = false;
    }
  }
  return (
    <div className="space-y-3 pt-3">
      <p className="text-meta text-ink-3">{t("mqttSettings.scope")}</p>
      <p className="text-meta text-ink-3">{t("mqttSettings.schedule")}</p>
      {query.isFetching && <p role="status">{t("common.loading")}</p>}
      {query.isError && (
        <QueryErrorState error={query.error} onRetry={() => void query.refetch()} />
      )}
      {saved && value && current() && (
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (
              lock.current ||
              busy ||
              write.uncertain ||
              !known ||
              !request ||
              conflict ||
              !ready() ||
              saved.revision !== query.data?.revision
            )
              return;
            lock.current = true;
            pending.current = request;
            save.mutate();
          }}
        >
          <Toggle
            id={`${id}-enabled`}
            checked={value.enabled}
            disabled={!known || busy || write.uncertain}
            label={t("mqttSettings.enabled")}
            onChange={(enabled) => set("enabled", enabled)}
          />
          <div className="grid gap-3 md:grid-cols-2">
            <FormField
              htmlFor={`${id}-host`}
              label={t("mqttSettings.host")}
              hint={t("mqttSettings.hostHint")}
            >
              <TextInput
                id={`${id}-host`}
                value={value.host}
                maxLength={253}
                disabled={!known || busy || write.uncertain}
                onChange={(event) => set("host", event.target.value)}
              />
            </FormField>
            <FormField htmlFor={`${id}-port`} label={t("mqttSettings.port")}>
              <TextInput
                id={`${id}-port`}
                type="number"
                min={1}
                max={65535}
                value={value.port}
                disabled={!known || busy || write.uncertain}
                onChange={(event) => set("port", event.target.value)}
              />
            </FormField>
          </div>
          <Toggle
            id={`${id}-tls`}
            checked={value.tls}
            disabled={!known || busy || write.uncertain}
            label={t("mqttSettings.tls")}
            onChange={(enabled) => set("tls", enabled)}
          />
          <FormField
            htmlFor={`${id}-username`}
            label={t("mqttSettings.username")}
            hint={t("mqttSettings.usernameHint")}
          >
            <TextInput
              id={`${id}-username`}
              autoComplete="off"
              value={value.username}
              maxLength={128}
              disabled={!known || busy || write.uncertain}
              onChange={(event) => set("username", event.target.value)}
            />
          </FormField>
          <FormField
            htmlFor={`${id}-password`}
            label={t("mqttSettings.password")}
            hint={t(
              saved.passwordConfigured ? "mqttSettings.passwordKept" : "mqttSettings.passwordAbsent"
            )}
          >
            <SecretInput
              id={`${id}-password`}
              autoComplete="new-password"
              value={password}
              maxLength={1024}
              disabled={!known || busy || write.uncertain || clearPassword}
              onChange={(event) => {
                if (!baseline) setBaseline(saved);
                setPassword(event.target.value);
                setSavedNotice(false);
              }}
            />
          </FormField>
          <Toggle
            id={`${id}-clear`}
            checked={clearPassword}
            disabled={!known || busy || write.uncertain || !saved.passwordConfigured}
            label={t("mqttSettings.clearPassword")}
            onChange={(enabled) => {
              if (!baseline) setBaseline(saved);
              setClearPassword(enabled);
              if (enabled) setPassword("");
              setSavedNotice(false);
            }}
          />
          {saved.passwordConfigured && identityChanged && !password && !clearPassword && (
            <p role="status" className="text-meta text-warning">
              {t("mqttSettings.reenter")}
            </p>
          )}
          {conflict && (
            <>
              <p role="alert" className="text-meta text-warning">
                {t("mqttSettings.conflict")}
              </p>
              <Button
                variant="secondary"
                disabled={!known || busy || write.uncertain}
                onClick={() => {
                  if (!query.data || !current()) return;
                  setBaseline(query.data);
                  setConflict(false);
                  save.reset();
                }}
              >
                {t("mqttSettings.rebase")}
              </Button>
            </>
          )}
          <DirtyFormActions
            dirty={dirty}
            busy={busy || write.uncertain}
            onCancel={() => {
              if (busy || write.uncertain) return;
              setDraft(null);
              setBaseline(null);
              setPassword("");
              setClearPassword(false);
              setConflict(false);
              save.reset();
              void query.refetch();
            }}
          >
            <Button
              type="submit"
              disabled={!known || busy || write.uncertain || !request || conflict || !ready()}
            >
              {t(save.isPending ? "mqttSettings.saving" : "mqttSettings.save")}
            </Button>
          </DirtyFormActions>
        </form>
      )}
      {!mode.mutationsAllowed && (
        <p className="text-meta text-ink-3">{t("mqttSettings.modeBlocked")}</p>
      )}
      {save.isError && <QueryErrorState error={save.error} />}
      {publish.isError && <QueryErrorState error={publish.error} />}
      {uncertain && (
        <p role="alert" className="text-meta text-warning">
          {t("mqttSettings.uncertain")}
        </p>
      )}
      {savedNotice && (
        <p role="status" className="text-meta text-success">
          {t("mqttSettings.saved")}
        </p>
      )}
      {known && query.data.lastPublication && (
        <section className="space-y-1 border-t border-rule pt-3 text-meta">
          <h4 className="font-medium">{t("mqttSettings.receipt")}</h4>
          <p>
            {t(
              query.data.lastPublication.state === "acknowledged"
                ? "mqttSettings.acknowledged"
                : "mqttSettings.unknownReceipt"
            )}{" "}
            ·{" "}
            <ExactTime at={query.data.lastPublication.attemptedAt}>
              {formatDateTime(query.data.lastPublication.attemptedAt)}
            </ExactTime>
          </p>
          {query.data.lastPublication.configRevision !== query.data.revision && (
            <p className="text-warning">{t("mqttSettings.olderConfig")}</p>
          )}
          <p className="text-ink-3">{t("mqttSettings.receiptScope")}</p>
        </section>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          variant="secondary"
          disabled={!known || busy || uncertain || dirty || !query.data?.enabled || !ready()}
          onClick={() => void publishNow()}
        >
          {t(publish.isPending ? "mqttSettings.queueing" : "mqttSettings.publish")}
        </Button>
        <Button
          variant="ghost"
          disabled={!current() || sensors.isFetching}
          onClick={() => {
            if (showSensors) void sensors.refetch();
            else setShowSensors(true);
          }}
        >
          {t(sensors.isFetching ? "mqttSettings.readingSensors" : "mqttSettings.readSensors")}
        </Button>
      </div>
      {showSensors && sensors.isError && (
        <QueryErrorState error={sensors.error} onRetry={() => void sensors.refetch()} />
      )}
      {current() && sensors.isSuccess && <MqttSensorFacts value={sensors.data} />}
      {job && current() && (
        <JobFeedback
          jobId={job}
          label={t("mqttSettings.publish")}
          refreshKey="home-assistant-mqtt"
        />
      )}
    </div>
  );
}
