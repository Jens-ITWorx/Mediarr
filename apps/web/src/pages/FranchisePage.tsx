import { useQuery } from "@tanstack/react-query";
import { Link, useSearch } from "@tanstack/react-router";
import { mixedReadScope, useSession } from "../auth.js";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { addMissingHref, groupFranchise, parseFranchise } from "../lib/franchise.js";
import { Breadcrumb, EmptyState, PageHeader, QueryErrorState, SectionLabel, StateChip } from "../components/ui/index.js";

/**
 * SN108: a franchise such as Dune across films, series, books, audiobooks, games and music on one
 * page — built from the related-media links between library titles, with the film collections
 * they belong to showing which parts the library has and which it lacks.
 */
export function FranchisePage() {
  const { ref } = useSearch({ from: "/franchise" });
  const session = useSession();
  const scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  const franchise = useQuery({
    queryKey: ["franchise", ref, ...(scope ?? [null, null])],
    enabled: Boolean(ref),
    queryFn: async ({ signal }) => {
      const parsed = parseFranchise(await api<unknown>(`/relations/franchise?ref=${encodeURIComponent(ref ?? "")}`, { signal }));
      if (!parsed) throw new Error(t("franchise.unavailable"));
      return parsed;
    },
  });
  const data = franchise.data;
  const title = data?.items[0]?.title ? t("franchise.titleOf", { title: data.items[0].title }) : t("franchise.title");
  return (
    <div className="mx-auto px-5 pb-16 md:px-6 2xl:px-4">
      <Breadcrumb items={[{ label: t("franchise.title") }, { label: data?.items[0]?.title ?? t("franchise.title") }]} />
      <PageHeader eyebrow={t("franchise.title")} {...{ title }} subtitle={t("franchise.intro")} />
      {!ref ? (
        <p className="mt-4 text-ui text-ink-2">{t("franchise.noRef")}</p>
      ) : franchise.isPending ? (
        <p role="status" className="mt-4 text-meta text-ink-3">{t("franchise.loading")}</p>
      ) : franchise.isError ? (
        <div className="mt-4">
          <QueryErrorState error={franchise.error} onRetry={() => void franchise.refetch()} />
        </div>
      ) : data!.items.length === 0 ? (
        <div className="mt-4">
          <EmptyState {...{ title: t("franchise.emptyTitle") }} description={t("franchise.emptyBody")} illustration={false} />
        </div>
      ) : (
        <div className="mt-4 grid gap-6">
          {groupFranchise(data!.items).map((group) => (
            <section key={group.kind} aria-label={t(`palette.kind.${group.kind}` as "palette.kind.movie")}>
              <SectionLabel as="h2">{t(`palette.kind.${group.kind}` as "palette.kind.movie")}</SectionLabel>
              <ul className="mt-2 grid gap-1 text-ui">
                {group.items.map((item) => (
                  <li key={item.ref} className="flex flex-wrap items-center gap-2">
                    {item.route ? (
                      <Link to={item.route} className="text-accent underline">{item.title}</Link>
                    ) : (
                      <span>{item.title}</span>
                    )}
                    <StateChip tone="success">{t("franchise.have")}</StateChip>
                  </li>
                ))}
              </ul>
            </section>
          ))}
          {data!.collections.map((collection) => (
            <section key={collection.id} aria-label={collection.title}>
              <SectionLabel as="h2">{t("franchise.collection", { title: collection.title })}</SectionLabel>
              <p className="mt-1 text-meta text-ink-3">
                {t("franchise.collectionCount", {
                  have: collection.members.filter((member) => member.inLibrary).length,
                  total: collection.members.length,
                })}{" "}
                <Link to="/collections/$id" params={{ id: collection.id }} className="text-accent underline">{t("franchise.openCollection")}</Link>
              </p>
              <ul className="mt-2 grid gap-1 text-ui">
                {collection.members.map((member, index) => (
                  <li key={`${member.title}:${index}`} className="flex flex-wrap items-center gap-2">
                    {member.route ? (
                      <Link to={member.route} className="text-accent underline">{member.title}</Link>
                    ) : (
                      <span>{member.title}</span>
                    )}
                    {member.year ? <span className="text-meta text-ink-3">({member.year})</span> : null}
                    {member.inLibrary ? (
                      <StateChip tone="success">{t("franchise.have")}</StateChip>
                    ) : (
                      <>
                        <StateChip tone="warning">{t("franchise.missing")}</StateChip>
                        {/* SN107: one click to the normal add flow with the title filled in */}
                        <a href={addMissingHref(collection.domain, member.title)} className="text-meta text-accent underline">
                          {t("franchise.add", { title: member.title })}
                        </a>
                      </>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          ))}
          {data!.truncated && <p className="text-meta text-ink-3">{t("franchise.truncated")}</p>}
          <p className="text-meta text-ink-3">{t("franchise.scope")}</p>
        </div>
      )}
    </div>
  );
}
