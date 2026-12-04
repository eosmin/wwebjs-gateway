# ADR 0037: filter the outgoing traffic of the gateway on the server

Status: Accepted (2026-12-04)

## Context

The browser of a session reaches whatever its container can ([ADR 0028](0028-the-container-is-the-boundary-of-the-browser.md)).
The SSRF guard covers the requests the gateway makes for webhooks and media, not those of the browser, and it cannot:
a page that takes over a renderer makes its own. On a cloud server that includes the metadata address, which hands out
credentials, and every private network around the server. Compose cannot filter by destination.

## Decision

- The server filters, with a script of this repository: `deploy/egress-firewall.sh`, and a systemd unit that runs it
  before Docker starts (`deploy/egress-firewall.service`, required by `docker.service`).
- The two networks of `docker-compose.prod.yml` have bridges with fixed names (`gw-edge`, `gw-backend`), so the rules
  name an interface that survives a network created again.
- **Forwarded** from `gw-edge`: metadata and link-local addresses are refused; every other IPv4 range the SSRF guard
  refuses is refused unless `EGRESS_ALLOW` names the target; public addresses pass.
- **To the server itself**, from either bridge: nothing new, with the same exceptions. Replies pass, so the reverse
  proxy reaches the published port.
- The jumps into these rules stay first in their chains: `apply` puts them back there, and `check` compares the
  order of every rule. The script reads the settings file of the server itself, and root runs a copy of it.
- The resolvers of the server are open on port 53, even where the resolver is a metadata address.
- The bridges carry IPv4 only; whatever IPv6 arrives from them is refused.
- `scripts/smoke-egress.sh` sends real packets through the rules inside containers of its own, and CI runs it.
  `tests/ops/egress-firewall.spec.ts` holds the ranges of the script equal to those of the SSRF guard.

## Consequences

- The rules are one more thing to install on a server, and nothing in the stack can tell that they are missing:
  `egress-firewall.sh check` says so, and only on the server.
- A private target of a webhook, a media URL, a proxy or an external database must be named twice: in the allowlist of
  the gateway and in `EGRESS_ALLOW`.
- PostgreSQL and Redis of the stack stay reachable from the gateway container, and so from its browser: the
  traffic between them is not forwarded off their network. Their passwords are in the environment of that
  container.
- A webhook receiver on the same server, reached through the public name of the server, is refused until
  `EGRESS_ALLOW` names that address.
- A host that runs the image without this compose file, or a managed platform, gets none of this.
- The test runs the rules in the network namespace of a container. That Docker on the server sends the traffic of the
  bridges through `DOCKER-USER` and `INPUT` as documented is checked only on the server (plan, step 11.5).

## Alternatives considered

- A container that shares the network namespace of the gateway and installs the rules there: it needs `NET_ADMIN` in
  the stack, ties the start, the restart and the one-off containers of the backup to that container, and leaves the
  boundary inside what Compose can be talked out of.
- A forward proxy as the only way out: the media downloads and webhook deliveries of the gateway never use a proxy
  ([ADR 0027](0027-user-supplied-urls-and-media-before-production.md)), and a browser that is taken over need not
  either.
- The firewall of the provider only: not every provider filters the metadata address or the server itself, and nothing
  of it could be tried here. It remains a good second layer.
