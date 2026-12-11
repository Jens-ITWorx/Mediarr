import { settingsGroupFromHash } from "./settings-navigation.js";
export interface SettingsPanelState { family: string; dirty: boolean; pending: boolean; uncertain: boolean }
export function settingsPanelSnapshot(family: string, state: { dirty?: boolean; pending?: boolean; uncertain?: boolean }): SettingsPanelState {
  return { family, dirty: state.dirty === true, pending: state.pending === true, uncertain: state.uncertain === true };
}
export function updateSettingsPanelState(previous: ReadonlyMap<string, SettingsPanelState>, id: string, value: SettingsPanelState | null): ReadonlyMap<string, SettingsPanelState> {
  const old = previous.get(id);
  if (value === null && (old?.pending || old?.uncertain)) return previous;
  if (value !== null && old && old.family === value.family && old.dirty === value.dirty && old.pending === value.pending && old.uncertain === value.uncertain) return previous;
  if (value === null && !old) return previous;
  const next = new Map(previous);
  if (value === null || !value.dirty && !value.pending && !value.uncertain) next.delete(id); else next.set(id, value);
  return next;
}
export function settingsPanelTransitionBlocked(blocked: boolean, group: string, next: { pathname: string; hash: string }) {
  return blocked && (next.pathname !== "/settings" || settingsGroupFromHash(next.hash) !== group);
}
