import { z } from "zod";

const configSchema = z.object({ enabled: z.boolean(), endpoint: z.string().max(2048), allowHttp: z.boolean(), expectedProcessName: z.string().max(15), expectedCidrs: z.array(z.string().max(80)).max(64) });
const observationSchema = z.object({ checkedAt: z.string().datetime(), status: z.enum(["disabled", "unknown", "policy-matched", "outside-policy"]), reason: z.enum(["disabled", "probe-unavailable", "configuration-changed", "coverage-incomplete", "expected-ranges", "unexpected-egress"]), scope: z.literal("client-network-namespace"), ipv4: z.string().nullable(), ipv6: z.string().nullable(), ipv6Disabled: z.boolean() });
const viewSchema = z.object({ config: configSchema.nullable(), clientBinding: z.string().regex(/^[a-f0-9]{64}$/), tokenPresent: z.boolean(), observation: observationSchema });
export type ClientNetworkView = z.infer<typeof viewSchema>;
export type ClientNetworkDraft = z.infer<typeof configSchema>;
export const emptyClientNetworkDraft = (): ClientNetworkDraft => ({ enabled: false, endpoint: "", allowHttp: false, expectedProcessName: "", expectedCidrs: [] });
export function readClientNetworkView(value: unknown): ClientNetworkView | null { const parsed = viewSchema.safeParse(value); return parsed.success ? parsed.data : null; }
export function currentClientNetworkObservation(view: ClientNetworkView, now = Date.now()) {
  const age = now - Date.parse(view.observation.checkedAt);
  if (!view.config) return { ...view.observation, status: "unknown" as const, reason: "probe-unavailable" as const, ipv4: null, ipv6: null, ipv6Disabled: false };
  if (!view.config.enabled) return { ...view.observation, status: "disabled" as const, reason: "disabled" as const, ipv4: null, ipv6: null, ipv6Disabled: false };
  if (age < 0 || age > 600_000 || view.observation.status === "disabled") return { ...view.observation, status: "unknown" as const, reason: "probe-unavailable" as const, ipv4: null, ipv6: null, ipv6Disabled: false };
  return view.observation;
}
export function clientNetworkPayload(draft: ClientNetworkDraft, token: string, tokenPresent: boolean) {
  const parsed = configSchema.safeParse(draft);
  if (!parsed.success || token && !/^[\x21-\x7e]{32,256}$/.test(token)) return null;
  if (draft.enabled && (!token && !tokenPresent || !/^[A-Za-z0-9_.-]{1,15}$/.test(draft.expectedProcessName) || !draft.expectedCidrs.length || draft.expectedCidrs.some(cidr => !/^[\da-fA-F:.]+\/\d{1,3}$/.test(cidr)))) return null;
  if (draft.enabled || draft.endpoint) {
    try { const url = new URL(draft.endpoint); if (!(["https:", ...(draft.allowHttp ? ["http:"] : [])].includes(url.protocol)) || url.username || url.password || url.search || url.hash) return null; } catch { return null; }
  }
  return { config: parsed.data, ...(token ? { token } : {}) };
}
export function matchesClientNetworkReceipt(value: unknown, expected: NonNullable<ReturnType<typeof clientNetworkPayload>>): value is ClientNetworkView {
  const parsed = readClientNetworkView(value), actual = parsed?.config;
  return Boolean(actual && actual.enabled === expected.config.enabled && actual.endpoint === expected.config.endpoint && actual.allowHttp === expected.config.allowHttp && actual.expectedProcessName === expected.config.expectedProcessName && JSON.stringify(actual.expectedCidrs) === JSON.stringify(expected.config.expectedCidrs) && (!expected.token || parsed?.tokenPresent));
}
