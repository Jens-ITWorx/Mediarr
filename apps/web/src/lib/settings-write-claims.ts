/** QueryClient lifetime, unresolved booleans only. Read-cache purge cannot permit a duplicate issued write. */
export interface SettingsWriteClaim { readonly actor: string; readonly family: string; readonly ticket: symbol; readonly pending: boolean; readonly uncertain: boolean }
export class SettingsWriteClaims {
  private entries: readonly SettingsWriteClaim[] = [];
  private listeners = new Set<() => void>();
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  snapshot = () => this.entries;
  private publish(entries: readonly SettingsWriteClaim[]) { this.entries = entries; this.listeners.forEach(listener => listener()); }
  claim(actor: string, family: string): symbol | null {
    if (this.entries.some(entry => entry.actor === actor && entry.family === family)) return null;
    const ticket = Symbol(); this.publish([...this.entries, { actor, family, ticket, pending: true, uncertain: false }]); return ticket;
  }
  settle(ticket: symbol, known: boolean) {
    const current = this.entries.find(entry => entry.ticket === ticket); if (!current) return;
    this.publish(known ? this.entries.filter(entry => entry.ticket !== ticket) : this.entries.map(entry => entry.ticket === ticket ? { ...entry, pending: false, uncertain: true } : entry));
  }
}
const clients = new WeakMap<object, SettingsWriteClaims>();
export function settingsWriteClaims(client: object) { let claims = clients.get(client); if (!claims) { claims = new SettingsWriteClaims(); clients.set(client, claims); } return claims; }
