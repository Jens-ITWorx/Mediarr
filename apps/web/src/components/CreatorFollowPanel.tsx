import { useEffect, useId, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { z } from "zod";
import {
  creatorFollowOptionsViewSchema,
  creatorFollowSearchViewSchema,
  creatorFollowListViewSchema,
  creatorFollowSelectionSchema,
  type CreatorFollowIdentity,
  type CreatorFollowAck,
  type CreatorFollowSearchView,
} from "@mediarr/contracts/requests/creator-follow";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import { useSettingsClientRead } from "../lib/settings-client-read.js";
import { useObserveMode } from "../lib/observe-mode.js";
import {
  readCreatorFollowReview,
  creatorFollowReviewCurrent,
  isCreatorFollowSaved,
  type CreatorFollowReview,
} from "../lib/creator-follow.js";
import { confirmAction } from "./ConfirmHost.js";
import { useSettingsWrite } from "./SettingsPanelProtection.js";
import {
  ChoiceInput,
  Button,
  ExactTime,
  FormField,
  QueryErrorState,
  SelectInput,
  TextInput,
} from "./ui/index.js";

type Domain = "movie" | "series" | "book";
type BookFormat = "epub" | "pdf" | "azw3" | "mobi";
type ReviewView = Omit<CreatorFollowReview, "reviewToken">;

/** Reuses the existing settings form and exact-provider review patterns; opening performs no provider search. */
export function CreatorFollowPanel({ name, authorId }: { name: string; authorId?: string }) {
  const scope = useSettingsClientRead(),
    [open, setOpen] = useState(false);
  if (!scope.allowed || (authorId !== undefined && !z.uuid().safeParse(authorId).success))
    return null;
  return (
    <details
      className="mt-5 rounded-panel border border-rule p-3"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="min-h-11 cursor-pointer text-ui font-medium md:min-h-0">
        {t("creatorFollow.title")}
      </summary>
      <p className="mt-2 text-meta text-ink-2">{t("creatorFollow.hint")}</p>
      {open && (
        <CurrentCreatorFollowPanel
          key={JSON.stringify([scope.scope, authorId ?? null])}
          name={name}
          {...(authorId !== undefined ? { authorId } : {})}
        />
      )}
    </details>
  );
}

function CurrentCreatorFollowPanel({ name, authorId }: { name: string; authorId?: string }) {
  const scope = useSettingsClientRead(),
    qc = useQueryClient(),
    base = useId(),
    mode = useObserveMode();
  const write = useSettingsWrite("creator-follows");
  const [domain, setDomain] = useState<Domain>(authorId ? "book" : "movie"),
    [role, setRole] = useState<"actor" | "director">("actor");
  const [query, setQuery] = useState(name.slice(0, 100)),
    [profileId, setProfileId] = useState("");
  const [formats, setFormats] = useState<BookFormat[]>(["epub"]),
    [profileCursor, setProfileCursor] = useState<string | null>(null);
  const [listCursor, setListCursor] = useState<string | null>(null),
    [selected, setSelected] = useState<CreatorFollowIdentity | null>(null);
  const [results, setResults] = useState<CreatorFollowSearchView | null>(null),
    [review, setReview] = useState<ReviewView | null>(null);
  const [busy, setBusy] = useState(false),
    [failed, setFailed] = useState(false),
    [saved, setSaved] = useState(false);
  const token = useRef<string | null>(null),
    flight = useRef<AbortController | null>(null),
    lock = useRef(false),
    alive = useRef(true);
  const live = useRef({ current: scope.current, allowed: mode.mutationsAllowed });
  live.current = { current: scope.current, allowed: mode.mutationsAllowed };
  const provider = domain === "book" ? "openlibrary" : "tmdb";
  const optionsKey = ["creator-follows", "options", ...(scope.scope ?? []), domain, profileCursor];
  const listKey = ["creator-follows", "list", ...(scope.scope ?? []), listCursor];
  const options = useQuery({
    queryKey: optionsKey,
    enabled: scope.allowed,
    queryFn: async ({ signal }) =>
      creatorFollowOptionsViewSchema.parse(
        await scope.read(
          `/creator-follows/options?domain=${domain}${profileCursor ? `&after=${encodeURIComponent(profileCursor)}` : ""}`,
          signal
        )
      ),
  });
  const follows = useQuery({
    queryKey: listKey,
    enabled: scope.allowed,
    queryFn: async ({ signal }) =>
      creatorFollowListViewSchema.parse(
        await scope.read(
          `/creator-follows${listCursor ? `?after=${encodeURIComponent(listCursor)}` : ""}`,
          signal
        )
      ),
  });
  const fresh = (key: readonly unknown[]) => {
    const state = qc.getQueryState(key);
    return (
      scope.current() &&
      state?.status === "success" &&
      state.fetchStatus === "idle" &&
      !state.isInvalidated
    );
  };
  const native =
    options.isSuccess && fresh(optionsKey) && options.data.domain === domain ? options.data : null;
  const list = follows.isSuccess && fresh(listKey) ? follows.data : null;
  const selectionResult = creatorFollowSelectionSchema.safeParse(
    selected && {
      identity: selected,
      representationProfileId: domain === "book" ? null : profileId || null,
      ...(domain === "book"
        ? { formats: formats.map((format) => ({ format, qualityProfileId: profileId })) }
        : {}),
    }
  );
  const selection = selectionResult.success ? selectionResult.data : null;
  const selectedRevision = JSON.stringify(selection);
  const selectionRef = useRef(selectedRevision);
  selectionRef.current = selectedRevision;
  const pending = busy || write.pending || write.uncertain;
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      flight.current?.abort();
      token.current = null;
    };
  }, []);
  const clearReview = () => {
    token.current = null;
    setReview(null);
    setSaved(false);
    setFailed(false);
  };
  const changeIdentity = (identity: CreatorFollowIdentity) => {
    clearReview();
    setSelected(identity);
  };
  async function readAction<T>(
    run: (signal: AbortSignal) => Promise<T>,
    accept: (value: T) => void
  ) {
    if (lock.current || pending || !scope.current()) return;
    lock.current = true;
    setBusy(true);
    setFailed(false);
    setSaved(false);
    const controller = new AbortController();
    flight.current = controller;
    const timeout = window.setTimeout(() => controller.abort(), 30_000);
    try {
      const value = await run(controller.signal);
      controller.signal.throwIfAborted();
      if (!alive.current || !live.current.current()) return;
      accept(value);
    } catch {
      if (alive.current && live.current.current()) setFailed(true);
    } finally {
      window.clearTimeout(timeout);
      lock.current = false;
      if (flight.current === controller) flight.current = null;
      if (alive.current) setBusy(false);
    }
  }
  function search() {
    const q = query.trim();
    if (q.length < 2 || q.length > 100) return;
    clearReview();
    setSelected(null);
    setResults(null);
    void readAction(
      async (signal) =>
        creatorFollowSearchViewSchema.parse(
          await api("/creator-follows/people/search", {
            method: "POST",
            body: JSON.stringify({ provider, q }),
            signal,
          })
        ),
      (value) => {
        if (value.provider !== provider || value.q !== q) {
          setFailed(true);
          return;
        }
        setResults(value);
      }
    );
  }
  function prepare() {
    if (!selection || !native || pending) return;
    const requested = selection,
      captured = selectedRevision;
    clearReview();
    void readAction(
      async (signal) =>
        readCreatorFollowReview(
          await api("/creator-follows/preview", {
            method: "POST",
            body: JSON.stringify(requested),
            signal,
          })
        ),
      (value) => {
        if (
          !value ||
          selectionRef.current !== captured ||
          !creatorFollowReviewCurrent(value, requested)
        ) {
          setFailed(true);
          return;
        }
        const { reviewToken, ...view } = value;
        token.current = reviewToken;
        setReview(view);
      }
    );
  }
  async function save(enabled: boolean) {
    if (
      !review ||
      !selection ||
      !token.current ||
      pending ||
      lock.current ||
      !native ||
      !mode.mutationsAllowed ||
      !scope.current()
    )
      return;
    const complete = { ...review, reviewToken: token.current },
      captured = selectedRevision;
    if (
      !creatorFollowReviewCurrent(complete, selection) ||
      (enabled && review.heldReason !== null)
    ) {
      clearReview();
      return;
    }
    lock.current = true;
    setBusy(true);
    setFailed(false);
    try {
      if (!(await confirmAction(t("creatorFollow.confirm")))) return;
      if (
        !alive.current ||
        !live.current.current() ||
        !live.current.allowed ||
        !fresh(optionsKey) ||
        selectionRef.current !== captured ||
        !creatorFollowReviewCurrent(complete, selection)
      )
        return;
      token.current = null;
      setReview(null);
      await write.request(
        "/creator-follows",
        {
          method: "PUT",
          body: JSON.stringify({
            selection: complete.selection,
            expectedRevision: complete.expectedRevision,
            reviewToken: complete.reviewToken,
            expiresAt: complete.expiresAt,
            enabled,
          }),
        },
        (value): value is CreatorFollowAck =>
          isCreatorFollowSaved(value) &&
          value.enabled === enabled &&
          (complete.sourceId === null || value.sourceId === complete.sourceId)
      );
      if (alive.current && live.current.current()) {
        setSaved(true);
        void qc.invalidateQueries({ queryKey: ["creator-follows"] });
      }
    } catch {
      if (alive.current && live.current.current()) setFailed(true);
    } finally {
      lock.current = false;
      if (alive.current) setBusy(false);
    }
  }
  return (
    <div className="mt-3 space-y-4">
      <fieldset disabled={pending} className="grid gap-3 sm:grid-cols-2">
        <legend className="sr-only">{t("creatorFollow.title")}</legend>
        {!authorId && (
          <>
            <FormField htmlFor={`${base}-domain`} label={t("creatorFollow.domain")}>
              <SelectInput
                id={`${base}-domain`}
                value={domain}
                onChange={(event) => {
                  clearReview();
                  setDomain(event.target.value as Domain);
                  setSelected(null);
                  setResults(null);
                  setProfileId("");
                  setProfileCursor(null);
                }}
              >
                <option value="movie">{t("creatorFollow.movie")}</option>
                <option value="series">{t("creatorFollow.series")}</option>
              </SelectInput>
            </FormField>
            <FormField htmlFor={`${base}-role`} label={t("creatorFollow.role")}>
              <SelectInput
                id={`${base}-role`}
                value={role}
                onChange={(event) => {
                  clearReview();
                  setRole(event.target.value as "actor" | "director");
                  setSelected(null);
                }}
              >
                <option value="actor">{t("creatorFollow.actor")}</option>
                <option value="director">{t("creatorFollow.director")}</option>
              </SelectInput>
            </FormField>
          </>
        )}
        <FormField htmlFor={`${base}-name`} label={t("creatorFollow.searchName")}>
          <TextInput
            id={`${base}-name`}
            value={query}
            maxLength={100}
            onChange={(event) => {
              clearReview();
              setQuery(event.target.value);
              setResults(null);
              setSelected(null);
            }}
          />
        </FormField>
        <div className="self-end">
          <Button disabled={query.trim().length < 2 || !scope.current()} onClick={search}>
            {t("creatorFollow.search")}
          </Button>
        </div>
        <FormField htmlFor={`${base}-profile`} label={t("creatorFollow.profile")}>
          <SelectInput
            id={`${base}-profile`}
            value={profileId}
            disabled={!native}
            onChange={(event) => {
              clearReview();
              setProfileId(event.target.value);
            }}
          >
            <option value="">
              {domain === "book" ? t("creatorFollow.profile") : t("creatorFollow.nativeDefault")}
            </option>
            {native?.profiles.map((profile) => (
              <option key={profile.id} value={profile.id}>
                {profile.name}
              </option>
            ))}
          </SelectInput>
        </FormField>
        {native?.nextCursor && (
          <Button
            variant="ghost"
            onClick={() => {
              clearReview();
              setProfileId("");
              setProfileCursor(native.nextCursor);
            }}
          >
            {t("creatorFollow.moreProfiles")}
          </Button>
        )}
        {domain === "book" && (
          <fieldset className="space-y-2">
            <legend className="text-meta text-ink-2">{t("creatorFollow.formats")}</legend>
            {native?.formats.map((format) => (
              <label
                key={format}
                className="mr-3 inline-flex min-h-11 items-center gap-2 text-meta"
              >
                <ChoiceInput
                  type="checkbox"
                  checked={formats.includes(format)}
                  onChange={(event) => {
                    clearReview();
                    setFormats((previous) =>
                      event.target.checked
                        ? [...previous, format]
                        : previous.filter((item) => item !== format)
                    );
                  }}
                />
                {format.toUpperCase()}
              </label>
            ))}
          </fieldset>
        )}
      </fieldset>
      {results && (
        <ul className="space-y-2">
          {results.results.map((person) => (
            <li key={person.personId}>
              <Button
                disabled={pending}
                variant="ghost"
                onClick={() =>
                  changeIdentity(
                    provider === "tmdb"
                      ? {
                          provider,
                          personId: person.personId,
                          role,
                          domain: domain as "movie" | "series",
                        }
                      : {
                          provider,
                          personId: person.personId,
                          role: "author",
                          domain: "book",
                          authorIdentityId: authorId!,
                        }
                  )
                }
              >
                {t("creatorFollow.choose", { name: person.name })}
              </Button>
              {person.knownFor && (
                <span className="ml-2 text-meta text-ink-3">{person.knownFor}</span>
              )}
            </li>
          ))}
          {results.results.length === 0 && (
            <li className="text-meta">{t("creatorFollow.noMatch")}</li>
          )}
          {results.moreResults !== "no" && (
            <li className="text-meta text-ink-3">{t("creatorFollow.more")}</li>
          )}
        </ul>
      )}
      <Button disabled={!selection || !native || pending} onClick={prepare}>
        {t("creatorFollow.review")}
      </Button>
      {review && (
        <section
          className="space-y-2 rounded-control border border-rule p-3"
          aria-label={t("creatorFollow.review")}
        >
          <h3 className="text-ui font-semibold">{review.name}</h3>
          <p className="text-meta">{review.profiles.map((profile) => profile.name).join(" Ã‚Â· ")}</p>
          <p className="text-meta text-ink-3">
            {review.roots.map((root) => root.label).join(" Ã‚Â· ")}
          </p>
          <p className="text-meta text-ink-3">{t("creatorFollow.scope")}</p>
          <p className="text-meta">
            {t("creatorFollow.expires")}{" "}
            <ExactTime at={review.expiresAt}>{formatDateTime(review.expiresAt)}</ExactTime>
          </p>
          {review.heldReason === "author-monitoring-off" && (
            <p role="status" className="text-meta text-warning">
              {t("creatorFollow.authorOff")}{" "}
              {review.author && (
                <Link
                  to="/books/authors/$id"
                  params={{ id: review.author.id }}
                  className="text-accent underline"
                >
                  {review.author.name}
                </Link>
              )}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              disabled={pending || !mode.mutationsAllowed || review.heldReason !== null}
              onClick={() => void save(true)}
            >
              {t("creatorFollow.enable")}
            </Button>
            {review.sourceId && review.enabled && (
              <Button
                variant="ghost"
                disabled={pending || !mode.mutationsAllowed}
                onClick={() => void save(false)}
              >
                {t("creatorFollow.pause")}
              </Button>
            )}
          </div>
        </section>
      )}
      {pending && !write.uncertain && (
        <p role="status" className="text-meta">
          {t("common.loading")}
        </p>
      )}
      {!mode.mutationsAllowed && (
        <p role="status" className="text-meta text-warning">
          {t("creatorFollow.modeBlocked")}
        </p>
      )}
      {write.uncertain && (
        <p role="alert" className="text-meta text-warning">
          {t("settingsPanels.uncertain")}
        </p>
      )}
      {failed && (
        <p role="alert" className="text-meta text-danger">
          {t("creatorFollow.failed")}
        </p>
      )}
      {saved && (
        <p role="status" className="text-meta">
          {t("creatorFollow.saved")}
        </p>
      )}
      {(options.isError || follows.isError) && (
        <QueryErrorState
          error={null}
          code="CREATOR-FOLLOW"
          onRetry={() => {
            clearReview();
            void options.refetch();
            void follows.refetch();
          }}
        />
      )}
      <section aria-label={t("creatorFollow.following")} className="border-t border-rule pt-3">
        <h3 className="text-ui font-medium">{t("creatorFollow.following")}</h3>
        {list ? (
          <>
            <ul className="mt-2 space-y-2">
              {list.follows.map((follow) => (
                <li key={follow.sourceId} className="flex flex-wrap items-center gap-2 text-meta">
                  <span>
                    {follow.name} Ã‚Â·{" "}
                    {t(follow.enabled ? "creatorFollow.enabled" : "creatorFollow.paused")}
                  </span>
                  {follow.health === "needs-review" && <p role="status" className="basis-full text-warning">{t("creatorFollow.unknown")}</p>}
                  {follow.identity.provider === "tmdb" && !authorId ? (
                    <Button
                      variant="ghost"
                      disabled={pending}
                      onClick={() => {
                        clearReview();
                        setDomain(follow.identity.domain as Domain);
                        setRole(follow.identity.role as "actor" | "director");
                        setProfileId("");
                        setProfileCursor(null);
                        setSelected(follow.identity);
                      }}
                    >
                      {t("creatorFollow.change")}
                    </Button>
                  ) : follow.identity.provider === "openlibrary" &&
                    follow.identity.authorIdentityId === authorId ? (
                    <Button
                      variant="ghost"
                      disabled={pending}
                      onClick={() => changeIdentity(follow.identity)}
                    >
                      {t("creatorFollow.change")}
                    </Button>
                  ) : follow.identity.provider === "openlibrary" ? (
                    <Link
                      to="/books/authors/$id"
                      params={{ id: follow.identity.authorIdentityId }}
                      className="text-accent underline"
                    >
                      {t("creatorFollow.change")}
                    </Link>
                  ) : null}
                </li>
              ))}
            </ul>
            {list.follows.length === 0 && (
              <p className="mt-2 text-meta text-ink-3">{t("creatorFollow.empty")}</p>
            )}
            {list.nextCursor && (
              <Button
                variant="ghost"
                disabled={pending}
                onClick={() => setListCursor(list.nextCursor)}
              >
                {t("creatorFollow.moreFollows")}
              </Button>
            )}
            {(!list.complete || list.unavailable > 0) && (
              <p className="mt-2 text-meta text-warning">{t("creatorFollow.unknown")}</p>
            )}
          </>
        ) : (
          <p role="status" className="mt-2 text-meta text-ink-3">
            {t("creatorFollow.unknown")}
          </p>
        )}
      </section>
    </div>
  );
}
