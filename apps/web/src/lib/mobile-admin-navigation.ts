import type { NavGroup } from "../AppShell.js";
export const MOBILE_ADMIN_PATHS = ["/release-lab", "/policy", "/shadow", "/migration"] as const;
export const isMobileAdminPath = (path: string) => MOBILE_ADMIN_PATHS.some(target => path === target || path.startsWith(`${target}/`));
/** One responsive tree; desktop and all original access metadata remain unchanged. */
export function mobileAdminNavigation(groups: NavGroup[], phone: boolean): NavGroup[] {
  if (!phone || !groups.some(group => group.id === "Configuration")) return groups;
  const original = groups.flatMap(group => group.items), tools = MOBILE_ADMIN_PATHS.flatMap(path => {
    const item = original.find(item => item.to === path);
    return item ? [item] : path === "/release-lab" ? [{ to: path, key: "releaseLabPage.releaseLab" as const }] : [];
  });
  return groups.map(group => ({ ...group, items: [...group.items.filter(item => !isMobileAdminPath(item.to)), ...(group.id === "Configuration" ? tools : [])] }));
}
export const mobileAdminReachable = (path: string, phone: boolean, open: boolean) => !phone || !isMobileAdminPath(path) || open;
