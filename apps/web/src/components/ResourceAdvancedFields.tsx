import { useState } from "react";
import { Button, TextInput } from "./ui/index.js";
import { t } from "../i18n/messages.js";

export interface ResourcePolicy {
  global: { maxConcurrent: number; reservedInteractive: number };
  workloads: Record<string, { priority: number; concurrency?: number }>;
  pools: Record<string, number>;
  keyLimits: Record<string, number>;
  windows: { heavy?: { start: string; end: string; workloads: string[]; timeZone?: string } };
  aging: { promoteAfterSeconds: number };
}

/** All controls remain in the parent's draft/save/discard lifecycle. */
export function ResourceAdvancedFields({
  policy,
  disabled,
  onEdit,
}: {
  policy: ResourcePolicy;
  disabled: boolean;
  onEdit: () => void;
}) {
  const [windowEnabled, setWindowEnabled] = useState(!!policy.windows.heavy);
  const [keys, setKeys] = useState(() =>
    Object.entries(policy.keyLimits).map(([key, value], id) => ({ id, key, value: String(value) }))
  );
  const [nextId, setNextId] = useState(keys.length);
  return (
    <details className="rounded-panel border border-rule p-3">
      <summary className="cursor-pointer font-medium">{t("resourceAdvancedFields.advancedJobLimits")}</summary>
      <fieldset disabled={disabled} className="mt-3 space-y-4">
        <input type="hidden" name="advancedLimits" value="1" />
        <p className="text-sm text-ink-3">{t("resourceAdvancedFields.blankLimitsRemoveTheAdditional")}</p>
        <div className="space-y-3">
          {Object.entries(policy.workloads).map(([name, value]) => (
            <div key={name} className="grid gap-2 sm:grid-cols-3">
              <span className="self-center font-medium">{name}</span>
              <label className="text-sm">{t("resourceAdvancedFields.priorityFor", { name })}
                <TextInput
                  name={`priority:${name}`}
                  type="number"
                  min={-1000}
                  max={1000}
                  step={1}
                  required
                  defaultValue={value.priority}
                />
              </label>
              <label className="text-sm">{t("resourceAdvancedFields.jobLimitFor", { name })}
                <TextInput
                  name={`concurrency:${name}`}
                  type="number"
                  min={0}
                  max={256}
                  step={1}
                  placeholder={t("resourceAdvancedFields.globalLimit")}
                  defaultValue={value.concurrency ?? ""}
                />
              </label>
            </div>
          ))}
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          {["cpu", "disk", "net", "mixed"].map((name) => (
            <label key={name} className="text-sm">
              {t("resourceAdvancedFields.poolJobLimit", { name })}<TextInput
                name={`pool:${name}`}
                type="number"
                min={0}
                max={256}
                step={1}
                placeholder={t("resourceAdvancedFields.noAdditionalCap")}
                defaultValue={policy.pools[name] ?? ""}
              />
            </label>
          ))}
        </div>
        <div className="space-y-2">
          <h4 className="font-medium">{t("resourceAdvancedFields.resourceKeyLimits")}</h4>
          <p className="text-sm text-ink-3">{t("resourceAdvancedFields.keysOnlyAffectJobsCarrying")}</p>
          {keys.map((row) => (
            <div key={row.id} className="grid gap-2 sm:grid-cols-[1fr_7rem_auto]">
              <label className="text-sm">{t("resourceAdvancedFields.resourceKey", { id: row.id + 1 })}
                <TextInput
                  name="resourceKey"
                  aria-label={t("resourceAdvancedFields.resourceKey", { id: row.id + 1 })}
                  required
                  maxLength={200}
                  defaultValue={row.key}
                  placeholder={t("resourceAdvancedFields.clientId")}
                />
              </label>
              <label className="text-sm">{t("resourceAdvancedFields.limit", { id: row.id + 1 })}
                <TextInput
                  name="resourceLimit"
                  aria-label={t("resourceAdvancedFields.limit", { id: row.id + 1 })}
                  type="number"
                  min={0}
                  max={256}
                  step={1}
                  required
                  defaultValue={row.value}
                />
              </label>
              <Button
                type="button"
                aria-label={t("resourceAdvancedFields.removeResourceKey", { id: row.id + 1 })}
                onClick={() => {
                  setKeys((rows) => rows.filter((item) => item.id !== row.id));
                  onEdit();
                }}
              >{t("resourceAdvancedFields.remove")}</Button>
            </div>
          ))}
          <Button
            type="button"
            disabled={keys.length >= 200}
            onClick={() => {
              setKeys((rows) => [...rows, { id: nextId, key: "", value: "1" }]);
              setNextId((id) => id + 1);
              onEdit();
            }}
          >{t("resourceAdvancedFields.addResourceKey")}</Button>
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input
            name="heavyEnabled"
            type="checkbox"
            checked={windowEnabled}
            onChange={(event) => setWindowEnabled(event.target.checked)}
          />{t("resourceAdvancedFields.restrictSelectedWorkloadsToA")}</label>
        <fieldset disabled={!windowEnabled} hidden={!windowEnabled} className="space-y-3">
          <p className="text-sm text-ink-3">{t("resourceAdvancedFields.usesTheTimeZoneBelow")}</p>
          <label className="block text-sm">{t("resourceAdvancedFields.timeZoneForExampleEurope")}<TextInput
              name="heavyTimeZone"
              maxLength={64}
              placeholder={t("resourceAdvancedFields.serverLocalTime")}
              defaultValue={policy.windows.heavy?.timeZone ?? ""}
            />
          </label>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="text-sm">{t("resourceAdvancedFields.windowStart")}<TextInput
                type="time"
                name="heavyStart"
                required
                defaultValue={policy.windows.heavy?.start ?? "22:00"}
              />
            </label>
            <label className="text-sm">{t("resourceAdvancedFields.windowEnd")}<TextInput
                type="time"
                name="heavyEnd"
                required
                defaultValue={policy.windows.heavy?.end ?? "06:00"}
              />
            </label>
          </div>
          <div className="grid gap-2 sm:grid-cols-2">
            {Object.keys(policy.workloads).map((name) => (
              <label key={name} className="flex items-center gap-2 text-sm">
                <input
                  name="heavyWorkload"
                  type="checkbox"
                  value={name}
                  defaultChecked={policy.windows.heavy?.workloads.includes(name)}
                />
                {name}
              </label>
            ))}
          </div>
        </fieldset>
      </fieldset>
    </details>
  );
}

export function advancedResourceChanges(form: FormData, base: ResourcePolicy) {
  function number(value: FormDataEntryValue | null, label: string, min = 0) {
    const raw = String(value ?? "").trim();
    const parsed = Number(raw);
    if (!raw || !Number.isInteger(parsed) || parsed < min || parsed > (min < 0 ? 1000 : 256))
      throw new Error(t("resourceAdvancedFields.mustBeAWholeNumber", { label, min, value: min < 0 ? 1000 : 256 }));
    return parsed;
  }
  const optional = (name: string) =>
    String(form.get(name) ?? "").trim() === "" ? null : number(form.get(name), name);
  const workloads = Object.fromEntries(
    Object.keys(base.workloads).map((name) => [
      name,
      {
        priority: number(form.get(`priority:${name}`), t("residual.value0_priority_e57a93", { value0: name }), -1000),
        concurrency: optional(`concurrency:${name}`),
      },
    ])
  );
  const pools = Object.fromEntries(
    ["cpu", "disk", "net", "mixed"].map((name) => [name, optional(`pool:${name}`)])
  );
  const keyLimits: Record<string, number | null> = Object.fromEntries(
    Object.keys(base.keyLimits).map((key) => [key, null])
  );
  const names = form.getAll("resourceKey").map((key) => String(key).trim());
  const limits = form.getAll("resourceLimit");
  if (names.length > 200 || names.length !== limits.length)
    throw new Error(t("resourceAdvancedFields.atMost200CompleteResource"));
  const seen = new Set<string>();
  for (const [i, key] of names.entries()) {
    if (!key || key.length > 200 || ["__proto__", "constructor", "prototype"].includes(key))
      throw new Error(t("resourceAdvancedFields.eachResourceKeyNeedsA"));
    if (seen.has(key)) throw new Error(t("resourceAdvancedFields.duplicateResourceKey", { key }));
    seen.add(key);
    keyLimits[key] = number(limits[i]!, t("residual.limit_for_value0_79ff1a", { value0: key }));
  }
  let windows: ResourcePolicy["windows"] = {};
  if (form.has("heavyEnabled")) {
    const start = String(form.get("heavyStart") ?? "");
    const end = String(form.get("heavyEnd") ?? "");
    const selected = form.getAll("heavyWorkload").map(String);
    if (![start, end].every((value) => /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)) || start === end)
      throw new Error(t("resourceAdvancedFields.chooseDifferentValidStartAnd"));
    if (!selected.length || selected.some((name) => !Object.hasOwn(base.workloads, name)))
      throw new Error(t("resourceAdvancedFields.selectAtLeastOneWorkload"));
    const timeZone = String(form.get("heavyTimeZone") ?? "").trim();
    if (timeZone) {
      try {
        new Intl.DateTimeFormat("en-GB", { timeZone });
      } catch {
        throw new Error(t("resourceAdvancedFields.enterAValidTimeZone"));
      }
    }
    windows = {
      heavy: { start, end, workloads: [...new Set(selected)], ...(timeZone ? { timeZone } : {}) },
    };
  }
  return { workloads, pools, keyLimits, windows };
}
