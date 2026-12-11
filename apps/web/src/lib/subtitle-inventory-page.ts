import { t } from "../i18n/messages.js";
export const SUBTITLE_INVENTORY_PAGE_SIZE = 50;
export const SUBTITLE_INVENTORY_MAX_OFFSET = 1_000_000;

export function subtitleInventoryPagination(value: unknown, offset: number) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    !("limit" in value) ||
    value.limit !== SUBTITLE_INVENTORY_PAGE_SIZE ||
    !("offset" in value) ||
    value.offset !== offset ||
    !Number.isInteger(offset) ||
    offset < 0 ||
    offset > SUBTITLE_INVENTORY_MAX_OFFSET ||
    !("hasMore" in value) ||
    typeof value.hasMore !== "boolean"
  )
    throw new Error(t("residual.unverified_subtitle_inventory_page_a5cc17"));
  return { limit: SUBTITLE_INVENTORY_PAGE_SIZE, offset, hasMore: value.hasMore };
}
