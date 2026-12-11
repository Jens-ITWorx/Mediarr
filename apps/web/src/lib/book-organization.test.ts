import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BookOrganization } from "../components/BookOrganization.js";
import {
  bookOrganizationAccess,
  createBookOrganizationCommand,
  parseBookOrganizationAcknowledgement,
  parseBookOrganizationCancellationAcknowledgement,
  parseBookOrganizationHistory,
  parseBookOrganizationReview,
  parseBookOrganizationTarget,
} from "./book-organization.js";

const scope = {
  workIdentityId: "31000000-0000-4000-8000-000000000001",
  editionId: "31000000-0000-4000-8000-000000000002",
  fileAssetId: "31000000-0000-4000-8000-000000000003",
  format: "epub" as const,
};
const revision = "a".repeat(64),
  planId = `book-rename-${revision}`,
  jobId = "31000000-0000-4000-8000-000000000004";
const review = {
  ...scope,
  status: "ready",
  expectedRevision: revision,
  canApply: true,
  reason: null,
  sourceRelativePath: "Author/Original.epub",
  targetRelativePath: "Author/Managed.epub",
};
const operation = {
  planId,
  status: "metadata_pending",
  expectedRevision: "b".repeat(64),
  recoveryAllowed: true,
  cancellationAllowed: false,
  job: { id: jobId, status: "failed" },
  sourceRelativePath: review.sourceRelativePath,
  targetRelativePath: review.targetRelativePath,
  reason: null,
};
const history = { ...scope, operations: [operation], truncated: false };
const command = () =>
  createBookOrganizationCommand(
    parseBookOrganizationReview(review, scope)!,
    parseBookOrganizationReview(review, scope)!
  );
const access = () => ({
  workId: scope.workIdentityId,
  editionId: scope.editionId,
  target: scope,
  detailReady: true,
  sessionReady: true,
  session: { user: { id: jobId, role: "admin" } },
  observeReady: true,
  observe: { observe: false },
  detail: {
    work: {
      identityId: scope.workIdentityId,
      title: "Title",
      firstPublishedYear: null,
      seriesName: null,
      seriesPosition: null,
      editions: [
        {
          id: scope.editionId,
          kind: "ebook",
          isbn: null,
          language: "en",
          editionName: null,
          assets: [
            {
              format: "epub",
              partNumber: null,
              file: {
                id: scope.fileAssetId,
                path: "private/Author/Original.epub",
                size_bytes: 100,
              },
            },
          ],
        },
      ],
    },
  },
});

describe("Book organization review contracts", () => {
  it("renders only the qualified per-file entry without dialog, router or query providers", () => {
    const props = {
      workId: scope.workIdentityId,
      editionId: scope.editionId,
      editionLabel: "Edition A",
      asset: {
        format: "epub",
        partNumber: null,
        file: { id: scope.fileAssetId, path: "private/Author/Original.epub" },
      },
      ebook: true,
      detailReady: true,
    };
    const markup = renderToStaticMarkup(createElement(BookOrganization, props));
    expect(markup).toContain('aria-label="Organize Original.epub for Edition A"');
    expect(markup).not.toContain('role="dialog"');
    expect(markup).not.toContain("private/");
    for (const changed of [
      { ...props, ebook: false },
      { ...props, asset: { ...props.asset, partNumber: 1 } },
      { ...props, asset: { ...props.asset, format: "mp3" } },
      { ...props, asset: { ...props.asset, file: { path: props.asset.file.path } } },
    ])
      expect(renderToStaticMarkup(createElement(BookOrganization, changed))).toBe("");
  });
  it("accepts exact scoped relative paths and creates one explicit reviewed command", () => {
    expect(command()).toEqual({ ...scope, kind: "apply", planId, expectedRevision: revision });
  });
  it.each([
    "/outside.epub",
    "C:/outside.epub",
    "Author\\outside.epub",
    "../outside.epub",
    "Author/../outside.epub",
    "Author//file.epub",
  ])("refuses unsafe path %s", (targetRelativePath) => {
    expect(parseBookOrganizationReview({ ...review, targetRelativePath }, scope)).toBeNull();
    expect(
      parseBookOrganizationHistory(
        { ...history, operations: [{ ...operation, targetRelativePath }] },
        scope
      )
    ).toBeNull();
  });
  it("refuses foreign scope, unknown fields, malformed revisions and misleading ready states", () => {
    for (const value of [
      { ...review, fileAssetId: jobId },
      { ...review, targetPath: "/private" },
      { ...review, expectedRevision: "bad" },
      { ...review, status: "unchanged" },
      { ...review, canApply: "true" },
    ])
      expect(parseBookOrganizationReview(value, scope)).toBeNull();
    const valid = parseBookOrganizationReview(review, scope)!;
    expect(createBookOrganizationCommand(valid, { ...valid, canApply: false })).toBeNull();
    expect(
      createBookOrganizationCommand(valid, { ...valid, expectedRevision: "c".repeat(64) })
    ).toBeNull();
  });
  it("requires the same exact retained operation and stopped job for recovery", () => {
    const parsed = parseBookOrganizationHistory(history, scope)!;
    expect(createBookOrganizationCommand(parsed, parsed, planId)).toEqual({
      ...scope,
      kind: "recover",
      planId,
      expectedRevision: operation.expectedRevision,
    });
    for (const jobStatus of ["queued", "running", "paused"])
      expect(
        createBookOrganizationCommand(
          parsed,
          {
            ...parsed,
            operations: [
              { ...parsed.operations[0]!, job: { id: jobId, status: jobStatus as "queued" } },
            ],
          },
          planId
        )
      ).toBeNull();
    expect(
      parseBookOrganizationHistory({ ...history, operations: [operation, operation] }, scope)
    ).toBeNull();
    expect(parseBookOrganizationHistory({ ...history, workIdentityId: jobId }, scope)).toBeNull();
  });
  it("strictly binds acknowledgements to the reviewed action and scope", () => {
    const ack = { accepted: true, ...scope, planId, jobId, status: "queued" };
    expect(parseBookOrganizationAcknowledgement(ack, command()!)).toEqual(ack);
    for (const changed of [
      { ...ack, accepted: false },
      { ...ack, planId: `book-rename-${"c".repeat(64)}` },
      { ...ack, fileAssetId: jobId },
      { ...ack, jobId: "bad" },
      { ...ack, status: "succeeded" },
    ])
      expect(parseBookOrganizationAcknowledgement(changed, command()!)).toBeNull();
  });
  it("requires a current exact single file binding, fresh admin/session and strict Observe false", () => {
    expect(bookOrganizationAccess(access())).toMatchObject({
      inspect: true,
      mutate: true,
      actor: jobId,
    });
    for (const input of [
      { ...access(), detailReady: false },
      { ...access(), sessionReady: false },
      { ...access(), observeReady: false },
      { ...access(), observe: { observe: "false" } },
      { ...access(), session: { user: { id: jobId, role: "user" } } },
    ])
      expect(bookOrganizationAccess(input).mutate).toBe(false);
    const changed = access();
    changed.detail.work.editions[0]!.assets[0]!.file.id = jobId;
    expect(bookOrganizationAccess(changed).inspect).toBe(false);
    const duplicate = access();
    duplicate.detail.work.editions[0]!.assets.push({
      ...duplicate.detail.work.editions[0]!.assets[0]!,
    });
    expect(bookOrganizationAccess(duplicate).inspect).toBe(false);
  });
  it("creates cancellation only from the same explicitly cancellable planned history row", () => {
    const planned = {
      ...history,
      operations: [
        { ...operation, status: "planned", recoveryAllowed: false, cancellationAllowed: true },
      ],
    };
    const parsed = parseBookOrganizationHistory(planned, scope)!;
    expect(createBookOrganizationCommand(parsed, parsed, planId, "cancel")).toEqual({
      ...scope,
      kind: "cancel",
      planId,
      expectedRevision: operation.expectedRevision,
    });
    const unqueued = { ...planned, operations: [{ ...planned.operations[0]!, job: null }] };
    expect(createBookOrganizationCommand(unqueued, unqueued, planId, "cancel")?.kind).toBe(
      "cancel"
    );
    for (const changed of [
      { ...planned, operations: [{ ...planned.operations[0]!, cancellationAllowed: false }] },
      { ...planned, operations: [{ ...planned.operations[0]!, expectedRevision: revision }] },
      {
        ...planned,
        operations: [{ ...planned.operations[0]!, job: { id: jobId, status: "running" } }],
      },
    ])
      expect(createBookOrganizationCommand(parsed, changed, planId, "cancel")).toBeNull();
    expect(
      parseBookOrganizationHistory(
        { ...planned, operations: [{ ...planned.operations[0]!, status: "completed" }] },
        scope
      )
    ).toBeNull();
    const { cancellationAllowed: _omitted, ...missing } = operation;
    expect(parseBookOrganizationHistory({ ...history, operations: [missing] }, scope)).toBeNull();
    expect(createBookOrganizationCommand(parsed, parsed, planId)).toBeNull();
  });
  it("binds the exact cancellation acknowledgement without accepting a queued job acknowledgement", () => {
    const planned = {
      ...history,
      operations: [
        { ...operation, status: "planned", recoveryAllowed: false, cancellationAllowed: true },
      ],
    };
    const selected = createBookOrganizationCommand(planned, planned, planId, "cancel")!;
    const ack = {
      accepted: true,
      ...scope,
      planId,
      expectedRevision: selected.expectedRevision,
      status: "cancelled",
    };
    expect(parseBookOrganizationCancellationAcknowledgement(ack, selected)).toEqual(ack);
    for (const changed of [
      { ...ack, expectedRevision: revision },
      { ...ack, fileAssetId: jobId },
      { ...ack, status: "queued" },
      { ...ack, jobId },
      { ...ack, accepted: false },
    ])
      expect(parseBookOrganizationCancellationAcknowledgement(changed, selected)).toBeNull();
    expect(
      parseBookOrganizationAcknowledgement(
        { accepted: true, ...scope, planId, jobId, status: "queued" },
        selected
      )
    ).toBeNull();
    expect(parseBookOrganizationCancellationAcknowledgement(ack, command()!)).toBeNull();
  });
  it("gates per-file targets on exact UUIDs and supported ebook formats", () => {
    expect(parseBookOrganizationTarget(scope)).toEqual(scope);
    for (const changed of [
      { ...scope, fileAssetId: undefined },
      { ...scope, format: "EPUB" },
      { ...scope, format: "mp3" },
      { ...scope, fileAssetId: "legacy-path" },
      { ...scope, override: true },
    ])
      expect(parseBookOrganizationTarget(changed)).toBeNull();
  });
});
