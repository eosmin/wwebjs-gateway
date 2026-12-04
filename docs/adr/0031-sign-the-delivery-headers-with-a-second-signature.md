# ADR 0031: the delivery headers are signed with a second signature

Status: Accepted (2026-12-04)

## Context

`X-Gateway-Signature` covers `${timestamp}.${rawBody}` (TDD §6.9). `X-Gateway-Delivery`, `X-Gateway-Event` and
`X-Gateway-Seq` travel unsigned. A receiver drops repeats by the delivery id, routes by the event name and orders by the
seq, so whoever can change a request on the way (an `http://` receiver, a proxy that ends TLS) can replay a captured
delivery under a new id within the timestamp tolerance, or relabel it, while the signature stays valid. Receivers that
verify the signature as documented must keep working.

## Decision

- Every delivery carries a second header, `X-Gateway-Signature-V2: sha256=<hex>`: HMAC-SHA256, with the secret of the
  webhook, of `v2`, the values of `X-Gateway-Timestamp`, `X-Gateway-Delivery`, `X-Gateway-Event` and `X-Gateway-Seq` as
  sent, and the raw body, joined by line feeds. A header value cannot hold a line feed, so the text is unambiguous, and
  its first line keeps it apart from the text of the first signature.
- `X-Gateway-Signature` is unchanged and is still sent. There is no setting.
- The documentation and the reference receiver require the second signature and ignore the first.

## Consequences

- Receivers written for the first signature need no change, and get no protection for the three headers until they move.
- A receiver that accepts either signature gains nothing: removing the second header would downgrade it.
- Two HMACs are computed per attempt.
- Dropping the first signature would break receivers and needs a decision of its own.

## Alternatives considered

- Not signing the headers and documenting "use `https://`": TLS may end before the receiver, `http://` stays allowed for
  private networks, and the delivery id is what the receiver trusts against replays.
- Changing what `X-Gateway-Signature` covers: every existing receiver would refuse every delivery.
- A version prefix inside the same header (two values in it): a receiver that strips `sha256=` and decodes the rest, as
  the documented snippet did, would stop matching.
- Joining the parts with `.`, as the first signature does: event names, ids and the body can hold it, so different
  headers could give the same signed text.
