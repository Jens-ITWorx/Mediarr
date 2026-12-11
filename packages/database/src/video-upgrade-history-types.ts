/** Historical evidence is deliberately independent of prunable events/jobs/current asset rows. */
export interface VideoUpgradeAdmissionsTable {
  grab_id: string;
  record_kind: "admission" | "sequence";
  sequence_value: string | null;
  resource_ref: string;
  correlation_id: string;
  slot_key: string | null;
  captured_at: string;
  witness: string | null;
}
export interface VideoUpgradeHistoryTable {
  id: string;
  grab_id: string;
  plan_id: string;
  target_key: string;
  entry_kind: "plan" | "replacement";
  kind: "movie" | "series";
  parent_id: string;
  item_id: string;
  edition_id: string | null;
  representation_id: string | null;
  slot_key: string;
  prepared_at: string;
  completed_at: string | null;
  commit_sequence: number | null;
  state: "prepared" | "completed";
  verdict: "upgraded" | "replacement_unconfirmed" | "old_retained";
  reason: string;
  private_scope: "adult" | null;
  preimage: string;
  observations: string;
  completion: string | null;
}
