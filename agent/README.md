# Homelab agent

A single Node script with zero npm dependencies. It runs inside your network and pushes signed
metric snapshots out to the site.

## The point

**It only makes outbound connections.** No listening socket, no forwarded port, no firewall
rule. Nothing on the internet can reach the machine because of this agent — there is nothing
for a scanner to find.

The usual homelab-dashboard tutorial ends with "now forward port 3000 to the NAS", and that is
how homelabs end up in Shodan. Inverting the connection direction removes the entire class of
problem rather than defending against it.

Zero dependencies is also deliberate. This process can see your whole LAN; it should not also
be pulling twelve transitive packages on every update.

## Requirements

- Node 20.11 or newer
- Linux, for the `/proc` collectors. It runs elsewhere and reports zeroes for host metrics;
  Docker, filesystem and service checks still work.

## Enrolment

Once, with the enrolment secret you set on the Worker:

```bash
export HUB_ENDPOINT=https://example.com
export AGENT_ENROLLMENT_SECRET=<the secret from `wrangler secret put`>

node agent/agent.mjs enrol
```

This generates an Ed25519 key pair, registers the public half, and writes
`.agent-state.json` with mode `0600`. The private key never leaves the machine.

**Then rotate the enrolment secret.** It is single-purpose — the agent authenticates with its
own key from this point on:

```bash
npx wrangler secret put AGENT_ENROLLMENT_SECRET
```

## Running

```bash
node agent/agent.mjs run
```

Commands:

| Command | Does |
| --- | --- |
| `enrol` | Register this machine (once) |
| `run` | Push a snapshot every `HUB_INTERVAL` seconds |
| `once` | Push exactly one snapshot and exit |
| `info` | Print the agent id and key fingerprint |
| `dump` | Print what *would* be sent, without sending it |

`dump` is worth running before the first `run`. It shows exactly what the dashboard is about to
learn about the machine.

## Configuration

All environment variables. Nothing is read from a config file except the key state.

| Variable | Default | Purpose |
| --- | --- | --- |
| `HUB_ENDPOINT` | `http://127.0.0.1:8788` | Site base URL |
| `HUB_STATE` | `./.agent-state.json` | Key and agent id |
| `HUB_INTERVAL` | `30` | Seconds between snapshots |
| `HUB_LABEL` | hostname | Label in the dashboard |
| `HUB_DOCKER_SOCKET` | `/var/run/docker.sock` | Empty string disables container collection |
| `HUB_MOUNTS` | `/` | Comma-separated filesystems to report |
| `HUB_SERVICES` | — | `name=url,name=url` HTTP health checks |

Keep `HUB_INTERVAL` at or below 45 seconds. The dashboard marks an agent stale after 90, so a
longer interval means a single dropped report makes a healthy host look dead.

## systemd

```ini
# /etc/systemd/system/homelab-agent.service
[Unit]
Description=Homelab metrics agent
After=network-online.target docker.service
Wants=network-online.target

[Service]
Type=simple
User=homelab
Group=docker
WorkingDirectory=/opt/homelab-agent
ExecStart=/usr/bin/node /opt/homelab-agent/agent.mjs run
Restart=always
RestartSec=10

Environment=HUB_ENDPOINT=https://example.com
Environment=HUB_STATE=/var/lib/homelab-agent/state.json
Environment=HUB_INTERVAL=30
Environment=HUB_MOUNTS=/,/mnt/tank
Environment=HUB_SERVICES=grafana=http://grafana.lan/api/health,dns=http://dns.lan

# It reads /proc and one socket and makes outbound HTTPS. Nothing else.
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
RestrictNamespaces=true
LockPersonality=true
MemoryDenyWriteExecute=false
StateDirectory=homelab-agent
ReadWritePaths=/var/lib/homelab-agent

[Install]
WantedBy=multi-user.target
```

```bash
sudo useradd -r -s /usr/sbin/nologin homelab
sudo usermod -aG docker homelab     # only if you want container metrics
sudo systemctl enable --now homelab-agent
journalctl -fu homelab-agent
```

Adding the agent to the `docker` group is equivalent to giving it root on that host. If you are
not comfortable with that, set `HUB_DOCKER_SOCKET=` and lose the container panel.

## Docker

```yaml
services:
  homelab-agent:
    image: node:22-alpine
    restart: unless-stopped
    command: node /app/agent.mjs run
    volumes:
      - ./agent.mjs:/app/agent.mjs:ro
      - agent-state:/var/lib/agent
      - /var/run/docker.sock:/var/run/docker.sock:ro
      - /:/host:ro
    environment:
      HUB_ENDPOINT: https://example.com
      HUB_STATE: /var/lib/agent/state.json
      HUB_MOUNTS: /host
    # /proc metrics need the host's view; without this the container reports
    # its own cgroup limits, which is a different question than you are asking.
    pid: host

volumes:
  agent-state:
```

## What it collects

| Source | Data |
| --- | --- |
| `/proc/stat` | CPU, as a delta between two reads — a single read is an average over the machine's entire uptime |
| `/proc/meminfo` | `MemTotal - MemAvailable`, not `MemFree`, which excludes reclaimable cache and makes every healthy Linux box look full |
| `/proc/loadavg` | 1/5/15-minute averages |
| `/proc/uptime` | Uptime |
| `/sys/class/thermal` | Temperature, if exposed |
| `statfs` | Disk usage, using `bavail` rather than `bfree` so root-reserved blocks are not counted as free |
| Docker socket | Container name, image, state, status |
| HTTP probes | Status and latency for each configured service |

No process list, no environment variables, no file contents, no network flows. If you want
something else, add a collector — but consider that everything here ends up in a Durable Object
and on a dashboard.

## Security notes

**Signing.** Every snapshot carries an Ed25519 signature over a canonical JSON serialisation
(keys sorted recursively). `JSON.stringify` orders by insertion, so the agent and the Worker
would otherwise serialise the same object differently and signatures would fail for no visible
reason. `canonicalJson` in this file must stay byte-identical to the one in
`src/server/routes/hub.ts`.

**Freshness.** The Worker rejects snapshots whose `capturedAt` is more than five minutes from
its own clock. Without that window, a captured snapshot could be replayed forever to make a
dead host look alive — the one lie a monitoring dashboard must never tell.

**The key file.** `.agent-state.json` holds the private key and is written `0600`. Anyone who
reads it can publish metrics as this agent. They cannot read the dashboard, sign in, or reach
anything else — the agent key is write-only in capability terms.

**Failure mode.** If the agent stops, the dashboard greys out the panel and says how long ago
it last reported. It does not keep showing the last numbers as if they were current.
