# Calendar feeds — iCalendar compatibility (master TODO 072/073)

Mediarr publishes its calendar as an **iCalendar (RFC 5545) subscription feed**. This is the
format every mainstream calendar client subscribes to; it needs no account on the client side and
no write access. CalDAV (RFC 4791) is deliberately **not** offered — see "Why not CalDAV".

## Endpoint

```
GET /feeds/calendar.ics?token=<feed token>[&domains=…][&status=…][&monitored=…][&past=N][&future=N]
```

- `token` — a **scoped feed token** (`calendar-feed` scope) issued once from Calendar → "Create
  iCal feed token". It is not a session and cannot call any other API. Revoke it under Security →
  API Tokens; a revoked token yields `401` and the client shows the subscription as broken.
- `domains` — comma list of `movie,episode,comic,podcast,audiobook` (default: all).
- `status` — comma list of `downloaded,missing,unaired,unmonitored` (default: all).
- `monitored` — `monitored` | `unmonitored` (default: both).
- `past` / `future` — window in days around now (defaults 7 / 30, capped at 180 / 365).

One token can feed several client calendars with different filters (for example an "Episodes
tonight" calendar with `domains=episode&status=unaired&future=7`).

## Event mapping

| Mediarr entry | VEVENT |
| --- | --- |
| date-only entry (air date, cinema/digital/physical release, store/cover date, publication date) | all-day event: `DTSTART;VALUE=DATE`, exclusive `DTEND` (next day) |
| entry with a real instant (podcast publish time) | timed event: `DTSTART` in UTC; the client renders it in its own zone |
| `UID` | `<domain>-<identity>@mediarr` — stable across republishes, so clients update in place |
| `SUMMARY` | title (`Series S01E02 — Episode title`, `Movie`, `Comic #12 — Title`, …) |
| `CATEGORIES` | `<Domain>,<status>` — clients that colour by category can colour by domain |
| `DESCRIPTION` | domain · release type · status (+ "not monitored") |

Content lines are folded at 70 characters (RFC 5545 §3.1) and `,` `;` `\` are escaped, so long
titles and titles with commas survive every parser we tested against (Apple Calendar, Google
Calendar, Outlook, Thunderbird, Nextcloud Calendar — all consume plain iCalendar subscriptions).

## Client notes

- **Google Calendar** refreshes subscribed URLs on its own schedule (typically 12–24 h). This is a
  Google-side limit; the feed itself is generated on every request.
- **Apple Calendar / iOS** — "Add Subscription", refresh interval configurable down to 5 minutes.
- **Outlook** — "Add calendar → Subscribe from web".
- **Thunderbird / Nextcloud** — "New calendar → On the network → iCalendar (ICS)".
- The feed is served over whatever scheme Mediarr is reachable on. Most clients accept `http://` on
  a LAN, but Google requires a publicly reachable HTTPS URL to subscribe at all.

## Why not CalDAV

CalDAV is a two-way protocol (create/move/delete events from the client). Every Mediarr calendar
entry is *derived* from library truth — an air date, a file on disk, a monitoring flag — so a
client-side edit has no meaningful target: moving an "episode airs" event cannot move the
broadcast, and deleting it would have to mean "unmonitor", which is a decision the product wants
made deliberately in its own UI. A read-only CalDAV collection would add a WebDAV/REPORT surface
with per-client quirks and no benefit over an ICS subscription, which every CalDAV client already
supports. Should a genuine two-way use case appear (for example, dragging an event to schedule a
manual search), it belongs in the roadmap as its own decision, not as a side effect of the feed.
