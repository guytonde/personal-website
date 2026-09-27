/**
 * Homelab configuration.
 *
 * Links to internal services and how the dashboard labels things. Edit here;
 * nothing in the dashboard component knows about your specific setup.
 *
 * These URLs are rendered only inside the authenticated `/hub` area. They are
 * still worth treating as mildly sensitive: a list of internal hostnames is a
 * map of your network, which is why the page carries `noindex` and
 * `no-store`, and why `/hub` is gated at the edge before any bytes are served.
 */

export interface InternalService {
  readonly name: string;
  /** LAN URL, a Cloudflare Tunnel hostname, or a Tailscale name. */
  readonly href: string;
  readonly description?: string;
  /** Grouping label in the links list. */
  readonly group?: string;
}

export const homelab = {
  /** Shown at the top of the dashboard. */
  title: 'Homelab',
  subtitle:
    'Fed by an agent that only makes outbound connections. No ports are forwarded, and ' +
    'Cloudflare has no route into this network.',

  /**
   * Links to things running at home.
   *
   * Reachable only from inside the network (or over your VPN / Tailnet /
   * Cloudflare Tunnel). They are links, not proxies — this site does not and
   * cannot reach them.
   */
  links: [
    { name: 'Proxmox', href: 'https://proxmox.lan:8006', group: 'Infrastructure', description: 'Hypervisor' },
    { name: 'TrueNAS', href: 'https://nas.lan', group: 'Infrastructure', description: 'Storage' },
    { name: 'OPNsense', href: 'https://router.lan', group: 'Network', description: 'Router and firewall' },
    { name: 'AdGuard Home', href: 'https://dns.lan', group: 'Network', description: 'DNS filtering' },
    { name: 'Grafana', href: 'https://grafana.lan', group: 'Observability', description: 'Dashboards' },
    { name: 'Prometheus', href: 'https://prom.lan:9090', group: 'Observability', description: 'Metrics' },
    { name: 'Loki', href: 'https://loki.lan:3100', group: 'Observability', description: 'Logs' },
    { name: 'Jellyfin', href: 'https://media.lan', group: 'Services', description: 'Media' },
  ] satisfies readonly InternalService[],

  /**
   * Thresholds for the warning and critical colours on usage meters.
   * Percentages of capacity.
   */
  thresholds: {
    warn: 75,
    critical: 90,
  },

  /**
   * How long before an agent's data is shown as stale.
   * Must be at least twice the agent's reporting interval, or a single dropped
   * report makes a healthy host look dead.
   */
  stalenessSeconds: 90,
} as const;

export const linkGroups = (): Array<{ group: string; items: readonly InternalService[] }> => {
  const groups = new Map<string, InternalService[]>();
  for (const link of homelab.links) {
    const key = link.group ?? 'Other';
    const existing = groups.get(key);
    if (existing) existing.push(link);
    else groups.set(key, [link]);
  }
  return [...groups.entries()].map(([group, items]) => ({ group, items }));
};
