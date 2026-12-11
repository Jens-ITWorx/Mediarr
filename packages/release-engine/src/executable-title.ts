/**
 * A release whose title ends in an executable or shortcut extension ("Show.S06E07.1080p-GRP.scr")
 * is a known malware lure: no media domain Mediarr acquires is ever delivered as one. The import
 * payload guard denies these files too; rejecting the title spares the grab, the download and seeding.
 * ".com" and ".app" are left out because they also end site names in otherwise ordinary titles.
 */
const EXECUTABLE_TITLE_EXT = new Set([
  "exe", "scr", "pif", "bat", "cmd", "ps1", "psm1", "vbs", "vbe", "js", "jse", "wsf", "wsh", "hta",
  "msi", "msp", "cpl", "jar", "apk", "dmg", "deb", "rpm", "sh", "bash", "zsh", "run", "bin", "elf",
  "so", "dll", "sys", "drv", "lnk", "url", "desktop", "webloc", "inetloc",
]);

/** The executable extension a release title ends in, or null. */
export function executableTitleExtension(title: string): string | null {
  const match = /\.([a-z0-9]{1,8})\s*$/i.exec(title);
  const extension = match?.[1]?.toLowerCase();
  return extension && EXECUTABLE_TITLE_EXT.has(extension) ? extension : null;
}
