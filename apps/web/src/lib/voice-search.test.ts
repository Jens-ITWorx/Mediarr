import { describe, expect, it } from "vitest";
import { speechRecognitionCtor, transcriptOf } from "./voice-search.js";

describe("voice search (MA080)", () => {
  it("finds the standard or prefixed constructor and nothing else", () => {
    class Recognition {}
    expect(speechRecognitionCtor({ SpeechRecognition: Recognition })).toBe(Recognition);
    expect(speechRecognitionCtor({ webkitSpeechRecognition: Recognition })).toBe(Recognition);
    expect(speechRecognitionCtor({})).toBeNull();
    expect(speechRecognitionCtor({ SpeechRecognition: "yes" })).toBeNull();
    expect(speechRecognitionCtor(undefined)).toBeNull();
  });

  it("reads the first transcript, tidied and bounded", () => {
    expect(transcriptOf({ results: [[{ transcript: "  the  lord of the rings. " }]] })).toBe("the lord of the rings");
    expect(transcriptOf({ results: [[{ transcript: "abcdef" }]] }, 3)).toBe("abc");
    expect(transcriptOf({ results: [[{ transcript: "   " }]] })).toBeNull();
    expect(transcriptOf({ results: [] })).toBeNull();
  });
});
