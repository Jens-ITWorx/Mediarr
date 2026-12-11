import { t } from "../i18n/messages.js";
import { musicOrganizationPageQuerySchema, musicOrganizationPageSchema } from "@mediarr/contracts";

export function musicOrganizationPagePath(
  resourceRef: string,
  after: string | null,
  revision: string | null
) {
  const query = musicOrganizationPageQuerySchema.parse({
    resourceRef,
    ...(after ? { after } : {}),
    ...(revision ? { expectedRevision: revision } : {}),
  });
  return `/library/music-organize-preview?${new URLSearchParams({
    resourceRef: query.resourceRef,
    ...(query.after ? { after: query.after } : {}),
    ...(query.expectedRevision ? { expectedRevision: query.expectedRevision } : {}),
  })}`;
}
export function parseMusicOrganizationPage(
  raw: unknown,
  resourceRef: string,
  revision: string | null
) {
  const page = musicOrganizationPageSchema.parse(raw);
  if (page.resourceRef !== resourceRef || (revision && page.page.revision !== revision))
    throw new Error(t("residual.music_organization_scope_changed_reload_the_album_09c785"));
  return page;
}
