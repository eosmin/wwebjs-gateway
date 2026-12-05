# ADR 0040: a logged object keeps only its listed fields

Status: Accepted (2026-12-04)

## Context

The redaction of the logs worked by key name: `body`, `text` and `caption` were censored, and so were the names of
secrets. Everything else passed. A message object carries content and people under many more names (`notifyName`,
`vCards`, `pollName`, `location`, `raw`, ids that hold phone numbers) and WhatsApp Web adds new ones. A request line
also wrote the whole query string (a search text, a token put there by mistake) and every header, `referer` included;
a schema failure printed record keys that looked like field names; and a Prisma validation error quotes the data it
refused, the message being stored included.

TDD §11 left open which keys count as message content. The owner chose (2026-12-04) the option written there: message
objects are logged only through a list of safe fields.

## Decision

- Of any object a log call is given (merge object, printf argument, Nest context) only the fields on `LOGGABLE_FIELDS`
  (`src/infra/logger/redaction.ts`) are written: identifiers of the gateway, kinds, counts and times. The others are
  counted in `omittedFields`; their names are not written, since a key can be a phone number. A key that names a
  secret or content is still written as `[Redacted]`. No list tries to recognise which objects are messages: every
  object is treated as one.
- An error keeps its type, message, stack, causes and system codes; whatever else it carries (`data`, `meta`) is
  omitted. The message and stack of a Prisma validation error, or of an error caused by one, are replaced, keeping the
  stack frames.
- A request keeps its id, method, path, caller address and a short list of headers. The query is replaced as a whole.
  A response keeps its status and the same list of headers.
- The paths of a failed schema mask the key after a record whose keys are data (`DATA_KEYED_FIELDS`); a test fails when
  a schema gains a record that no list names.
- Browsers and send workers are created outside the context of any request (`outsideRequest`), so their lines do not
  carry the `req` of whoever happened to start them.

## Consequences

- A new field in a log object is invisible until it is added to the list. This is intended; `omittedFields` shows that
  something was left out.
- A query parameter cannot be read in the request log any more. The request id still ties the line to the others.
- Text is not covered: a string written into a message, or the message of an error, is only scrubbed for secrets. Do
  not interpolate content or ids of people into a log line.
- The bindings of a `child()` logger bypass all of it.

## Alternatives considered

- More key names to censor: it fails open with every new field of WhatsApp Web.
- Recognising a message object by its shape and cutting only that one: a partial or wrapped message would pass.
- Keeping the query with its values censored: a parameter name can carry a token too.
