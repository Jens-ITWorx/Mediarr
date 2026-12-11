import { describe, expect, it } from "vitest";
import { getDomain } from "./capabilities.js";
import { DomainBehaviorRegistry, UnsupportedDomainBehavior } from "./domain-behavior.js";

describe("domain behavior ownership", () => {
  const registration = () => ({
    declaration: getDomain("book"),
    resourceKinds: ["book-work", "book-edition"],
    sourceKinds: ["book-feed"],
    cursorNamespaces: ["b:"],
    ports: { resolve: () => "resolved" },
  });
  it("dispatches exact immutable registrations and denies missing ports", () => {
    const registry = new DomainBehaviorRegistry<{
      resolve: () => string;
      materialize: () => void;
    }>();
    const original = registration();
    registry.register(original);
    original.resourceKinds.push("movie");
    original.ports.resolve = () => "changed";
    const domain = registry.forResource("book-edition:123");
    expect(registry.requirePort(domain, "resolve")()).toBe("resolved");
    expect(registry.forSource("book-feed")).toBe(domain);
    expect(registry.forCursor("b:123")).toBe(domain);
    expect(registry.forResource("book-edition-extra:123")).toBeUndefined();
    expect(registry.forResource("book-edition:\0")).toBeUndefined();
    expect(registry.forResource("movie:123")).toBeUndefined();
    expect(() => registry.requirePort(domain, "materialize")).toThrow(UnsupportedDomainBehavior);
    expect(() => registry.requirePort(undefined, "resolve")).toThrow(UnsupportedDomainBehavior);
  });
  it.each(["resourceKinds", "sourceKinds", "cursorNamespaces"] as const)(
    "rejects overlapping %s atomically",
    (field) => {
      const registry = new DomainBehaviorRegistry<{ resolve: () => string }>();
      registry.register(registration());
      expect(() =>
        registry.register({
          ...registration(),
          declaration: getDomain("movie"),
          resourceKinds: ["movie"],
          sourceKinds: ["movie-feed"],
          cursorNamespaces: ["m:"],
          [field]: registration()[field],
        })
      ).toThrow(/namespace/);
      expect(registry.get("movie")).toBeUndefined();
      expect(registry.forResource("movie:123")).toBeUndefined();
    }
  );
  it("rejects duplicate domains and malformed/prefix cursor namespaces", () => {
    const registry = new DomainBehaviorRegistry<object>();
    registry.register(registration());
    expect(() => registry.register(registration())).toThrow(/duplicate/);
    expect(() =>
      registry.register({
        declaration: getDomain("movie"),
        cursorNamespaces: ["b:sub:"],
        ports: {},
      })
    ).toThrow(/namespace/);
  });
  it("bounds declaration retention before registering namespaces", () => {
    const registry = new DomainBehaviorRegistry<object>();
    expect(() =>
      registry.register({
        ...registration(),
        declaration: {
          ...getDomain("book"),
          metadataProviders: Array.from({ length: 65 }, () => "provider"),
        },
      })
    ).toThrow(/overbound/);
    expect(registry.forSource("book-feed")).toBeUndefined();
    expect(registry.list()).toHaveLength(0);
  });
  it("rejects foreign registration objects even when their domain key is known", () => {
    const registry = new DomainBehaviorRegistry<{ resolve: () => string }>();
    registry.register(registration());
    expect(() => registry.requirePort(registration(), "resolve")).toThrow(
      UnsupportedDomainBehavior
    );
  });
});
