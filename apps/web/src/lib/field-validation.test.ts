import { describe, expect, it } from "vitest";
import { hostFieldError, integerFieldError, numberFieldError, pathFieldError, portFieldError, urlFieldError } from "./field-validation.js";

describe("field checks on leaving a field (ST010)", () => {
  it("urls", () => {
    expect(urlFieldError("https://indexer.example/api")).toBeNull();
    expect(urlFieldError("")).toBeNull();
    expect(urlFieldError("", true)).not.toBeNull();
    expect(urlFieldError("indexer.example")).not.toBeNull();
    expect(urlFieldError("ftp://x")).not.toBeNull();
  });
  it("numbers and ports", () => {
    expect(integerFieldError("5", { min: 1 })).toBeNull();
    expect(integerFieldError("0", { min: 1 })).not.toBeNull();
    expect(integerFieldError("1.5")).not.toBeNull();
    expect(integerFieldError("", { required: true })).not.toBeNull();
    expect(numberFieldError("1.5", { min: 0 })).toBeNull();
    expect(numberFieldError("-1", { min: 0 })).not.toBeNull();
    expect(portFieldError("8080")).toBeNull();
    expect(portFieldError("70000")).not.toBeNull();
  });
  it("paths and hosts", () => {
    expect(pathFieldError("/data/x")).toBeNull();
    expect(pathFieldError("D:\\x")).toBeNull();
    expect(pathFieldError("data/x")).not.toBeNull();
    expect(hostFieldError("192.168.1.20")).toBeNull();
    expect(hostFieldError("::1")).toBeNull();
    expect(hostFieldError("qbit.local:8080")).not.toBeNull();
    expect(hostFieldError("http://qbit")).not.toBeNull();
    expect(hostFieldError("qbit/api")).not.toBeNull();
    expect(hostFieldError(" ")).not.toBeNull();
  });
});
