import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { acquisitionFenceReviewed, noteAcquisitionSettled, releaseAcquisitionFence, watchAcquisitionReview } from "./acquisition-fence.js";

const key = ["automatic-acquisition", "movie:fence", "actor", false] as const;

async function settledSearch(qc: QueryClient, mutationKey: readonly unknown[] = key) {
  const mutation = qc.getMutationCache().build(qc, { mutationKey, mutationFn: async () => ({ grabbed: true }) });
  await mutation.execute(undefined);
  return mutation;
}

describe("automatic search repeat fence", () => {
  it("counts only data stored after the search settled", () => {
    expect(acquisitionFenceReviewed(undefined, 5)).toBe(false);
    expect(acquisitionFenceReviewed(10, 10)).toBe(false);
    expect(acquisitionFenceReviewed(10, 11)).toBe(true);
  });

  it("lifts once the title's attempts were fetched after the search settled", async () => {
    const qc = new QueryClient();
    await settledSearch(qc);
    noteAcquisitionSettled(key, 1_000);
    const onRelease = vi.fn();
    const stop = watchAcquisitionReview(qc, "movie:fence", key, onRelease);
    qc.setQueryData(["attempts", "movie:other"], [], { updatedAt: 2_000 });
    qc.setQueryData(["attempts", "movie:fence"], [], { updatedAt: 999 });
    expect(onRelease).not.toHaveBeenCalled();
    expect(qc.getMutationCache().findAll({ mutationKey: key })).toHaveLength(1);
    qc.setQueryData(["decisions", "movie:fence"], [], { updatedAt: 2_000 });
    expect(onRelease).toHaveBeenCalledOnce();
    expect(qc.getMutationCache().findAll({ mutationKey: key })).toHaveLength(0);
    stop();
  });

  it("never drops a search that is still running", async () => {
    const qc = new QueryClient();
    await settledSearch(qc);
    let finish: (() => void) | undefined;
    const running = qc.getMutationCache().build(qc, { mutationKey: key, mutationFn: () => new Promise<void>((resolve) => { finish = resolve; }) });
    const execution = running.execute(undefined);
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    noteAcquisitionSettled(key, 1_000);
    const onRelease = vi.fn();
    const stop = watchAcquisitionReview(qc, "movie:fence", key, onRelease);
    qc.setQueryData(["attempts", "movie:fence"], [], { updatedAt: 2_000 });
    expect(onRelease).not.toHaveBeenCalled();
    finish!();
    await execution;
    expect(releaseAcquisitionFence(qc, key)).toBe(2);
    stop();
  });
});
