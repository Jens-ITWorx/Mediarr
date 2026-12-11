import { useState, type FormEvent } from "react";
import { useRouter, useRouterState } from "@tanstack/react-router";
import {
  readSavedViews,
  withSavedView,
  writeSavedViews,
  type SavedView,
} from "../lib/saved-views.js";
import { t } from "../i18n/messages.js";

/** Save the current library view (its URL state) under a name and restore or delete it later. */
export function SavedViews() {
  const { pathname, searchStr } = useRouterState({
    select: (state) => ({ pathname: state.location.pathname, searchStr: state.location.searchStr }),
  });
  // Keyed by page, so a stack that stays mounted across routes never writes one page's views
  // under another page's key.
  return <PageSavedViews key={pathname} pathname={pathname} searchStr={searchStr} />;
}

function PageSavedViews({ pathname, searchStr }: { pathname: string; searchStr: string }) {
  const router = useRouter();
  const [views, setViews] = useState<SavedView[]>(() => readSavedViews(pathname));
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState("");
  const update = (next: SavedView[]) => {
    setViews(next);
    writeSavedViews(pathname, next);
  };
  const save = (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim()) return;
    update(withSavedView(views, { name, search: searchStr }));
    setNaming(false);
    setName("");
  };
  const active = views.find((view) => view.search === searchStr)?.name ?? "";
  const control =
    "min-h-11 rounded-control border border-rule bg-canvas px-2 text-meta text-ink-2 md:min-h-8";
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {views.length > 0 && (
        <select
          aria-label={t("savedViews.savedViews")}
          value={active}
          onChange={(event) => {
            const view = views.find((candidate) => candidate.name === event.target.value);
            if (view) router.history.push(`${pathname}${view.search}`);
          }}
          className={control}
        >
          <option value="">{t("savedViews.savedViews2")}</option>
          {views.map((view) => (
            <option key={view.name} value={view.name}>
              {view.name}
            </option>
          ))}
        </select>
      )}
      {active && (
        <button
          type="button"
          aria-label={t("savedViews.deleteSavedView", { active })}
          onClick={() => update(views.filter((view) => view.name !== active))}
          className={control}
        >{t("savedViews.deleteView")}</button>
      )}
      {naming ? (
        <form onSubmit={save} className="flex items-center gap-1.5">
          <input
            autoFocus
            value={name}
            maxLength={60}
            onChange={(event) => setName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") setNaming(false);
            }}
            aria-label={t("savedViews.savedViewName")}
            placeholder={t("savedViews.viewName")}
            className={`${control} w-36`}
          />
          <button type="submit" disabled={!name.trim()} className={control}>{t("savedViews.save")}</button>
        </form>
      ) : (
        <button type="button" onClick={() => setNaming(true)} className={control}>{t("savedViews.saveView")}</button>
      )}
    </div>
  );
}
