# Hosting Agora AI Sandboxes on Hetzner

> **Status of this document (2026-12-09).** It was written in October with the hardening work it
> describes. That work was moved onto the current main branch in December, and two rows of the
> table in section 2 do not match the code yet:
>
> - **Validating Docker proxy.** The runner's Docker proxy is now `src/docker-proxy-main.ts`
>   (`src/runtime/docker-proxy.ts`), the `socket-proxy` service of `docker-compose.prod.yml`, built
>   from the same image as the backend. It reads the body of every container create as well as the
>   path, and shares an internal network (`runner-docker`) with the runner only. **boxd still uses the
>   path-matching `wollomatic/socket-proxy` (`box-socket-proxy`)**: a box needs a home volume,
>   its own network and the init capabilities `KILL`, `SETGID`, `SETPCAP`, `SETUID` (`INIT_CAPS`, `src/boxes/boxd/spec.ts`), a mount, `RestartPolicy`, a 10m x 3 log and a user other than 65532, which
>   the runner's policy refuses by design. A body policy for boxes is open work. Until then a
>   compromised boxd can still ask Docker for a privileged container; `test/unit/docker-socket-holders.unit.test.ts`
>   names `box-socket-proxy` as the one allowed exception, so no other service can take the socket
>   without that test failing.
> - **Reverse proxy caps.** nginx refuses a request body over `2m` on every route except four that
>   stream straight to the API: `/files/upload`, an agent host's images, a browser preview's result
>   (no cap there: the admin's upload setting is the only size limit, `src/routes/files.ts`, #157)
>   and voice transcription (`26m`). The `105m` limit and Caddy's `105MB` are **not** in the tree.
> - **Before a bot on a public server gets `runtime_exec`:** apply the firewall rules of section 3
>   before the server goes online.
> - **Network name.** The sandbox network is `<instance>_sandbox`, `agora_sandbox` for the default
>   install.

This runbook maps Hetzner's General Terms and Conditions (GTC) and System Policies to Agora's sandbox containment controls and gives the host/cloud firewall rules required before enabling untrusted agent code execution on a Hetzner Cloud VPS or Dedicated Server.

## 1. Hetzner Policy Requirements & Liability

Under Hetzner's GTC and System Policies:

1. **Strict liability:** The account holder is solely responsible for all traffic, scans, and workloads originating from the server's IPs—including autonomous or prompt-injected AI agents.
2. **Zero tolerance for network abuse:** Outbound port scanning, netscans (including sweeps of RFC 1918 `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16` or RFC 6598 `100.64.0.0/10` addresses), brute-forcing, DDoS, and unsolicited SMTP/spam can trigger an immediate automated IP lock or account suspension without prior warning.
3. **No cryptocurrency mining/farming:** Strictly prohibited across all Hetzner products.
4. **Host compromise:** A sandbox escape that compromises the host or neighboring workloads violates system integrity and resource policies.

## 2. Agora's Defense-in-Depth Controls

| Layer | Control in Repo | Protects Against |
|---|---|---|
| Kernel isolation | `runsc` (gVisor) enforced by `SandboxDocker.preflight` (`src/runtime/docker.ts`) and the `socket-proxy` service (`src/runtime/docker-proxy.ts`) | Kernel container escapes |
| Validating Docker proxy (runner) | The `socket-proxy` service of `docker-compose.prod.yml` runs `src/docker-proxy-main.ts`: it inspects `POST /containers/create` (`runsc`, `ReadonlyRootfs: true`, `CapDrop: ['ALL']`, `User: 65532:65532`, no mounts/host namespaces, bounded CPU/RAM/PIDs) and passes only this install's `<instance>-run-<ulid>` names | Runner-to-host root escalation. Not covering boxd: `box-socket-proxy` still filters paths only |
| Internal sandbox network | `agora_sandbox` (`internal: true` in `docker-compose.prod.yml`); no default route and no DNS resolver | Direct outbound netscans, DNS tunneling, internet/RFC 1918 egress from sandboxes |
| Deno + `agora:std` | `--deny-import`, `--cached-only`, `--allow-net=cap-gateway:8080`; `sandbox/entry.ts` scrubs `AGORA_RUN_TOKEN`/`AGORA_CAP_URL`; `sandbox/std.ts` pins `nativeFetch` | Accidental host/network calls, token theft |
| `cap-gateway` + SSRF guard | Run token IP binding (`bound_ip`), live `runtime_access` & `bot_channel_access` + `UploadFiles` re-checks, `consumeOrTrip` on `/v1/files`, `src/lib/url-guard.ts` blocking RFC 1918/6598/NAT64/link-local | SSRF to Hetzner/cloud metadata or internal nets, unmetered OOM loops, stale-permission abuse |
| Reverse proxy caps | `agora-ui/nginx.conf` (`2m` default, `105m` unbuffered `/files/upload`) + `Caddyfile` (`105MB` max `request_body`) | Unauthenticated disk-fill DoS |
| Hosted worktree containment | `agora-host` blocks `.git`/`git~N` writes, disables `core.fsmonitor`/`core.hooksPath`, validates `--absolute-git-dir`, blocks `git diff --output`/`--no-index` and `%VAR%`, and isolates per-run `TMP` | Host RCE from hosted CLI agents |

## 3. Required Hetzner Cloud Firewall & Host Egress Rules

Because `cap-gateway` and `api` sit on the outbound `default` Docker network (for external AI provider API calls), enforce egress filtering on the Hetzner host and Cloud Firewall so no bug or misconfigured provider `baseUrl` can probe private/non-routable space or send spam:

### A. Hetzner Cloud Firewall (Outbound Rules)

Apply an outbound firewall policy in the Hetzner Cloud Console (or `hcloud firewall`):

- **Allow** TCP `443` (HTTPS) to `0.0.0.0/0` and `::/0` (AI providers, package/terms fetches, ACME).
- **Allow** TCP/UDP `53` (DNS) and UDP `123` (NTP) to your configured resolvers/NTP servers.
- **Allow** TCP `80` only if needed for ACME HTTP-01 (`Caddyfile`); otherwise drop.
- **Drop/Omit** all other outbound ports (explicitly blocking TCP `25`, `465`, `587` SMTP and mining/P2P ports).

### B. Linux Host `iptables` (`DOCKER-USER` Chain) — Block Private/Non-Routable Egress

Hetzner's abuse monitors flag containers sweeping RFC 1918 or RFC 6598 (`100.64.0.0/10`). Add these rules to `/etc/iptables/rules.v4` (or a systemd unit before Docker starts):

```bash
# Block containers from probing Hetzner internal, RFC 1918, CGNAT, or link-local ranges externally
iptables -I DOCKER-USER -o eth0 -d 10.0.0.0/8 -j DROP
iptables -I DOCKER-USER -o eth0 -d 172.16.0.0/12 -j DROP
iptables -I DOCKER-USER -o eth0 -d 192.168.0.0/16 -j DROP
iptables -I DOCKER-USER -o eth0 -d 100.64.0.0/10 -j DROP
iptables -I DOCKER-USER -o eth0 -d 169.254.0.0/16 -j DROP
iptables -I DOCKER-USER -o eth0 -p tcp -m multiport --dports 25,465,587 -j DROP
```

*(Replace `eth0` with your Hetzner host's public interface name, e.g. `enp1s0`.)*

## 4. Production Host Verification Checklist

Run on the Hetzner server before enabling `runtime_access` for bots:

```bash
# 1. Confirm gVisor (runsc) is registered with Docker
docker info --format '{{json .Runtimes}}' | grep -q runsc && echo "runsc OK"

# 2. Confirm Agora's validating socket-proxy refuses runc/privileged containers
docker compose -f docker-compose.prod.yml exec runner node -e '
  fetch("http://socket-proxy:2375/containers/create?name=agora-run-01arz3ndektsv4rrffq69g5fav", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ Image: "agora/sandbox-deno:local", User: "0:0", HostConfig: { Privileged: true } })
  }).then(r => console.log("proxy_status:", r.status));
'
# Expected: proxy_status: 403 (the body is refused, not only the path)

# 3. Run the gVisor negative isolation suite on a dedicated test engine
scripts/test-sandbox-gvisor.sh test/sandbox/negative.sandbox.test.ts
```
