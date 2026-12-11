# Offline Sonarr/Radarr configuration import

SN078 accepts an uploaded ZIP as a configuration source in Migration Center. It is not a database
restore. Preview and apply reuse the existing migration mapper, redaction, source fingerprint,
provenance reports and pre-apply recovery snapshot. Apply requires the same original ZIP and the
reviewed policy choice. Configuration writes recheck the current administrator, session and runtime
authority in each owning transaction. Apply remains blocked under Observe; preview is an exact
operational-audit exemption that creates only a redacted immutable report.

The reader admits one matching `sonarr.db`/legacy `nzbdrone.db` or `radarr.db`, reads it in memory
with SQLite read-only/query-only and trusted schema disabled, and does not execute uploaded SQL,
restore accounts, extract paths or touch media. Only literal configuration tables are queried.
Quality profiles/definitions, supported custom formats, tags and supported indexers use the shared
conversion. Explicit native review now selects Mediarr's displayed native default ranking;
unrepresented qualities stay disabled, donor groups/order are not retained and consistent aliases
may map together only with equivalent permissions and size bounds. The source mapping, omissions
and changed ranking are visible before apply. The default strict path remains unchanged. Ambiguous
group cutoffs, conflicting aliases, groups, sizes or scores remain explicit unsupported notes;
a skipped profile is not a successful conversion. No donor rank or parity evidence is invented.

The ZIP is not retained in reports or query caches. Config.xml, library records, roots, download
clients, schedules and history are excluded. Existing indexer keys may be present in the uploaded
database: previews/reports mask them and writes use the existing sealed secret store. The original
backup is therefore sensitive and should remain under the owner's control.

Limits are explicit refusals, never partial successful imports: 32 MiB compressed input, 128 MiB
declared and streamed output, 32 ZIP entries, 2,000 rows per selected configuration table, 2 MiB per
JSON configuration cell and at most two quality-group levels. Ambiguous case-folded member names,
encrypted members, links, unsafe paths, wrong-app databases and unknown quality IDs are refused.
Larger backups can continue through live migration; this limit does not constrain ordinary backups.

Source contract references: upstream [Sonarr backup composition](https://github.com/Sonarr/Sonarr/blob/develop/src/NzbDrone.Core/Backup/BackupService.cs),
[Radarr backup composition](https://github.com/Radarr/Radarr/blob/develop/src/NzbDrone.Core/Backup/BackupService.cs),
[Sonarr table mapping](https://github.com/Sonarr/Sonarr/blob/develop/src/NzbDrone.Core/Datastore/TableMapping.cs),
[Radarr table mapping](https://github.com/Radarr/Radarr/blob/develop/src/NzbDrone.Core/Datastore/TableMapping.cs),
and their separate [Sonarr quality IDs](https://github.com/Sonarr/Sonarr/blob/develop/src/NzbDrone.Core/Qualities/Quality.cs)
and [Radarr quality IDs](https://github.com/Radarr/Radarr/blob/develop/src/NzbDrone.Core/Qualities/Quality.cs).
App-specific ID differences are preserved; editable quality display titles are not identity.

Local synthetic ZIP/SQLite and actual API cases are construction evidence. Real owner backups,
provider-version diversity, PostgreSQL writes and final browser acceptance remain qualification
work. No old application or production dataset is changed by these fixtures.
