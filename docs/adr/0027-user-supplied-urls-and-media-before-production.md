# ADR 0027: what the security review before production changed for user-supplied URLs and media

Status: Accepted (2026-12-04)

## Context

The review of the parts the webhook review had not read (`cidr.ts`, the download and POST of user-supplied URLs, the
chain of guards) found that pinning the address of a request was not enough, and left two older decisions open: how wide
an entry of the private allowlists may be in production, and whether the media endpoint may show a PDF.

- The agent that Node shares in the process keeps finished sockets and reuses them by host and port, without running the
  `lookup` of the next request: a request could ride on a connection that another check had allowed. With
  `NODE_USE_ENV_PROXY` the same agent sends requests through a proxy, from an address no check saw.
- A Node `BlockList` matches an IPv4 address against any IPv6 rule that spans `::ffff:0:0/96`, so an entry such as
  `::/1` opened every IPv4 address.
- The production guard refused only a `/0`, so two `/1` halves covered everything.

## Decision

- Webhook deliveries and media downloads open a connection of their own (`agent: false`). They do not reuse sockets and
  they do not use the proxy of the environment.
- Address lists keep the two families apart. An IPv4-mapped address is its IPv4 address, and an IPv6 entry names IPv4
  addresses only when it stays inside the mapped block. This holds for `allowedCidrs` of a key too.
- In production an entry of `WEBHOOK_PRIVATE_HOST_ALLOWLIST` or `MEDIA_PRIVATE_HOST_ALLOWLIST` is at least `/8` (IPv4)
  or `/7` (IPv6), the widest private networks of each family.
- More metadata services join the addresses no switch and no allowlist opens: the EKS Pod Identity agent
  (`fd00:ec2::23`), Google Cloud (`fd20:ce::254`), Oracle Cloud (`fd00:c1::a9fe:a9fe`, `192.0.0.192`) and Scaleway
  (`fd00:42::42`). The default block list also gains `100::/64`, `2001:2::/48`, `3fff::/20` and `5f00::/16`.
- An outbound request that ends with neither an answer nor an error, such as an unasked `101 Switching Protocols`,
  fails instead of waiting for ever with a delivery slot or a download turn in hand.
- The media endpoint serves inline only what its first bytes confirm, and a PDF is always a download.

## Consequences

- A host that can only reach the internet through a forward proxy cannot deliver webhooks nor download media by URL.
  Nothing is deployed yet; the hosting step must give the gateway direct egress.
- Each download pays a new TCP and TLS handshake. Webhook deliveries already did, because their answer is never read.
- `::/0` in `allowedCidrs` now means any IPv6 address and no IPv4 one; a key for any address has an empty list.
- A consumer that relied on a PDF opening in the browser from the media endpoint gets a download, with the same
  `Content-Type`.
- The width limit is per entry: an operator can still list many private-sized ranges one by one.

## Alternatives considered

- A dedicated agent with keep-alive, keyed by the pinned addresses: more code to save a handshake, and a mistake in the
  key brings the reuse back.
- Honouring the proxy and checking the address there: the gateway cannot see where a proxy connects.
- Measuring the share of the address space the lists cover: more exact for lists nobody writes by accident, and harder
  to explain in an error message.
- Keeping the PDF inline behind the `sandbox` policy: whether that stops a PDF viewer depends on the browser.
