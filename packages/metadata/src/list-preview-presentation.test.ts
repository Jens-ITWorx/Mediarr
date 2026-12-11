import { expect, it } from "vitest";
import type { ListSourcesTable } from "@mediarr/database";
import { AcquisitionBlockMatcher } from "@mediarr/domain";
import { successMessage, type SuccessMessageKey } from "@mediarr/contracts/success-messages";
import { ListPreviewContext, type ListFilters, type ListItemEvaluation } from "./list-preview.js";

const source: ListSourcesTable = { id: "list", name: "Provider $& {apiValue0}", kind: "url", domain: "movie", url: null, settings: "{}", enabled: 1, policy: "{}", created_at: "2026-11-01T00:00:00.000Z", interval_minutes: 60, last_run_at: null, next_run_at: null, last_error: null, health: "healthy", items_last_run: 0, target_root: null, quality_profile_id: null, monitor_mode: "all", filters: "{}", tags: "[]", updated_at: null };
const item = { externalKey: "item", title: "Arrival", year: 2016 };
function check(value: ListItemEvaluation) {
  expect(value.reasonMessage).toBeDefined();
  expect(successMessage(value.reasonMessage!.key as SuccessMessageKey, value.reasonMessage!.params).message).toBe(value.reason);
  if (value.remediation) {
    expect(value.remediationMessage).toBeDefined();
    expect(successMessage(value.remediationMessage!.key as SuccessMessageKey, value.remediationMessage!.params).message).toBe(value.remediation);
  }
}

it("authors branch-specific preview reasons and remedies without changing identity evidence", () => {
  const existing = (monitored: boolean, id = "identity") => ({ identityId: id, resourceRef: `movie:${id}`, normalized: "arrival", year: 2016, monitored });
  const contexts = [
    new ListPreviewContext(source, [], [], []),
    new ListPreviewContext({ ...source, domain: "OpaqueDomain" }, [], [], []),
    new ListPreviewContext(source, [], [], [existing(true)]),
    new ListPreviewContext(source, [], [], [existing(false)]),
    new ListPreviewContext({ ...source, monitor_mode: "none" }, [], [], [existing(false)]),
    new ListPreviewContext(source, [], [], [existing(true), existing(false, "duplicate")]),
    new ListPreviewContext({ ...source, monitor_mode: "future-only" }, [], [], []),
  ];
  const filters: ListFilters[] = [{ minYear: 2020 }, { maxYear: 2010 }, { titleContains: '$& {apiValue0}' }, { excludeTitleContains: "Arrival" }];
  for (const context of contexts) check(context.evaluate([item]).items[0]!);
  for (const filter of filters) check(contexts[0]!.evaluate([item], filter).items[0]!);
  check(contexts[0]!.evaluate([{ externalKey: item.externalKey, title: item.title }], { minYear: 2000 }).items[0]!);
  expect(contexts[0]!.evaluate([item]).readOnly).toBe(true);
  expect(contexts[2]!.evaluate([item]).items[0]!.identityId).toBe("identity");
});

it("keeps opaque exclusion text literal in every scope and leaves input snapshots unchanged", () => {
  const reason = 'My choice $& {apiValue0} "Provider"';
  for (const scopeType of ["global", "domain", "item", "representation"] as const) for (const kind of ["exclusion", "tombstone"] as const) {
    const block = { id: "block", kind, scopeType, domain: "movie", resourceRef: "movie:identity", representationSlot: null, identityId: "identity", title: "Arrival", reason, detail: null, createdAt: "now" };
    const matcher = new AcquisitionBlockMatcher([block]);
    const context = new ListPreviewContext(source, [], [], [{ identityId: "identity", resourceRef: "movie:identity", normalized: "arrival", year: 2016, monitored: true }], matcher);
    const before = JSON.stringify(block);
    const result = context.evaluate([item]).items[0]!;
    expect(result.disposition).toBe("EXCLUDED");
    check(result);
    expect(result.reasonMessage?.params?.["apiValue0"]).toBe(reason);
    expect(result.reasonMessage?.key).toBe(`successMessage.preview.block.${kind}.${scopeType}`);
    expect(JSON.stringify(block)).toBe(before);
  }
  for (const sourceId of [null, "list"]) {
    const result = new ListPreviewContext(source, [{ title: "Arrival", external_key: "item", source_id: sourceId, reason }], [], []).evaluate([item]).items[0]!;
    check(result); expect(result.reason).toContain(reason);
  }
  check(new ListPreviewContext(source, [], [{ title: "Arrival", reason }], []).evaluate([item]).items[0]!);
});
