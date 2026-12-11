import { describe,expect,it } from "vitest";
import { videoComparisonQuerySchema,videoComparisonReviewSchema } from "./video-comparison.js";
import { postSearchAcquireCandidateBodySchema } from "./requests/jobs.js";
const id="11111111-1111-4111-8111-111111111111",snapshotId="22222222-2222-4222-8222-222222222222",review={snapshotId,configFingerprint:"a".repeat(16),fingerprint:"b".repeat(64)};
describe("video comparison binding contract",()=>{
  it("accepts immutable bounded identifiers without accepting caller-provided media facts",()=>{const query={resourceRef:`movie:${id}`,attemptId:id,snapshotId,configFingerprint:review.configFingerprint};expect(videoComparisonQuerySchema.safeParse(query).success).toBe(true);expect(videoComparisonQuerySchema.safeParse({...query,currentScore:0}).success).toBe(false);});
  it("does not mistake a malformed target/scope suffix for a selected Movie",()=>{expect(videoComparisonQuerySchema.safeParse({resourceRef:`movie:${id}:1`,attemptId:id,snapshotId,configFingerprint:review.configFingerprint}).success).toBe(false);});
  it("review requires full opaque fingerprint and preserved snapshot/config identity",()=>{expect(videoComparisonReviewSchema.parse(review)).toEqual(review);expect(videoComparisonReviewSchema.safeParse({...review,fingerprint:null}).success).toBe(false);});
  it("legacy acquisition remains compatible; reviewed lane is video-only and cannot add arbitrary facts",()=>{const body={resourceRef:`movie:${id}`,groupKey:"group",attemptId:id};expect(postSearchAcquireCandidateBodySchema.safeParse(body).success).toBe(true);expect(postSearchAcquireCandidateBodySchema.safeParse({...body,videoComparisonReview:review}).success).toBe(true);expect(postSearchAcquireCandidateBodySchema.safeParse({...body,resourceRef:`audiobook-edition:${id}`,videoComparisonReview:review}).success).toBe(false);});
});
