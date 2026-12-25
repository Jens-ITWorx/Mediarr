import { formatDateTime } from "./format.js";
import { t, type MessageKey } from "../i18n/messages.js";

/** Why a finished download could not be read for import, as the server records it. */
const PATH_HOLDS: Record<string, MessageKey> = {
  output_path_unavailable: "failure.path.output",
  mapping_unavailable: "failure.path.mapping",
  source_unavailable: "failure.path.source",
  source_inventory_unavailable: "failure.path.inventory",
};
const PATH_HOLD = /^import_path_blocked:\s*([a-z_]+)(?::\s*(\S+))?$/;

/** A stored failure in words. Anything else is a provider's own text and stays exactly as it is. */
export function failureText(reason: string): string {
  const match = PATH_HOLD.exec(reason.trim());
  const key = match?.[1] ? PATH_HOLDS[match[1]] : undefined;
  if (!key) return reason;
  const at = match?.[2] && Number.isFinite(Date.parse(match[2])) ? match[2] : null;
  return at ? `${t(key)} ${t("failure.checkedAt", { time: formatDateTime(at) })}` : t(key);
}
