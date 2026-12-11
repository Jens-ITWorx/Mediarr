# Client network namespace observation (FE073)

This optional reference integration measures ordinary IPv4/IPv6 egress **inside a declared download client's Linux network namespace**. It warns when measured addresses leave the administrator's expected public CIDRs, or when proof is unavailable. It does not pause clients, change their configuration, enter namespaces, run commands or modify media.

`policy-matched` means the fresh, authenticated namespace measurements matched the configured ranges. It does **not** establish that a VPN provider is trustworthy, inspect DNS leaks, or prove application-specific proxy, interface-binding, socket-mark or protocol routing. Those remain deployment responsibilities. Mediarr's own host IP and a standalone Gluetun IP endpoint are not accepted as client-namespace evidence.

## External owner configuration gate

The deployment owner must place `scripts/client-network-probe.mjs` in an existing Node 24+ environment **already inside the client's network namespace**, with the client process visible in its PID namespace and `/proc` readable. A separate container merely on the same Docker bridge is insufficient. No probe is deployed or enabled automatically. Do not grant `nsenter`, arbitrary execution or shared-host administration to Mediarr.

The owner must establish the correct client PID and its exact Linux `comm` name (at most 15 characters), and configure these environment variables before starting the reference script:

| Variable | Required value |
| --- | --- |
| `MEDIARR_VPN_PROBE_ENABLED` | `1`; otherwise the script refuses startup |
| `MEDIARR_VPN_PROBE_CLIENT_ID` | Exact Mediarr download-client UUID |
| `MEDIARR_VPN_PROBE_CLIENT_BINDING` | `clientBinding` from administrator `GET /api/v1/download-clients/:id/vpn` |
| `MEDIARR_VPN_PROBE_CLIENT_PID` | PID of the actual download-client process, not the probe |
| `MEDIARR_VPN_PROBE_PROCESS_NAME` | Exact client `/proc/PID/comm` value |
| `MEDIARR_VPN_PROBE_TOKEN` | Owner-provisioned random shared credential, 32–256 printable ASCII characters without spaces; save the same value through the API |
| `MEDIARR_VPN_PROBE_BIND` | Default `127.0.0.1`; choose an explicitly reachable interface only inside the intended deployment |
| `MEDIARR_VPN_PROBE_PORT` | Default `8788` |

Run `node scripts/client-network-probe.mjs` in that preconfigured environment. The script never changes namespaces itself. A changed client host, port, transport, API base path, kind or username changes `clientBinding`; the old probe refuses the new binding until the owner verifies and reconfigures it. Keep clocks synchronized. Process disappearance, PID reuse/start-time drift, namespace drift, unreadable proof or mismatched process names yields no successful receipt.

Expose the endpoint only to the intended Mediarr instance. HTTPS is the default requirement for the configured URL. Plain HTTP requires an explicit `allowHttp: true` opt-in and an owner-approved network; it transports the bearer credential without TLS. LAN endpoints additionally require the deployment's existing `MEDIARR_ALLOW_PRIVATE_HOSTS` allowance. Redirects are refused, and credentials must not appear in URLs.

## Administrator API

`GET /api/v1/download-clients/:id/vpn` returns public configuration, `clientBinding`, credential presence and the last current-bound observation. It never returns the shared credential. Observations older than ten minutes or belonging to a changed client configuration become unknown.

`PUT /api/v1/download-clients/:id/vpn` accepts:

```json
{
  "config": {
    "enabled": true,
    "endpoint": "https://owner-managed-probe.example",
    "allowHttp": false,
    "expectedProcessName": "qbittorrent-nox",
    "expectedCidrs": ["8.8.8.0/24"]
  },
  "token": "owner-provisioned-credential-of-at-least-32-characters"
}
```

The address above is synthetic policy data, not a VPN recommendation. Supply the actual expected public ranges from the deployment owner. Omit `token` to retain the sealed credential. Configuration writes retain fresh administrator/session/mode authority through their transaction; Observe/deny-all refuses them. Credentials use the existing encrypted download-client settings store and its key rotation.

`POST /api/v1/download-clients/:id/vpn/observe` requests one fresh read observation. Periodic `download-clients.vpn-observe` READ jobs use the same service, in bounded serial pages. The supported product action is warning only: a mismatch or unknown proof raises Attention; a later complete policy match clears that finding. Disabling observation is not positive recovery proof.

## Receipt contract and limits

The probe checks `/proc/self/ns/net` against `/proc/CLIENT_PID/ns/net`, the exact `comm` name and process start ticks before and after measurement. The request carries a random nonce, current client binding and timestamp; HMAC-SHA256 binds them to the shared credential. The response is bounded to 16 KiB, signed over its exact UTF-8 JSON body, and carries the same client UUID/binding/nonce plus a fresh measurement time. No endpoint may simply echo arbitrary client identity or binding from the request: the reference agent compares them to its fixed owner configuration.

IPv4 uses `https://api.ipify.org?format=json`; IPv6 uses `https://api6.ipify.org?format=json`, through direct Node HTTPS sockets in the proven namespace. No environment HTTP proxy is used. Each read has a five-second deadline and a 1 KiB response limit. Missing IPv6 measurement remains unknown unless every bounded kernel IPv6 interface configuration, including `all` and `default`, reports disabled both before and after measurement. A measured family without an expected policy range is unknown. Any measured public address outside its explicit family policy is an out-of-policy observation; it does not infer the cause.

Reference sources: [Linux namespace identity](https://man7.org/linux/man-pages/man7/namespaces.7.html), [ipify family-specific endpoints](https://www.ipify.org/), [qBittorrent preference API](https://github.com/qbittorrent/qBittorrent/wiki/WebUI-API-%28qBittorrent-5.0%29), [Gluetun authenticated control API](https://github.com/qdm12/gluetun-wiki/blob/main/setup/advanced/control-server.md). The last two supply useful configuration/host evidence but do not establish that a separate probe shares the client's namespace.

## Acceptance boundary

Local fixture checks prove authentication, nonce/config/process binding, before/after namespace drift refusal, IPv4/IPv6 policy handling, encrypted persistence, current-config drift and safe unknown states. They do not prove any live deployment. The external owner must provision the agent correctly, verify its namespace/PID/binding and expected ranges, and demonstrate a fresh signed observation before relying on this integration. No live client mutation or probe deployment is part of the local implementation evidence.
