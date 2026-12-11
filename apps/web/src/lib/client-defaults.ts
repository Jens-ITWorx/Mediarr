/**
 * ST054: which download client a grab goes to, per protocol, stated as a choice instead of
 * priority numbers. It mirrors the server's ClientRouter exactly: among enabled clients of the
 * protocol, the highest priority wins and a tie goes to the name that sorts first.
 */
export interface RoutableClient {
  id: string;
  name: string;
  enabled: boolean;
  priority: number;
  protocol: string | null;
}

function routeOrder(left: RoutableClient, right: RoutableClient): number {
  return right.priority - left.priority || (left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
}

/** Protocols with at least one enabled client, each with the clients a grab could go to. */
export function clientsByProtocol<T extends RoutableClient>(clients: readonly T[]): { protocol: string; clients: T[]; current: T }[] {
  const groups = new Map<string, T[]>();
  for (const client of clients) {
    if (!client.enabled || !client.protocol) continue;
    groups.set(client.protocol, [...(groups.get(client.protocol) ?? []), client]);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([protocol, members]) => {
      const ordered = [...members].sort(routeOrder);
      return { protocol, clients: ordered, current: ordered[0]! };
    });
}

/**
 * The priority that makes `id` the default for its protocol: one above every other enabled client
 * of that protocol. Null when it already is the default (nothing to change).
 */
export function priorityToBecomeDefault(clients: readonly RoutableClient[], id: string): number | null {
  const target = clients.find((client) => client.id === id);
  if (!target?.enabled || !target.protocol) return null;
  const group = clientsByProtocol(clients).find((entry) => entry.protocol === target.protocol);
  if (!group || group.current.id === id) return null;
  const others = group.clients.filter((client) => client.id !== id).map((client) => client.priority);
  return Math.max(...others) + 1;
}
