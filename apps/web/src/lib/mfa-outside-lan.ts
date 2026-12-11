import type { MessageKey } from "../i18n/messages.js";

/** ST096: what the server reports about the outside-LAN rule (address details for admins only). */
export interface OutsideLanStatus {
  required: boolean;
  requestAddress?: string;
  requestIsLan?: boolean;
  trustedProxiesConfigured?: boolean;
  forwardedHeaderPresent?: boolean;
  sessionHasSecondFactor?: boolean;
}

export interface OutsideLanNote {
  tone: "info" | "warning";
  key: MessageKey;
}

/**
 * The explanation shown next to the switch: how Mediarr sees this request's address and whether the
 * rule can work. The most important problem comes first; the list is empty when nothing is known.
 */
export function outsideLanNotes(status: OutsideLanStatus | undefined): OutsideLanNote[] {
  if (!status || status.requestAddress === undefined) return [];
  const notes: OutsideLanNote[] = [];
  // A proxy forwards the client, but Mediarr does not trust it: every visitor looks like the proxy.
  if (status.forwardedHeaderPresent && !status.trustedProxiesConfigured)
    notes.push({ tone: "warning", key: "st096.proxyNotTrusted" });
  notes.push({
    tone: "info",
    key: status.trustedProxiesConfigured ? "st096.addressFromProxy" : "st096.addressDirect",
  });
  notes.push({ tone: "info", key: status.requestIsLan ? "st096.seenAsLan" : "st096.seenAsOutside" });
  if (!status.requestIsLan && !status.sessionHasSecondFactor)
    notes.push({ tone: "warning", key: "st096.wouldLockOut" });
  return notes;
}

/** Turning the rule on is refused server-side when it would sign this session out. */
export function outsideLanLocksOut(status: OutsideLanStatus | undefined): boolean {
  return Boolean(status && status.requestIsLan === false && !status.sessionHasSecondFactor);
}
