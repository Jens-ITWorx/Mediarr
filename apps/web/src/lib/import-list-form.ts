export const EMPTY_IMPORT_LIST_FORM = {
  name: "",
  kind: "url",
  domain: "movie",
  url: "",
  intervalMinutes: 360,
  maxAdditionsPerRun: 25,
  monitorMode: "all",
  onRemoval: "nothing",
  /** root folder id; empty follows the default folder */
  targetRoot: "",
  /** quality profile id; empty follows the default profile */
  qualityProfileId: "",
  minYear: "",
  maxYear: "",
  titleContains: "",
  excludeTitleContains: "",
};
export type ImportListForm = typeof EMPTY_IMPORT_LIST_FORM;

/** Films and series choose between library folders; books have one folder for the whole library. */
export const listHasFolderChoice = (domain: string): boolean =>
  domain === "movie" || domain === "series";

/** The body of `POST /import-lists` and, while editing, of `PUT /import-lists/:id`. */
export function importListRequest(form: ImportListForm, editing: boolean) {
  return {
    name: form.name,
    kind: form.kind,
    domain: form.domain,
    url: form.url.trim() || null,
    intervalMinutes: Number(form.intervalMinutes),
    maxAdditionsPerRun: Number(form.maxAdditionsPerRun),
    monitorMode: form.monitorMode,
    onRemoval: form.onRemoval,
    targetRoot: listHasFolderChoice(form.domain) ? form.targetRoot || null : null,
    qualityProfileId: form.qualityProfileId || null,
    filters: {
      minYear: form.minYear ? Number(form.minYear) : null,
      maxYear: form.maxYear ? Number(form.maxYear) : null,
      titleContains: form.titleContains.trim() || null,
      excludeTitleContains: form.excludeTitleContains.trim() || null,
    },
    // a new list starts paused, so its preview can be reviewed first
    ...(editing ? {} : { enabled: false }),
  };
}
