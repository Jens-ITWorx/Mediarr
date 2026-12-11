import type { DomainCapabilities, MediaDomainKey } from "./capabilities.js";
import { listDomains } from "./capabilities.js";

/** Extra domains are statically linked adapters, never arbitrary executable plugins. */
export type DomainRegistrationKey = MediaDomainKey | `extension:${string}`;
export type DomainDeclaration = Omit<DomainCapabilities, "key"> & { key: DomainRegistrationKey };
export interface DomainBehavior<Ports extends object> {
  declaration: DomainDeclaration;
  resourceKinds?: readonly string[];
  sourceKinds?: readonly string[];
  cursorNamespaces?: readonly string[];
  ports: Readonly<Partial<Ports>>;
}

export class UnsupportedDomainBehavior extends Error {
  constructor(
    readonly domain: string,
    readonly port: string
  ) {
    super(`Domain ${domain} does not support ${port}`);
    this.name = "UnsupportedDomainBehavior";
  }
}

/** Dispatch ownership only. A declaration/port never grants permission to perform its effects. */
export class DomainBehaviorRegistry<Ports extends object> {
  readonly #domains = new Map<string, Readonly<DomainBehavior<Ports>>>();
  readonly #resources = new Map<string, string>();
  readonly #sources = new Map<string, string>();
  readonly #cursors = new Map<string, string>();

  register(input: DomainBehavior<Ports>): void {
    const key = input.declaration.key;
    if (
      !/^[a-z][a-z0-9-]{0,63}(?::[a-z][a-z0-9-]{0,63})?$/.test(key) ||
      (key.includes(":") && !key.startsWith("extension:")) ||
      (!key.startsWith("extension:") && !listDomains().some((domain) => domain.key === key)) ||
      this.#domains.has(key) ||
      this.#domains.size >= 128
    )
      throw new Error("Invalid or duplicate domain registration");
    if (
      input.declaration.label.length < 1 ||
      input.declaration.label.length > 256 ||
      input.declaration.defaultIndexerCategory.length > 32 ||
      input.declaration.metadataProviders.length > 64 ||
      input.declaration.metadataProviders.some(
        (provider) => !/^[a-z][a-z0-9.-]{0,127}$/.test(provider)
      )
    )
      throw new Error("Invalid or overbound domain declaration");
    const groups = [
      [input.resourceKinds ?? [], this.#resources, false],
      [input.sourceKinds ?? [], this.#sources, false],
      [input.cursorNamespaces ?? [], this.#cursors, true],
    ] as const;
    // Validate the complete registration before mutating any index.
    for (const [names, index, cursor] of groups) {
      if (names.length > 64 || new Set(names).size !== names.length)
        throw new Error("Duplicate or overbound domain namespaces");
      for (const name of names) {
        if (
          !(cursor ? /^[a-z][a-z0-9-]{0,63}:$/ : /^[a-z][a-z0-9-]{0,63}$/).test(name) ||
          index.has(name)
        )
          throw new Error("Invalid or ambiguous domain namespace");
      }
    }
    const registration = Object.freeze({
      declaration: Object.freeze({
        ...input.declaration,
        metadataProviders: Object.freeze([...input.declaration.metadataProviders]),
      }),
      resourceKinds: Object.freeze([...(input.resourceKinds ?? [])]),
      sourceKinds: Object.freeze([...(input.sourceKinds ?? [])]),
      cursorNamespaces: Object.freeze([...(input.cursorNamespaces ?? [])]),
      ports: Object.freeze({ ...input.ports }),
    });
    this.#domains.set(key, registration);
    for (const [names, index] of groups) for (const name of names) index.set(name, key);
  }

  get(key: string): Readonly<DomainBehavior<Ports>> | undefined {
    return this.#domains.get(key);
  }
  list(): readonly Readonly<DomainBehavior<Ports>>[] {
    return [...this.#domains.values()];
  }
  forResource(resourceRef: string): Readonly<DomainBehavior<Ports>> | undefined {
    const separator = resourceRef.indexOf(":");
    if (
      separator < 1 ||
      separator === resourceRef.length - 1 ||
      resourceRef.length > 8192 ||
      /[\u0000-\u001f\u007f]/.test(resourceRef)
    )
      return undefined;
    const key = this.#resources.get(resourceRef.slice(0, separator));
    return key ? this.#domains.get(key) : undefined;
  }
  forSource(kind: string): Readonly<DomainBehavior<Ports>> | undefined {
    const key = this.#sources.get(kind);
    return key ? this.#domains.get(key) : undefined;
  }
  forCursor(cursor: string): Readonly<DomainBehavior<Ports>> | undefined {
    const separator = cursor.indexOf(":");
    const key = this.#cursors.get(cursor.slice(0, separator + 1));
    return key ? this.#domains.get(key) : undefined;
  }
  requirePort<K extends keyof Ports>(
    registration: Readonly<DomainBehavior<Ports>> | undefined,
    port: K
  ): NonNullable<Ports[K]> {
    if (
      !registration ||
      this.#domains.get(registration.declaration.key) !== registration ||
      registration.ports[port] === undefined ||
      registration.ports[port] === null
    )
      throw new UnsupportedDomainBehavior(registration?.declaration.key ?? "unknown", String(port));
    return registration.ports[port] as NonNullable<Ports[K]>;
  }
}
