import { useQuery } from "@tanstack/react-query";
import { Link, useSearch } from "@tanstack/react-router";
import { mixedReadScope, useSession } from "../auth.js";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { parsePersonProfile } from "../lib/people.js";
import { CreatorFollowPanel } from "../components/CreatorFollowPanel.js";
import {
  Breadcrumb,
  EmptyState,
  PageHeader,
  QueryErrorState,
  SectionLabel,
} from "../components/ui/index.js";

/**
 * SN047 / SN110: everything of one person in the library — books they wrote, audiobooks they wrote
 * or narrated, and their music. Movies and series carry no cast or directors in Mediarr; the page
 * says so instead of showing an empty "films" list as if there were none.
 */
export function PersonPage() {
  const { name } = useSearch({ from: "/person" });
  const session = useSession();
  const scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  const profile = useQuery({
    queryKey: ["person", name, ...(scope ?? [null, null])],
    enabled: Boolean(name),
    queryFn: async ({ signal }) => {
      const parsed = parsePersonProfile(
        await api<unknown>(`/people/profile?name=${encodeURIComponent(name ?? "")}`, { signal })
      );
      if (!parsed) throw new Error(t("person.unavailable"));
      return parsed;
    },
  });
  const title = name ?? t("person.title");
  const data = profile.data;
  const empty =
    data && data.books.length === 0 && data.audiobooks.length === 0 && data.artists.length === 0;
  return (
    <div className="mx-auto px-5 pb-16 md:px-6 2xl:px-4">
      <Breadcrumb items={[{ label: t("person.title") }, { label: title }]} />
      <PageHeader eyebrow={t("person.title")} {...{ title }} />
      {name && <CreatorFollowPanel name={name} />}
      {!name ? (
        <p className="mt-4 text-ui text-ink-2">{t("person.noName")}</p>
      ) : profile.isPending ? (
        <p role="status" className="mt-4 text-meta text-ink-3">
          {t("person.loading")}
        </p>
      ) : profile.isError ? (
        <div className="mt-4">
          <QueryErrorState error={profile.error} onRetry={() => void profile.refetch()} />
        </div>
      ) : empty ? (
        <div className="mt-4">
          <EmptyState
            {...{ title: t("person.emptyTitle") }}
            description={t("person.emptyBody")}
            illustration={false}
          />
        </div>
      ) : (
        <div className="mt-4 grid gap-6">
          {data!.books.length > 0 && (
            <section aria-label={t("person.books")}>
              <SectionLabel as="h2">{t("person.books")}</SectionLabel>
              <ul className="mt-2 grid gap-1 text-ui">
                {data!.books.map((book) => (
                  <li key={book.id}>
                    <Link
                      to="/books/$id"
                      params={{ id: book.id }}
                      className="text-accent underline"
                    >
                      {book.title}
                    </Link>
                    {book.year ? <span className="text-ink-3"> ({book.year})</span> : null}
                  </li>
                ))}
              </ul>
            </section>
          )}
          {data!.audiobooks.length > 0 && (
            <section aria-label={t("person.audiobooks")}>
              <SectionLabel as="h2">{t("person.audiobooks")}</SectionLabel>
              <ul className="mt-2 grid gap-1 text-ui">
                {data!.audiobooks.map((book) => (
                  <li key={book.id}>
                    <Link
                      to="/audiobooks/$id"
                      params={{ id: book.id }}
                      className="text-accent underline"
                    >
                      {book.title}
                    </Link>
                    <span className="text-meta text-ink-3">
                      {" "}
                      · {t(book.role === "author" ? "person.role.author" : "person.role.narrator")}
                    </span>
                  </li>
                ))}
              </ul>
              {data!.audiobooks.some((book) => book.role === "narrator") && (
                <p className="mt-2 text-meta">
                  <Link
                    to="/audiobooks"
                    search={{ narrator: name }}
                    className="text-accent underline"
                  >
                    {t("person.filterNarrator", { name })}
                  </Link>
                </p>
              )}
            </section>
          )}
          {data!.artists.length > 0 && (
            <section aria-label={t("person.music")}>
              <SectionLabel as="h2">{t("person.music")}</SectionLabel>
              <ul className="mt-2 grid gap-1 text-ui">
                {data!.artists.map((artist) => (
                  <li key={artist.id}>
                    <Link
                      to="/music/artists/$id"
                      params={{ id: artist.id }}
                      className="text-accent underline"
                    >
                      {artist.name}
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {data!.truncated && <p className="text-meta text-ink-3">{t("person.truncated")}</p>}
        </div>
      )}
      {name && <p className="mt-6 text-meta text-ink-3">{t("person.videoNote")}</p>}
      {name && <p className="mt-1 text-meta text-ink-3">{t("person.sameName")}</p>}
    </div>
  );
}
