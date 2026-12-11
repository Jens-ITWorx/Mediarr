import { describe, expect, it } from "vitest";
import { editorModule, editorRetryUrl, failedEditorChunk, nextEditorRetryAttempt } from "./LazyEditorBoundary.js";
const source = { moduleName: "NamingStudio", exportName: "NamingStudio" } as const;
const origin = "https://mediarr.example", chunk = `${origin}/assets/NamingStudio-Abc_123-.js`;
const failure = (url: string) => new TypeError(`Failed to fetch dynamically imported module: ${url}`);
describe("explicit owned editor chunk recovery", () => {
  it("accepts only exact owned same-origin loader failure, strips its own prior retry query", () => {
    expect(failedEditorChunk(failure(chunk), source, origin)).toBe(chunk);
    expect(failedEditorChunk(failure(`${chunk}?mediarr-editor-retry=3`), source, origin)).toBe(chunk);
    expect(editorRetryUrl(chunk, 4)).toBe(`${chunk}?mediarr-editor-retry=4`);
  });
  it("rejects external, credentialed, arbitrary paths, mismatched module, query or nonloader errors", () => {
    for (const url of [chunk.replace(origin, "https://elsewhere.example"), chunk.replace("https://", "https://user:secret@"), chunk.replace("/assets/", "/uploads/"), chunk.replace("NamingStudio-", "OtherModule-"), `${chunk}?arbitrary=1`, `${chunk}#fragment`, `${chunk}?mediarr-editor-retry=0`, `${chunk}?mediarr-editor-retry=9007199254740992`, `${chunk}?mediarr-editor-retry=1&extra=2`]) expect(failedEditorChunk(failure(url), source, origin)).toBeNull();
    expect(failedEditorChunk(new Error("No failure URL"), source, origin)).toBeNull();
    expect(failedEditorChunk(new Error(`Component error ${chunk}`), source, origin)).toBeNull();
  });
  it("allocates fresh explicit retry generations across editor remounts and independently per canonical URL", () => {
    const one = `${origin}/assets/NamingStudio-Counter123.js`, two = `${origin}/assets/NamingStudio-Counter456.js`;
    expect(nextEditorRetryAttempt(one)).toBe(1); // first instance, failed offline retry
    expect(nextEditorRetryAttempt(one)).toBe(2); // newly mounted instance, never reuses failed ?1
    expect(nextEditorRetryAttempt(two)).toBe(1);
    expect(nextEditorRetryAttempt(one)).toBe(3);
  });
  it("requires finite positive safe retry and exact own function export", () => {
    for (const attempt of [0, -1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1]) expect(() => editorRetryUrl(chunk, attempt)).toThrow();
    const NamingStudio = () => null; expect(editorModule({ NamingStudio }, source).default).toBe(NamingStudio);
    for (const module of [null, {}, { default: NamingStudio }, { NamingStudio: "not a component" }, Object.create({ NamingStudio })]) expect(() => editorModule(module, source)).toThrow();
  });
});
