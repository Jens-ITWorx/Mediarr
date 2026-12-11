export interface VideoUpgradeProtectionTable { kind: "movie" | "series"; parent_id: string; protected: number; revision: string; updated_at: string; actor_id: string }
export interface VideoUpgradeProtectionOperationsTable { operation_id: string; actor_id: string; kind: "movie" | "series"; parent_id: string; request_digest: string; receipt: string; completed_at: string }
