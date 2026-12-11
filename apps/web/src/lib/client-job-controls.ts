/** The per-job capabilities behind the "Files & seeding" controls. */
export const JOB_CONTROL_CAPABILITIES = [
  "supportsFilePriorities",
  "reportsTrackers",
  "supportsReannounce",
  "supportsSeedPolicy",
  "supportsMoveCompleted",
] as const;

export interface ClientCapabilityView {
  clients?: readonly { id: string; kind: string }[];
  supportedKinds?: readonly { kind: string; capabilities?: Record<string, unknown> }[];
}

/**
 * OP031: whether a client's adapter declares any per-job control, from the client list the page
 * already reads. `null` means unknown (list not loaded, older server, unknown client): the caller
 * then keeps the button, whose panel explains per control what is unsupported.
 */
export function clientSupportsJobControls(
  clientId: string,
  view: ClientCapabilityView | undefined
): boolean | null {
  const kind = view?.clients?.find((client) => client.id === clientId)?.kind;
  if (!kind) return null;
  const capabilities = view?.supportedKinds?.find((entry) => entry.kind === kind)?.capabilities;
  if (!capabilities) return null;
  return JOB_CONTROL_CAPABILITIES.some((key) => capabilities[key] === true);
}

/**
 * OP038: whether a client's adapter declares one specific capability (for example
 * `supportsReannounce`); null = unknown, so the caller does not offer a control it cannot vouch for.
 */
export function clientSupportsCapability(
  clientId: string,
  view: ClientCapabilityView | undefined,
  key: (typeof JOB_CONTROL_CAPABILITIES)[number]
): boolean | null {
  const kind = view?.clients?.find((client) => client.id === clientId)?.kind;
  if (!kind) return null;
  const capabilities = view?.supportedKinds?.find((entry) => entry.kind === kind)?.capabilities;
  if (!capabilities) return null;
  return capabilities[key] === true;
}
