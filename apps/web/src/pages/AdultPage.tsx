import { onRovingKeyDown } from "../lib/roving-group.js";
import { useId, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { useSession } from "../auth.js";
import { PreviewRename } from "../components/PreviewRename.js";
import {
  Button,
  EmptyState,
  FormField,
  PageHeader,
  Panel,
  SelectInput,
  StateChip,
  TextInput,
} from "../components/ui/index.js";
import { t } from "../i18n/messages.js";
import { confirmDestructive } from "../components/ConfirmHost.js";

/**
 * Optional adult domain (master TODO 258/259). Rendered only for a session whose `features.adult`
 * is true; everyone else sees the ordinary not-found text, the same as any unknown page. Every
 * query key starts with "adult", and they are dropped as soon as the feature disappears.
 */
interface AdultItem {
  identityId: string;
  resourceRef: string;
  kind: "scene" | "movie";
  title: string;
  studio: { identityId: string; name: string } | null;
  releaseDate: string | null;
  performers: { identityId: string; name: string; asName: string | null }[];
  monitored: boolean;
  wanted: boolean;
  fileAssetId: string | null;
}
interface Studio {
  identityId: string;
  name: string;
  itemCount: number;
}
interface Performer {
  identityId: string;
  name: string;
  disambiguation: string | null;
  itemCount: number;
}
type Tab = "scene" | "movie" | "wanted" | "studios" | "performers";
const TABS: { id: Tab; label: string }[] = [
  { id: "scene", get label() { return t("adultPage.scenes"); } },
  { id: "movie", get label() { return t("adultPage.movies"); } },
  { id: "wanted", get label() { return t("adultPage.wanted"); } },
  { id: "studios", get label() { return t("adultPage.studios"); } },
  { id: "performers", get label() { return t("adultPage.performers"); } },
];

export function AdultPage() {
  const session = useSession();
  const visible = session.data?.features?.adult === true;
  // Cached adult data is purged app-wide by AppShell's useAdultQueryPurge (TODO 259).
  if (session.isPending) return null;
  if (!visible) return <p className="p-8 text-danger">{t("adultPage.pageNotFound")}</p>;
  return <AdultLibrary />;
}

function AdultLibrary() {
  const tabsId = useId();
  const qc = useQueryClient();
  const session = useSession();
  const canChange = session.data?.user.role !== "user";
  const [tab, setTab] = useState<Tab>("scene");
  const studios = useQuery({
    queryKey: ["adult", "studios"],
    queryFn: () => api<{ studios: Studio[] }>("/adult/studios"),
  });
  const performers = useQuery({
    queryKey: ["adult", "performers"],
    queryFn: () => api<{ performers: Performer[] }>("/adult/performers"),
  });
  const items = useQuery({
    queryKey: ["adult", "items", tab],
    enabled: tab === "scene" || tab === "movie" || tab === "wanted",
    queryFn: () =>
      api<{ items: AdultItem[]; total: number }>(
        tab === "wanted" ? "/adult/items?wanted=true" : `/adult/items?kind=${tab}`
      ),
  });
  const refresh = () => void qc.invalidateQueries({ queryKey: ["adult"] });
  const monitor = useMutation({
    mutationFn: (input: { id: string; monitored: boolean }) =>
      api(`/adult/items/${input.id}/monitored`, {
        method: "PUT",
        body: JSON.stringify({ monitored: input.monitored }),
      }),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: (id: string) => api(`/adult/items/${id}`, { method: "DELETE" }),
    onSuccess: refresh,
  });
  const error = monitor.error ?? remove.error;
  return (
    <div className="space-y-4 px-4 pb-10 md:px-6">
      <PageHeader
        eyebrow={t("adultPage.library")}
        title={t("adultPage.adult")}
        subtitle={t("adultPage.privateToAccountsWithAdult")}
      />
      <div onKeyDown={(event) => onRovingKeyDown(event, true)} role="tablist" aria-label={t("adultPage.adultLibrary")} className="flex flex-wrap gap-1">
        {TABS.map((entry) => (
          <button
            key={entry.id}
            type="button"
            role="tab"
            id={`${tabsId}-${entry.id}`}
            aria-controls={`${tabsId}-panel`}
            data-roving=""
            tabIndex={tab === entry.id ? 0 : -1}
            aria-selected={tab === entry.id}
            onClick={() => setTab(entry.id)}
            className={`min-h-11 rounded-control px-3 text-ui md:min-h-8 ${tab === entry.id ? "bg-interactive font-medium text-ink shadow-e1" : "border border-rule text-ink-2"}`}
          >
            {entry.label}
          </button>
        ))}
      </div>
      <div id={`${tabsId}-panel`} role="tabpanel" aria-labelledby={`${tabsId}-${tab}`} tabIndex={0} className="space-y-4">
      {error && (
        <p role="alert" className="text-ui text-danger">
          {error.message}
        </p>
      )}
      {tab === "scene" && canChange && <StashSearch onAdded={refresh} />}
      {(tab === "scene" || tab === "movie") && canChange && (
        <AddItem
          kind={tab}
          studios={studios.data?.studios ?? []}
          performers={performers.data?.performers ?? []}
          onAdded={refresh}
        />
      )}
      {(tab === "scene" || tab === "movie" || tab === "wanted") && (
        <Panel title={`${TABS.find((entry) => entry.id === tab)!.label} (${items.data?.total ?? 0})`}>
          {items.isPending && <p role="status">{t("adultPage.loading")}</p>}
          {items.data && items.data.items.length === 0 && (
            <EmptyState
              title={t("adultPage.nothingHereYet")}
              description={t("adultPage.addASceneFromStashdb")}
            />
          )}
          <ul className="divide-y divide-rule">
            {items.data?.items.map((item) => (
              <li key={item.identityId} className="flex flex-wrap items-center gap-2 py-2 text-ui">
                <span className="min-w-0 flex-1">
                  <strong>{item.title}</strong>
                  <span className="block text-ink-3">
                    {[
                      item.studio?.name,
                      item.releaseDate,
                      item.performers.map((p) => p.asName ?? p.name).join(", "),
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                </span>
                <StateChip tone={item.fileAssetId ? "success" : item.wanted ? "warning" : "neutral"}>
                  {item.fileAssetId ? t("adultPage.onDisk") : item.wanted ? t("adultPage.wanted2") : t("adultPage.notMonitored")}
                </StateChip>
                {canChange && (
                  <>
                    <Button
                      variant="ghost"
                      disabled={monitor.isPending}
                      onClick={() => monitor.mutate({ id: item.identityId, monitored: !item.monitored })}
                    >
                      {item.monitored ? t("adultPage.unmonitor") : t("adultPage.monitor")}
                    </Button>
                    {item.fileAssetId && (
                      <PreviewRename resourceRef={item.resourceRef} title={item.title} />
                    )}
                    {!item.fileAssetId && (
                      <Button
                        variant="ghost"
                        disabled={remove.isPending}
                        onClick={async () => {
                          if ((await confirmDestructive(t("adultPage.removeFromTheLibraryNo", { title: item.title }))))
                            remove.mutate(item.identityId);
                        }}
                      >{t("adultPage.remove")}</Button>
                    )}
                  </>
                )}
              </li>
            ))}
          </ul>
        </Panel>
      )}
      {tab === "studios" && (
        <NamedList
          title={t("adultPage.studios")}
          rows={(studios.data?.studios ?? []).map((s) => ({ id: s.identityId, name: s.name, count: s.itemCount }))}
          canChange={canChange}
          endpoint="/adult/studios"
          onAdded={refresh}
        />
      )}
      {tab === "performers" && (
        <NamedList
          title={t("adultPage.performers")}
          rows={(performers.data?.performers ?? []).map((p) => ({
            id: p.identityId,
            name: p.disambiguation ? `${p.name} (${p.disambiguation})` : p.name,
            count: p.itemCount,
          }))}
          canChange={canChange}
          endpoint="/adult/performers"
          onAdded={refresh}
        />
      )}
      </div>
    </div>
  );
}

interface StashSceneView {
  stashdbId: string;
  title: string;
  releaseDate: string | null;
  studio: string | null;
  performers: string[];
}

/** Find scenes on StashDB and add them (with studio and performers) as monitored items. */
function StashSearch({ onAdded }: { onAdded: () => void }) {
  const [q, setQ] = useState("");
  const [term, setTerm] = useState("");
  const results = useQuery({
    queryKey: ["adult", "stashdb", term],
    enabled: term.length >= 2,
    retry: false,
    queryFn: () =>
      api<{ scenes: StashSceneView[] }>(
        `/adult/stashdb/search?type=scene&q=${encodeURIComponent(term)}`
      ),
  });
  const add = useMutation({
    mutationFn: (stashdbId: string) =>
      api("/adult/stashdb/scenes", { method: "POST", body: JSON.stringify({ stashdbId }) }),
    onSuccess: onAdded,
  });
  return (
    <Panel title={t("adultPage.searchStashdb")} description={t("adultPage.usesYourStashdbApiKey")}>
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          setTerm(q.trim());
        }}
      >
        <FormField label={t("adultPage.sceneStudioOrPerformer")} htmlFor="adult-stash-q">
          <TextInput id="adult-stash-q" value={q} maxLength={200} onChange={(e) => setQ(e.target.value)} />
        </FormField>
        <Button type="submit" disabled={q.trim().length < 2}>{t("adultPage.search")}</Button>
      </form>
      {results.isFetching && <p role="status">{t("adultPage.searching")}</p>}
      {results.isError && (
        <p role="alert" className="mt-2 text-ui text-danger">
          {results.error.message}
        </p>
      )}
      {add.isError && (
        <p role="alert" className="mt-2 text-ui text-danger">
          {add.error.message}
        </p>
      )}
      <ul className="mt-2 divide-y divide-rule text-ui">
        {results.data?.scenes.map((scene) => (
          <li key={scene.stashdbId} className="flex flex-wrap items-center gap-2 py-2">
            <span className="min-w-0 flex-1">
              <strong>{scene.title}</strong>
              <span className="block text-ink-3">
                {[scene.studio, scene.releaseDate, scene.performers.join(", ")].filter(Boolean).join(" · ")}
              </span>
            </span>
            <Button variant="ghost" disabled={add.isPending} onClick={() => add.mutate(scene.stashdbId)}>{t("adultPage.addAndMonitor")}</Button>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

function AddItem({
  kind,
  studios,
  performers,
  onAdded,
}: {
  kind: "scene" | "movie";
  studios: Studio[];
  performers: Performer[];
  onAdded: () => void;
}) {
  const [title, setTitle] = useState("");
  const [studio, setStudio] = useState("");
  const [date, setDate] = useState("");
  const [cast, setCast] = useState<string[]>([]);
  const add = useMutation({
    mutationFn: () =>
      api("/adult/items", {
        method: "POST",
        body: JSON.stringify({
          kind,
          title: title.trim(),
          studioIdentityId: studio || null,
          releaseDate: date || null,
          performers: cast.map((identityId) => ({ identityId })),
        }),
      }),
    onSuccess: () => {
      setTitle("");
      setDate("");
      setCast([]);
      onAdded();
    },
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (title.trim()) add.mutate();
  };
  return (
    <Panel title={kind === "scene" ? t("adultPage.addAScene") : t("adultPage.addAMovie")}>
      <form onSubmit={submit} className="grid gap-3 sm:grid-cols-2">
        <FormField label={t("adultPage.title")} htmlFor="adult-title">
          <TextInput id="adult-title" value={title} maxLength={500} onChange={(e) => setTitle(e.target.value)} required />
        </FormField>
        <FormField label={t("adultPage.studio")} htmlFor="adult-studio">
          <SelectInput id="adult-studio" value={studio} onChange={(e) => setStudio(e.target.value)}>
            <option value="">{t("adultPage.noStudio")}</option>
            {studios.map((s) => (
              <option key={s.identityId} value={s.identityId}>
                {s.name}
              </option>
            ))}
          </SelectInput>
        </FormField>
        <FormField label={t("adultPage.releaseDate")} htmlFor="adult-date">
          <TextInput id="adult-date" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        </FormField>
        <FormField label={t("adultPage.performers")} htmlFor="adult-cast">
          <SelectInput
            id="adult-cast"
            multiple
            value={cast}
            onChange={(e) => setCast([...e.target.selectedOptions].map((option) => option.value))}
          >
            {performers.map((p) => (
              <option key={p.identityId} value={p.identityId}>
                {p.name}
              </option>
            ))}
          </SelectInput>
        </FormField>
        <div className="sm:col-span-2">
          <Button type="submit" variant="primary" disabled={!title.trim() || add.isPending}>
            {add.isPending ? t("adultPage.adding") : t("adultPage.addAndMonitor")}
          </Button>
          {add.isError && (
            <p role="alert" className="mt-2 text-ui text-danger">
              {add.error.message}
            </p>
          )}
        </div>
      </form>
    </Panel>
  );
}

function NamedList({
  title,
  rows,
  canChange,
  endpoint,
  onAdded,
}: {
  title: string;
  rows: { id: string; name: string; count: number }[];
  canChange: boolean;
  endpoint: string;
  onAdded: () => void;
}) {
  const [name, setName] = useState("");
  const add = useMutation({
    mutationFn: () => api(endpoint, { method: "POST", body: JSON.stringify({ name: name.trim() }) }),
    onSuccess: () => {
      setName("");
      onAdded();
    },
  });
  return (
    <Panel title={`${title} (${rows.length})`}>
      {canChange && (
        <form
          className="mb-3 flex flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (name.trim()) add.mutate();
          }}
        >
          <FormField label={t("adultPage.name")} htmlFor={`adult-${title}`}>
            <TextInput id={`adult-${title}`} value={name} maxLength={200} onChange={(e) => setName(e.target.value)} />
          </FormField>
          <Button type="submit" disabled={!name.trim() || add.isPending}>{t("adultPage.add")}</Button>
          {add.isError && (
            <p role="alert" className="basis-full text-ui text-danger">
              {add.error.message}
            </p>
          )}
        </form>
      )}
      {rows.length === 0 ? (
        <p className="text-ui text-ink-3">{t("adultPage.noneYet")}</p>
      ) : (
        <ul className="divide-y divide-rule text-ui">
          {rows.map((row) => (
            <li key={row.id} className="flex justify-between py-1.5">
              <span>{row.name}</span>
              <span className="text-ink-3">{row.count}</span>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}
