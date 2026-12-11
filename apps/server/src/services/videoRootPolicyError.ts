import { AppError, ErrorCode } from "@mediarr/contracts";

/** Authored root-policy refusal, distinct from arbitrary provider or filesystem diagnostics. */
export class VideoRootPolicyRefusal extends AppError {
  constructor(readonly rootPolicyReasonCode: string) {
    super(ErrorCode.CONFLICT, rootPolicyReasonCode, 409);
    this.name = "VideoRootPolicyRefusal";
  }
}
