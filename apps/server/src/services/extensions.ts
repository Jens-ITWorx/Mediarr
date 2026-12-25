import type { DownloadClientAdapter } from "@mediarr/download-clients";
import {
  EXTENSION_API_VERSION,
  type ConfigSchema,
  type ExtensionKind,
  type ExtensionManifest,
  type ExtensionPermission,
  type ExtensionRegistry,
} from "@mediarr/extensions";
import type { ProviderDescriptor } from "@mediarr/metadata";

const noExtensionConfig: ConfigSchema = {
  type: "object",
  additionalProperties: false,
  properties: {},
};

function manifest(input: {
  id: string;
  displayName: string;
  kinds: readonly ExtensionKind[];
  capabilities: readonly string[];
  permissions?: readonly ExtensionPermission[];
  secretKeys?: readonly string[];
  homepage?: string;
}): ExtensionManifest {
  return {
    id: input.id,
    displayName: input.displayName,
    version: "0.1.0",
    apiVersion: EXTENSION_API_VERSION,
    kinds: input.kinds,
    capabilities: input.capabilities,
    configSchema: noExtensionConfig,
    permissions: input.permissions ?? [],
    ...(input.secretKeys?.length ? { secretKeys: input.secretKeys } : {}),
    ...(input.homepage ? { homepage: input.homepage } : {}),
  };
}

function capabilityName(value: string): string {
  return value
    .replace(/^supports/, "")
    .replace(/^reports/, "reports-")
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase();
}

function mustRegister(registry: ExtensionRegistry, descriptor: ExtensionManifest): void {
  const result = registry.register({ manifest: descriptor });
  if (!result.ok) {
    throw new Error(`invalid built-in extension ${descriptor.id}: ${result.errors.join("; ")}`);
  }
}

export function registerDownloadExtension(
  registry: ExtensionRegistry,
  adapter: DownloadClientAdapter
): void {
  const capabilities = [
    `protocol-${adapter.capabilities.protocol}`,
    ...Object.entries(adapter.capabilities)
      .filter(([key, enabled]) => key !== "protocol" && enabled === true)
      .map(([key]) => capabilityName(key)),
  ];
  mustRegister(
    registry,
    manifest({
      id: `mediarr.download.${adapter.kind}`,
      displayName: `${adapter.kind} download executor`,
      kinds: ["download-executor"],
      capabilities,
      permissions:
        adapter.kind === "blackhole"
          ? ["filesystem-read", "filesystem-write"]
          : adapter.kind === "realdebrid"
            ? ["network", "secrets", "filesystem-write"]
            : adapter.kind === "getcomics"
              ? ["network", "filesystem-write"]
            : ["network", "secrets"],
    })
  );
}

export function registerMetadataExtension(
  registry: ExtensionRegistry,
  descriptor: ProviderDescriptor
): void {
  mustRegister(
    registry,
    manifest({
      id: `mediarr.metadata.${descriptor.key}`,
      displayName: descriptor.displayName,
      kinds: ["metadata-provider"],
      capabilities: descriptor.domains.map((domain) => `domain-${domain}`),
      permissions: descriptor.credentialKeys.length > 0 ? ["network", "secrets"] : ["network"],
      secretKeys: descriptor.credentialKeys,
      homepage: descriptor.homepage,
    })
  );
}

/** Runtime catalog of reviewed, statically linked extension seams. */
export function registerCoreExtensionCatalog(registry: ExtensionRegistry): void {
  const descriptors: ExtensionManifest[] = [
    manifest({
      id: "mediarr.indexers",
      displayName: "Indexer platform",
      kinds: ["indexed-release-source", "indexer-definition-source"],
      capabilities: ["torznab", "newznab", "rss", "declarative-definitions"],
      permissions: ["network", "secrets"],
    }),
    manifest({
      id: "mediarr.soulseek",
      displayName: "Soulseek / slskd",
      kinds: ["peer-search-source", "download-executor"],
      capabilities: ["peer-search", "transfer-progress", "album-completeness"],
      permissions: ["network", "secrets", "filesystem-read"],
    }),
    manifest({
      id: "mediarr.subtitles",
      displayName: "Subtitle provider platform",
      kinds: ["subtitle-provider"],
      capabilities: ["search", "download", "normalization"],
      permissions: ["network", "secrets", "filesystem-read", "filesystem-write"],
    }),
    manifest({
      id: "mediarr.media-servers",
      displayName: "Media server publishers",
      kinds: ["media-server-publisher"],
      capabilities: ["plex", "jellyfin", "emby", "audiobookshelf"],
      permissions: ["network", "secrets"],
    }),
    manifest({
      id: "mediarr.notifications",
      displayName: "Notification delivery platform",
      kinds: ["notification-provider"],
      capabilities: ["webhook", "email", "discord", "telegram"],
      permissions: ["network", "secrets"],
    }),
    manifest({
      id: "mediarr.lists.url",
      displayName: "URL list provider",
      kinds: ["list-provider"],
      capabilities: ["json-list", "http-cache"],
      permissions: ["network"],
    }),
    manifest({
      id: "mediarr.monitoring",
      displayName: "Monitorable source providers",
      kinds: ["monitor-provider", "acquisition-source"],
      capabilities: ["podcast-feed", "creator-feed", "comic-series", "durable-cursor"],
      permissions: ["network"],
    }),
    manifest({
      id: "mediarr.extractor.ytdlp",
      displayName: "yt-dlp extractor",
      kinds: ["extractor-provider"],
      capabilities: ["metadata", "format-selection", "subtitles", "sponsor-block"],
      permissions: ["network", "secrets", "process", "filesystem-read", "filesystem-write"],
    }),
    manifest({
      id: "mediarr.post-processing",
      displayName: "Post-processing pipeline",
      kinds: ["post-processor"],
      capabilities: ["media-truth", "general-unpack", "journaled-import", "publish"],
      permissions: ["process", "filesystem-read", "filesystem-write"],
    }),
  ];
  for (const descriptor of descriptors) mustRegister(registry, descriptor);
}
