import { sql, ValueListNode, ValueNode, ValuesNode, type KyselyPlugin } from "kysely";
import { Migrator, type Migration, type MigrationProvider } from "kysely/migration";
import type { Db } from "./connect.js";
import * as m0067 from "./migrations/0067_acquisition_delays.js";
import * as m0069 from "./migrations/0069_music_catalog.js";
import * as m0068 from "./migrations/0068_quality_groups.js";
import * as m0070 from "./migrations/0070_acquisition_exclusions.js";
import * as m0071 from "./migrations/0071_media_collections.js";
import * as m0072 from "./migrations/0072_search_attempt_representation.js";
import * as m0073 from "./migrations/0073_media_collection_revision.js";
import * as m0074 from "./migrations/0074_subtitle_translation_providers.js";
import * as m0075 from "./migrations/0075_integrity_duplicate_plans.js";
import * as m0076 from "./migrations/0076_recycle_intents.js";
import * as m0077 from "./migrations/0077_file_asset_release_revision.js";
import * as m0078 from "./migrations/0078_release_restrictions.js";
import * as m0079 from "./migrations/0079_resource_execution_generation.js";
import * as m0080 from "./migrations/0080_book_edition_metadata_fields.js";
import * as m0081 from "./migrations/0081_audiobook_import_fulfillment.js";
import * as m0082 from "./migrations/0082_book_hunt_delay_target.js";
import * as m0083 from "./migrations/0083_book_format_quality_profile.js";
import * as m0084 from "./migrations/0084_rename_operations.js";
import * as m0085 from "./migrations/0085_series_file_assignments.js";
import * as m0086 from "./migrations/0086_movie_file_assignments.js";
import * as m0087 from "./migrations/0087_music_import_fulfillments.js";
import * as m0088 from "./migrations/0088_music_import_execution_claims.js";
import * as m0089 from "./migrations/0089_music_file_assignments.js";
import * as m0090 from "./migrations/0090_series_search_intents.js";
import * as m0091 from "./migrations/0091_music_receipt_chain_indexes.js";
import * as m0092 from "./migrations/0092_staged_derivations.js";
import * as m0093 from "./migrations/0093_staged_derivation_retirement.js";
import * as m0094 from "./migrations/0094_album_first_release_date.js";
import * as m0095 from "./migrations/0095_music_representation_ownership.js";
import * as m0096 from "./migrations/0096_music_add_requests.js";
import * as m0097 from "./migrations/0097_music_rendition_imports.js";
import * as m0098 from "./migrations/0098_music_edition_artist_credits.js";
import * as m0099 from "./migrations/0099_book_isbn_write_guard.js";
import * as m0100 from "./migrations/0100_book_import_fulfillments.js";
import * as m0101 from "./migrations/0101_book_series_position_precision.js";
import * as m0102 from "./migrations/0102_audio_quality_policy.js";
import * as m0103 from "./migrations/0103_audiobook_acquisition_intents.js";
import * as m0104 from "./migrations/0104_audiobook_delay_bindings.js";
import * as m0105 from "./migrations/0105_comic_reading_list_lifecycle.js";
import * as m0106 from "./migrations/0106_audiobook_desired_assignments.js";
import * as m0107 from "./migrations/0107_music_rendition_desired_assignments.js";
import * as m0108 from "./migrations/0108_decision_snapshot_audit.js";
import * as m0109 from "./migrations/0109_attention_explanation.js";
import * as m0110 from "./migrations/0110_podcast_retention_rules.js";
import * as m0111 from "./migrations/0111_grabs_indexer_window_index.js";
import * as m0112 from "./migrations/0112_podcast_enclosure_revisions.js";
import * as m0113 from "./migrations/0113_file_quality_overrides.js";
import * as m0114 from "./migrations/0114_file_release_group_overrides.js";
import * as m0115 from "./migrations/0115_media_relations.js";
import * as m0116 from "./migrations/0116_creator_pending_vods.js";
import * as m0117 from "./migrations/0117_creator_upgrade_checks.js";
import * as m0118 from "./migrations/0118_scene_mappings.js";
import * as m0119 from "./migrations/0119_anime_id_mappings.js";
import * as m0120 from "./migrations/0120_websub_subscriptions.js";
import * as m0121 from "./migrations/0121_media_transcripts.js";
import * as m0122 from "./migrations/0122_tdarr_derivations.js";
import * as m0123 from "./migrations/0123_file_language_overrides.js";
import * as m0124 from "./migrations/0124_periodicals.js";
import * as m0125 from "./migrations/0125_media_server_play_states.js";
import * as m0126 from "./migrations/0126_file_custom_format_overrides.js";
import * as m0127 from "./migrations/0127_adult_domain.js";
import * as m0128 from "./migrations/0128_web_push.js";
import * as m0129 from "./migrations/0129_integrity_repair_plans.js";
import * as m0130 from "./migrations/0130_file_operations_target_path_index.js";
import * as m0131 from "./migrations/0131_movie_availability_release_blocklist.js";
import * as m0132 from "./migrations/0132_music_representation_release_grants.js";
import * as m0133 from "./migrations/0133_audiobook_representation_wishes.js";
import * as m0134 from "./migrations/0134_hardening_indexes.js";
import * as m0135 from "./migrations/0135_import_execution_leases.js";
import * as m0136 from "./migrations/0136_media_analysis_failures.js";
import * as m0137 from "./migrations/0137_lowercase_sort_titles.js";
import * as m0138 from "./migrations/0138_download_adoption_batches.js";
import * as m0139 from "./migrations/0139_video_root_overrides.js";
import * as m0140 from "./migrations/0140_series_slot_monitor_intents.js";
import * as m0141 from "./migrations/0141_series_slot_season_monitor_intents.js";
import * as m0142 from "./migrations/0142_series_native_monitor_revisions.js";
import * as m0143 from "./migrations/0143_torrent_retirements.js";
import * as m0144 from "./migrations/0144_integrity_repair_receipts.js";
import * as m0145 from "./migrations/0145_integrity_duplicate_assessments.js";
import * as m0146 from "./migrations/0146_integrity_music_repairs.js";
import * as m0147 from "./migrations/0147_integrity_audiobook_repairs.js";
import * as m0148 from "./migrations/0148_library_foreign_key_indexes.js";
import * as m0149 from "./migrations/0149_household_requests.js";
import * as m0150 from "./migrations/0150_list_source_run_limit.js";
import * as m0151 from "./migrations/0151_household_request_guards.js";
import * as m0152 from "./migrations/0152_decision_snapshot_recent_index.js";
import * as m0153 from "./migrations/0153_video_upgrade_history.js";
import * as m0154 from "./migrations/0154_video_upgrade_protection.js";
import * as m0155 from "./migrations/0155_api_token_usage_ip.js";
import * as m0156 from "./migrations/0156_comic_issue_file_facts.js";
import * as m0157 from "./migrations/0157_browser_mutation_receipts.js";
import * as m0158 from "./migrations/0158_settings_change_log.js";
import * as m0159 from "./migrations/0159_config_drafts.js";
import * as m0160 from "./migrations/0160_indexer_domains.js";
import * as m0161 from "./migrations/0161_delay_profile_scope.js";
import * as m0170 from "./migrations/0170_storage_capacity_samples.js";
import * as m0171 from "./migrations/0171_download_client_account_expiry.js";
import * as m0172 from "./migrations/0172_secret_set_events.js";
import * as m0185 from "./migrations/0185_observed_job_queue_tracker.js";
import * as m0190 from "./migrations/0190_series_trial_follow.js";
import * as m0200 from "./migrations/0200_quality_relaxations.js";
import * as m0201 from "./migrations/0201_new_item_rules.js";
import * as m0195 from "./migrations/0195_user_preferences.js";
import * as m0205 from "./migrations/0205_game_dump_verification.js";
import * as m0210 from "./migrations/0210_notification_target_pause.js";
import * as m0215 from "./migrations/0215_download_client_path_checks.js";
import * as m0216 from "./migrations/0216_release_blocklist_expiry.js";
import * as m0217 from "./migrations/0217_release_action_history.js";
import * as m0235 from "./migrations/0235_connection_health_samples.js";
import * as m0236 from "./migrations/0236_notification_watched_series_only.js";
import * as m0240 from "./migrations/0240_indexer_reenable_at.js";
import * as m0241 from "./migrations/0241_notification_message_format.js";
import * as m0245 from "./migrations/0245_book_author_pseudonyms.js";
import * as m0265 from "./migrations/0265_transcode_observations.js";
import * as m0260 from "./migrations/0260_download_client_throughput_samples.js";
import * as m0275 from "./migrations/0275_workbench_ignored_folders.js";
import * as m0290 from "./migrations/0290_held_grabs.js";
import * as m0291 from "./migrations/0291_music_list_indexes.js";
import * as m0292 from "./migrations/0292_audit_lookup_indexes.js";
import * as m0293 from "./migrations/0293_podcast_listened_retention.js";
import * as m0294 from "./migrations/0294_arr_history_imports.js";
import * as m0295 from "./migrations/0295_trakt_watched.js";
import * as m0296 from "./migrations/0296_migration_conflict_reviews.js";
import * as m0297 from "./migrations/0297_sweep_lookup_indexes.js";
import * as m0298 from "./migrations/0298_periodical_archives.js";
import * as m0299 from "./migrations/0299_periodical_retention_archive_policy.js";
import * as m0300 from "./migrations/0300_download_native_category_evidence.js";
import * as m0301 from "./migrations/0301_download_client_storage_evidence.js";
import * as m0302 from "./migrations/0302_video_upgrade_budget_reservations.js";
import * as m0303 from "./migrations/0303_series_episode_orders.js";
import * as m0304 from "./migrations/0304_book_edition_bibliography.js";
import * as m0305 from "./migrations/0305_video_file_release_claims.js";
import * as m0306 from "./migrations/0306_grab_episode_order_revision.js";
import * as m0307 from "./migrations/0307_movie_diary_imports.js";
import * as m0308 from "./migrations/0308_reader_item_bindings.js";
import * as m0309 from "./migrations/0309_music_play_count_bindings.js";
import * as m0310 from "./migrations/0310_music_play_count_observations.js";
import * as m0311 from "./migrations/0311_music_managed_playlists.js";
import * as m0312 from "./migrations/0312_comic_issue_creator_observations.js";
import * as m0318 from "./migrations/0318_identity_conflict_lookup.js";
import * as m0319 from "./migrations/0319_observe_authority_default.js";
import * as m0320 from "./migrations/0320_domain_import_completions.js";
import * as m0321 from "./migrations/0321_sonarr_report_holds.js";
import * as m0322 from "./migrations/0322_delay_bypass_highest_quality.js";
import * as m0323 from "./migrations/0323_music_artist_follows.js";
import * as m0324 from "./migrations/0324_music_edition_media_formats.js";
import * as m0325 from "./migrations/0325_comic_reading_list_volume.js";
import * as m0326 from "./migrations/0326_source_links.js";
import * as m0327 from "./migrations/0327_source_item_states.js";
import * as m0328 from "./migrations/0328_subtitle_profile_assignments.js";
import * as m0329 from "./migrations/0329_course_progress.js";
import * as m0330 from "./migrations/0330_bigint_progress_and_derivation_sizes.js";
import * as m0331 from "./migrations/0331_retention_lookup_indexes.js";
import * as m0335 from "./migrations/0335_music_album_acquisitions.js";
import * as m0340 from "./migrations/0340_subtitle_search_state.js";
import * as m0345 from "./migrations/0345_activity_attention_dismissals.js";
import * as m0350 from "./migrations/0350_source_link_decisions.js";
import * as m0317 from "./migrations/0317_media_server_collections.js";
import * as m0316 from "./migrations/0316_telegram_download_actions.js";
import * as m0315 from "./migrations/0315_trakt_watchlist.js";
import * as m0314 from "./migrations/0314_observe_action_intents.js";
import * as m0313 from "./migrations/0313_domain_profile_startpoints.js";
import * as m0280 from "./migrations/0280_list_removal_behavior.js";
import * as m0281 from "./migrations/0281_acquisition_delay_hold_end.js";
import * as m0285 from "./migrations/0285_notification_title_mutes.js";
import * as m0286 from "./migrations/0286_permission_requests.js";
import * as m0001 from "./migrations/0001_auth_baseline.js";
import * as m0002 from "./migrations/0002_identity_domain.js";
import * as m0003 from "./migrations/0003_jobs_events.js";
import * as m0004 from "./migrations/0004_storage_import.js";
import * as m0005 from "./migrations/0005_download_clients.js";
import * as m0006 from "./migrations/0006_indexers.js";
import * as m0007 from "./migrations/0007_release_policy.js";
import * as m0008 from "./migrations/0008_media_domains.js";
import * as m0009 from "./migrations/0009_subtitles.js";
import * as m0010 from "./migrations/0010_integrations.js";
import * as m0011 from "./migrations/0011_migration_center.js";
import * as m0012 from "./migrations/0012_hardening.js";
import * as m0013 from "./migrations/0013_representations.js";
import * as m0014 from "./migrations/0014_grab_representation.js";
import * as m0015 from "./migrations/0015_metadata_resilience.js";
import * as m0016 from "./migrations/0016_monitorable_sources.js";
import * as m0017 from "./migrations/0017_provider_credentials.js";
import * as m0018 from "./migrations/0018_comics.js";
import * as m0019 from "./migrations/0019_soulseek.js";
import * as m0020 from "./migrations/0020_soulseek_transfers.js";
import * as m0021 from "./migrations/0021_podcasts.js";
import * as m0022 from "./migrations/0022_creator_media.js";
import * as m0023 from "./migrations/0023_audiobooks.js";
import * as m0024 from "./migrations/0024_policy_layer.js";
import * as m0025 from "./migrations/0025_ownership_graph.js";
import * as m0026 from "./migrations/0026_resource_governance.js";
import * as m0027 from "./migrations/0027_feeds_release_push.js";
import * as m0028 from "./migrations/0028_operations.js";
import * as m0029 from "./migrations/0029_job_fencing.js";
import * as m0030 from "./migrations/0030_journal_atomicity.js";
import * as m0031 from "./migrations/0031_grab_intent.js";
import * as m0032 from "./migrations/0032_migration_plan_hash.js";
import * as m0033 from "./migrations/0033_policy_scope_uniqueness.js";
import * as m0034 from "./migrations/0034_grab_dispatch_states.js";
import * as m0035 from "./migrations/0035_monitor_generation.js";
import * as m0036 from "./migrations/0036_reservation_device_id.js";
import * as m0037 from "./migrations/0037_monitor_acquisitions.js";
import * as m0038 from "./migrations/0038_backfill_generation.js";
import * as m0039 from "./migrations/0039_grab_external_job_uniqueness.js";
import * as m0040 from "./migrations/0040_compat_id_sequence.js";
import * as m0041 from "./migrations/0041_grab_representation_slot_id.js";
import * as m0042 from "./migrations/0042_journal_legacy_invalidation.js";
import * as m0043 from "./migrations/0043_secret_rotations.js";
import * as m0044 from "./migrations/0044_unpack_operations.js";
import * as m0045 from "./migrations/0045_workbench_plans.js";
import * as m0046 from "./migrations/0046_recovery_quarantine.js";
import * as m0047 from "./migrations/0047_user_mfa.js";
import * as m0048 from "./migrations/0048_book_format_targets.js";
import * as m0049 from "./migrations/0049_rehunt_schedule.js";
import * as m0050 from "./migrations/0050_import_lists.js";
import * as m0051 from "./migrations/0051_notification_intelligence.js";
import * as m0052 from "./migrations/0052_policy_desired_state.js";
import * as m0053 from "./migrations/0053_workbench_source_content_digest.js";
import * as m0054 from "./migrations/0054_api_token_expiry.js";
import * as m0055 from "./migrations/0055_session_mfa_assurance.js";
import * as m0056 from "./migrations/0056_webauthn_passkeys.js";
import * as m0057 from "./migrations/0057_calendar_feed_token_expiry_repair.js";
import * as m0058 from "./migrations/0058_workbench_target_containment.js";
import * as m0059 from "./migrations/0059_oidc.js";
import * as m0060 from "./migrations/0060_outbox_claimed_at.js";
import * as m0061 from "./migrations/0061_bigint_size_bytes.js";
import * as m0062 from "./migrations/0062_download_client_observations.js";
import * as m0063 from "./migrations/0063_podcast_metadata.js";
import * as m0064 from "./migrations/0064_podcast_feed_auth.js";
import * as m0065 from "./migrations/0065_podcast_extras.js";
import * as m0066 from "./migrations/0066_game_directory_inventory.js";

/**
 * Deterministic in-code migration registry. Order is the lexicographic key order; keys are
 * immutable once released (RELEASE_ENGINEERING: migrations are ordered, reviewable, deterministic).
 */
export const migrations: Record<string, Migration> = {
  "0001_auth_baseline": m0001,
  "0002_identity_domain": m0002,
  "0003_jobs_events": m0003,
  "0004_storage_import": m0004,
  "0005_download_clients": m0005,
  "0006_indexers": m0006,
  "0007_release_policy": m0007,
  "0008_media_domains": m0008,
  "0009_subtitles": m0009,
  "0010_integrations": m0010,
  "0011_migration_center": m0011,
  "0012_hardening": m0012,
  "0013_representations": m0013,
  "0014_grab_representation": m0014,
  "0015_metadata_resilience": m0015,
  "0016_monitorable_sources": m0016,
  "0017_provider_credentials": m0017,
  "0018_comics": m0018,
  "0019_soulseek": m0019,
  "0020_soulseek_transfers": m0020,
  "0021_podcasts": m0021,
  "0022_creator_media": m0022,
  "0023_audiobooks": m0023,
  "0024_policy_layer": m0024,
  "0025_ownership_graph": m0025,
  "0026_resource_governance": m0026,
  "0027_feeds_release_push": m0027,
  "0028_operations": m0028,
  "0029_job_fencing": m0029,
  "0030_journal_atomicity": m0030,
  "0031_grab_intent": m0031,
  "0032_migration_plan_hash": m0032,
  "0033_policy_scope_uniqueness": m0033,
  "0034_grab_dispatch_states": m0034,
  "0035_monitor_generation": m0035,
  "0036_reservation_device_id": m0036,
  "0037_monitor_acquisitions": m0037,
  "0038_backfill_generation": m0038,
  "0039_grab_external_job_uniqueness": m0039,
  "0040_compat_id_sequence": m0040,
  "0041_grab_representation_slot_id": m0041,
  "0042_journal_legacy_invalidation": m0042,
  "0043_secret_rotations": m0043,
  "0044_unpack_operations": m0044,
  "0045_workbench_plans": m0045,
  "0046_recovery_quarantine": m0046,
  "0047_user_mfa": m0047,
  "0048_book_format_targets": m0048,
  "0049_rehunt_schedule": m0049,
  "0050_import_lists": m0050,
  "0051_notification_intelligence": m0051,
  "0052_policy_desired_state": m0052,
  "0053_workbench_source_content_digest": m0053,
  "0054_api_token_expiry": m0054,
  "0055_session_mfa_assurance": m0055,
  "0056_webauthn_passkeys": m0056,
  "0057_calendar_feed_token_expiry_repair": m0057,
  "0058_workbench_target_containment": m0058,
  "0059_oidc": m0059,
  "0060_outbox_claimed_at": m0060,
  "0061_bigint_size_bytes": m0061,
  "0062_download_client_observations": m0062,
  "0063_podcast_metadata": m0063,
  "0064_podcast_feed_auth": m0064,
  "0065_podcast_extras": m0065,
  "0066_game_directory_inventory": m0066,
  "0067_acquisition_delays": m0067,
  "0068_quality_groups": m0068,
  "0069_music_catalog": m0069,
  "0070_acquisition_exclusions": m0070,
  "0071_media_collections": m0071,
  "0072_search_attempt_representation": m0072,
  "0073_media_collection_revision": m0073,
  "0074_subtitle_translation_providers": m0074,
  "0075_integrity_duplicate_plans": m0075,
  "0076_recycle_intents": m0076,
  "0077_file_asset_release_revision": m0077,
  "0078_release_restrictions": m0078,
  "0079_resource_execution_generation": m0079,
  "0080_book_edition_metadata_fields": m0080,
  "0081_audiobook_import_fulfillment": m0081,
  "0082_book_hunt_delay_target": m0082,
  "0083_book_format_quality_profile": m0083,
  "0084_rename_operations": m0084,
  "0085_series_file_assignments": m0085,
  "0086_movie_file_assignments": m0086,
  "0087_music_import_fulfillments": m0087,
  "0088_music_import_execution_claims": m0088,
  "0089_music_file_assignments": m0089,
  "0090_series_search_intents": m0090,
  "0091_music_receipt_chain_indexes": m0091,
  "0092_staged_derivations": m0092,
  "0093_staged_derivation_retirement": m0093,
  "0094_album_first_release_date": m0094,
  "0095_music_representation_ownership": m0095,
  "0096_music_add_requests": m0096,
  "0097_music_rendition_imports": m0097,
  "0098_music_edition_artist_credits": m0098,
  "0099_book_isbn_write_guard": m0099,
  "0100_book_import_fulfillments": m0100,
  "0101_book_series_position_precision": m0101,
  "0102_audio_quality_policy": m0102,
  "0103_audiobook_acquisition_intents": m0103,
  "0104_audiobook_delay_bindings": m0104,
  "0105_comic_reading_list_lifecycle": m0105,
  "0106_audiobook_desired_assignments": m0106,
  "0107_music_rendition_desired_assignments": m0107,
  "0108_decision_snapshot_audit": m0108,
  "0109_attention_explanation": m0109,
  "0110_podcast_retention_rules": m0110,
  "0111_grabs_indexer_window_index": m0111,
  "0112_podcast_enclosure_revisions": m0112,
  "0113_file_quality_overrides": m0113,
  "0114_file_release_group_overrides": m0114,
  "0115_media_relations": m0115,
  "0116_creator_pending_vods": m0116,
  "0117_creator_upgrade_checks": m0117,
  "0118_scene_mappings": m0118,
  "0119_anime_id_mappings": m0119,
  "0120_websub_subscriptions": m0120,
  "0121_media_transcripts": m0121,
  "0122_tdarr_derivations": m0122,
  "0123_file_language_overrides": m0123,
  "0124_periodicals": m0124,
  "0125_media_server_play_states": m0125,
  "0126_file_custom_format_overrides": m0126,
  "0127_adult_domain": m0127,
  "0128_web_push": m0128,
  "0129_integrity_repair_plans": m0129,
  "0130_file_operations_target_path_index": m0130,
  "0131_movie_availability_release_blocklist": m0131,
  "0132_music_representation_release_grants": m0132,
  "0133_audiobook_representation_wishes": m0133,
  "0134_hardening_indexes": m0134,
  "0135_import_execution_leases": m0135,
  "0136_media_analysis_failures": m0136,
  "0137_lowercase_sort_titles": m0137,
  "0138_download_adoption_batches": m0138,
  "0139_video_root_overrides": m0139,
  "0140_series_slot_monitor_intents": m0140,
  "0141_series_slot_season_monitor_intents": m0141,
  "0142_series_native_monitor_revisions": m0142,
  "0143_torrent_retirements": m0143,
  "0144_integrity_repair_receipts": m0144,
  "0145_integrity_duplicate_assessments": m0145,
  "0146_integrity_music_repairs": m0146,
  "0147_integrity_audiobook_repairs": m0147,
  "0148_library_foreign_key_indexes": m0148,
  "0149_household_requests": m0149,
  "0150_list_source_run_limit": m0150,
  "0151_household_request_guards": m0151,
  "0152_decision_snapshot_recent_index": m0152,
  "0153_video_upgrade_history": m0153,
  "0154_video_upgrade_protection": m0154,
  "0155_api_token_usage_ip": m0155,
  "0156_comic_issue_file_facts": m0156,
  "0157_browser_mutation_receipts": m0157,
  "0158_settings_change_log": m0158,
  "0159_config_drafts": m0159,
  "0160_indexer_domains": m0160,
  "0161_delay_profile_scope": m0161,
  "0170_storage_capacity_samples": m0170,
  "0171_download_client_account_expiry": m0171,
  "0172_secret_set_events": m0172,
  "0185_observed_job_queue_tracker": m0185,
  "0190_series_trial_follow": m0190,
  "0195_user_preferences": m0195,
  "0200_quality_relaxations": m0200,
  "0201_new_item_rules": m0201,
  "0205_game_dump_verification": m0205,
  "0210_notification_target_pause": m0210,
  "0215_download_client_path_checks": m0215,
  "0216_release_blocklist_expiry": m0216,
  "0217_release_action_history": m0217,
  "0235_connection_health_samples": m0235,
  "0236_notification_watched_series_only": m0236,
  "0240_indexer_reenable_at": m0240,
  "0241_notification_message_format": m0241,
  "0245_book_author_pseudonyms": m0245,
  "0260_download_client_throughput_samples": m0260,
  "0265_transcode_observations": m0265,
  "0275_workbench_ignored_folders": m0275,
  "0280_list_removal_behavior": m0280,
  "0281_acquisition_delay_hold_end": m0281,
  "0285_notification_title_mutes": m0285,
  "0286_permission_requests": m0286,
  "0290_held_grabs": m0290,
  "0291_music_list_indexes": m0291,
  "0292_audit_lookup_indexes": m0292,
  "0293_podcast_listened_retention": m0293,
  "0294_arr_history_imports": m0294,
  "0295_trakt_watched": m0295,
  "0296_migration_conflict_reviews": m0296,
  "0297_sweep_lookup_indexes": m0297,
  "0298_periodical_archives": m0298,
  "0299_periodical_retention_archive_policy": m0299,
  "0300_download_native_category_evidence": m0300,
  "0301_download_client_storage_evidence": m0301,
  "0302_video_upgrade_budget_reservations": m0302,
  "0303_series_episode_orders": m0303,
  "0304_book_edition_bibliography": m0304,
  "0305_video_file_release_claims": m0305,
  "0306_grab_episode_order_revision": m0306,
  "0307_movie_diary_imports": m0307,
  "0308_reader_item_bindings": m0308,
  "0309_music_play_count_bindings": m0309,
  "0310_music_play_count_observations": m0310,
  "0311_music_managed_playlists": m0311,
  "0312_comic_issue_creator_observations": m0312,
  "0313_domain_profile_startpoints": m0313,
  "0314_observe_action_intents": m0314,
  "0315_trakt_watchlist": m0315,
  "0316_telegram_download_actions": m0316,
  "0317_media_server_collections": m0317,
  "0318_identity_conflict_lookup": m0318,
  "0319_observe_authority_default": m0319,
  "0320_domain_import_completions": m0320,
  "0321_sonarr_report_holds": m0321,
  "0322_delay_bypass_highest_quality": m0322,
  "0323_music_artist_follows": m0323,
  "0324_music_edition_media_formats": m0324,
  "0325_comic_reading_list_volume": m0325,
  "0326_source_links": m0326,
  "0327_source_item_states": m0327,
  "0328_subtitle_profile_assignments": m0328,
  "0329_course_progress": m0329,
  "0330_bigint_progress_and_derivation_sizes": m0330,
  "0331_retention_lookup_indexes": m0331,
  "0335_music_album_acquisitions": m0335,
  "0340_subtitle_search_state": m0340,
  "0345_activity_attention_dismissals": m0345,
  "0350_source_link_decisions": m0350,
};

class StaticMigrationProvider implements MigrationProvider {
  async getMigrations(): Promise<Record<string, Migration>> {
    return migrations;
  }
}

// Kysely orders the ledger by ISO timestamp, then by migration name. A backwards
// clock correction during setup can otherwise make a valid backup fail its next
// migration check. Clamp only the new record, under the migrator's own lock.
// The strict order and missing-migration checks on existing history stay intact.
const monotonicLedger: KyselyPlugin = {
  transformQuery({ node }) {
    if (node.kind !== "InsertQueryNode" || node.into?.table.identifier.name !== "kysely_migration")
      return node;
    const index = node.columns?.findIndex((column) => column.column.name === "timestamp") ?? -1;
    const rows = node.values && ValuesNode.is(node.values) ? node.values.values : [];
    const row = rows[0];
    if (index < 0 || rows.length !== 1 || row?.kind !== "PrimitiveValueListNode")
      throw new Error("Unexpected migration ledger insert");
    const stamp = row.values[index];
    if (typeof stamp !== "string") throw new Error("Missing migration timestamp");
    const values = row.values.map((value, i) =>
      i === index
        ? sql`coalesce((select max("timestamp") from kysely_migration where "timestamp" > ${stamp}), ${stamp})`.toOperationNode()
        : ValueNode.create(value)
    );
    return { ...node, values: ValuesNode.create([ValueListNode.create(values)]) };
  },
  async transformResult({ result }) {
    return result;
  },
};

export async function migrateToLatest(db: Db): Promise<void> {
  const migrator = new Migrator({
    db: db.withPlugin(monotonicLedger),
    provider: new StaticMigrationProvider(),
  });
  const { error, results } = await migrator.migrateToLatest();
  if (error) {
    const failed = results?.find((r) => r.status === "Error");
    throw new Error(
      `Migration failed${failed ? ` at ${failed.migrationName}` : ""}: ${String(error)}`,
      { cause: error }
    );
  }
}

// re-exported so consumers (tests, tooling) can run partial migration sets
export { Migrator } from "kysely/migration";
export type { Migration, MigrationProvider } from "kysely/migration";
