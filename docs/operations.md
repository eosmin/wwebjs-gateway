# Operations

How to run the gateway with real accounts: what to watch, when to stop, and what to do when WhatsApp Web changes under it. The numbers of the metrics are in [`metrics.md`](metrics.md), the settings in [`config-reference.md`](config-reference.md), the session life cycle and the live checks of a new library version in [`sessions.md`](sessions.md).

## The risk, and the official path

This gateway automates **WhatsApp Web** with an unofficial library. Doing that to an account can break WhatsApp's Terms of Service, and WhatsApp can restrict or ban a number for it, without notice and without a way to appeal that this project controls. A restricted test account was already seen during the live checks (see `sessions.md`). Two consequences:

- **Treat every linked number as expendable.** Never link the number of something the business cannot lose; keep the phone near, with the app up to date; keep the saved logins (`WWEBJS_DATA_PATH`) as the credentials they are.
- **For what is critical, use the official route.** The WhatsApp Business Platform (the Cloud API of Meta) is the supported way to send and receive messages at scale and to reach customers outside a conversation window with approved templates. This gateway is for legitimate, consent-based conversations and chatbots where the risk of the unofficial route is accepted; it is not a replacement for the official API for notifications, billing, authentication codes or anything a customer must receive. Move such flows to the official API, and keep this gateway for the conversational part.

This is operational guidance, not legal advice: read the current WhatsApp terms for your case.

## Pilot rollout

The first weeks in production are a bounded pilot, not a launch. The aim is to find out how the real accounts behave before the volume is the real volume.

**Start small.**
1. One session, one number you can afford to lose, on the pinned build (see below). Keep `ENABLE_GROUP_WRITES=false` (group changes, including adding members, answer `403 OPERATION_DISABLED`) and `ALLOW_COLD_SENDS=false`.
2. A handful of chats that wrote to you first (people who expect the messages). No broadcasts, no first messages to strangers.
3. Leave the warm-up on (`WARMUP_DAYS=14`, `WARMUP_START_FRACTION=0.1`): a new session starts at a tenth of its limits and ramps up.
4. Load [`ops/prometheus-alerts.yml`](../ops/prometheus-alerts.yml) before the first message, and send its alerts to someone who will read them the same day.

**Grow only when a stage is clean.** A stage is a period (a few days) with no alert of severity critical, and with the checks below as expected. Then double one thing at a time: the number of chats, then the daily volume, then a second session. Never raise the policy limits (`SESSION_MAX_PER_*`, `PER_CHAT_*`) to make a queue shorter: a faster send rate is what gets a number restricted.

**What to look at, daily during the pilot.**
- `gw_sessions{status="ready"}` is as many as the sessions you linked; `GET /v1/system/info` shows `wwebVersion` for each (and `gw_wa_web_build_info` the build).
- `gw_logout_total` did not move. One logout is an event to understand, not to retry (see the alert).
- The replies of the chats: ask the owner of the test chats whether messages arrived once, in order, and not late.
- `gw_send_total` by `result`: nearly all `sent`; the refusals of the send policy (`gw_policy_decisions_total`) are expected and are the policy working.
- `gw_webhook_deliveries_total{result="failed"}` and the delivery list of each webhook: the consumer must keep up.
- On the phone of the number: the "linked devices" list, and whether WhatsApp showed any warning about the account.

**Stop criteria. Stop sending (`POST /v1/sessions/:id/stop`, or stop the consumer) and look before going on, when any of these happens.**
- The account is logged out (`GatewaySessionLoggedOut`) or the saved login is quarantined (`GatewayAuthQuarantined`). Do not link it again within the hour; find the reason first.
- WhatsApp shows a warning, a temporary restriction or a request to verify on the phone.
- Recipients report messages that arrive twice, late, or that they never asked for.
- More than a fifth of the sends fail in WhatsApp Web (`GatewaySendFailures`), or a `502` with `[signature]` or `[lazy-module]` appears (WhatsApp Web changed, see the next section).
- The queue keeps growing for 15 minutes (`GatewaySendQueueBacklog`): the session is not sending, and more traffic will not help.

**What the pilot answers before the full volume.** Whether the number survives two weeks at the warm-up pace; how often WhatsApp Web changes break something (and how long the repair takes); whether the consumer handles the events in order and without duplicates; and whether the alerts were useful or noisy. Adjust the alerts from that, not before.

## What to do when WhatsApp Web changes

WhatsApp Web is not a fixed program. It ships a new build every few hours (three on one day in November 2026), and the page can reload itself to take it. The library calls functions inside the page by name; a build can rename them, change their arguments or drop them. The gateway then answers errors although nothing changed on our side.

**Symptoms.**
- A `502` (`WHATSAPP_ERROR`) whose cause in the logs reads `[signature] <module>.<function> is not available in WhatsApp Web <build>`, or `[lazy-module] <module> is not available ...`, or a `TypeError` in `PAGE_ERROR`: a function the library calls is gone or has another shape.
- Sessions logged out (`gw_logout_total`, the `LOGOUT` warning with `logoutReason`), or a session that goes back to `created` without anyone asking.
- Events dropped (`gw_events_skipped_total`), incoming calls that stop arriving (`GatewayWhatsAppCallHookMissing`, see the table below for its limit), media that fails.
- Two builds at once (`GatewayWhatsAppWebBuildsMixed`) or an unknown one (`GatewayWhatsAppWebBuildUnknown`).

**Steps.**
1. **Confirm the build.** `GET /ready` and `GET /v1/system/info` (the `wwebVersion` of each session) and `gw_wa_web_build_info`. With `WWEB_VERIFIED_BUILD` set, a session on another build has `wwebBuildVerified: false` there and logs a warning when it becomes ready (a version in another form is `false` too, without that warning: it is the build `unknown` of the gauge). The last build checked live is in `sessions.md`.
2. **Do not retry blindly.** A failure after a send was dispatched has an unknown outcome; sends are idempotent with `Idempotency-Key`, so repeat only with the same key. After a logout, do not link the number again at once.
3. **Look at the two watches.** `wwebjs release watch` (`.github/workflows/wwebjs-watch.yml`) opens one issue when npm has a newer `whatsapp-web.js`: if a newer library exists, read its notes, since fixes for new builds often arrive there first. `WhatsApp Web build watch` (`.github/workflows/wa-web-watch.yml`) looks at the build WhatsApp serves; see "Watching the WhatsApp Web build" below. A break can come without any release of the library.
4. **Find what changed, without an account.** Follow the procedure of `sessions.md` ("Checking an upgrade of whatsapp-web.js with a real account", step 5 and the probe for modules): open WhatsApp Web in a browser of your own with a throwaway profile (never a profile of a session), without linking anything, and read the signature of the functions in the `[signature]` message. Compare with what `node_modules/whatsapp-web.js/src` passes. The findings of earlier rounds are in the plan (`IMPLEMENTATION_PLAN.md`, 10.4) and in the patch (`patches/whatsapp-web.js@1.34.8.patch`): a function that changed from positional arguments to one object is fixed there, with a test that uses a fake `window`.
5. **Put the fix in the patch, test it, verify it live.** Change the patch with `pnpm patch whatsapp-web.js@<version>` and `pnpm patch-commit`, add the test, and run the live checks of `sessions.md` with a test account before it reaches production.
6. **Meanwhile, stop the damage.** Stop sending on the sessions that fail, and keep the rest. For a feature that is known to be risky, use its flag (`ENABLE_GROUP_WRITES` for the group changes).
7. **Pin a build that was checked, to stop moving.** See the next part.

### Watching the WhatsApp Web build

A build can move the functions `whatsapp-web.js` calls, and WhatsApp ships one every day or two. The workflow `WhatsApp Web build watch` (`.github/workflows/wa-web-watch.yml`, daily and by hand) reads the live build and, when it is **not** the verified one (`ops/wa-web-verified-build.txt`), sweeps it: it lists every `window.require('Module').fn(...)` call of the library (as patched), finds each module in the scripts of that build and compares what the page declares with what the library passes (`scripts/wa-web-sweep.ts`; run it yourself with `CHROME_PATH=<chrome> pnpm wa-web:sweep`).

- **No account.** The browser of the job is a throwaway profile on the QR screen: it never scans, links or stores a login, and the job has no secret. The scripts of WhatsApp are kept in memory only; the artifact `wa-web-sweep` (30 days) and the job summary hold names of modules and functions, nothing else.
- **One issue per build, only for something new.** `ops/wa-web-sweep-known.json` lists the targets that are already tracked (each with where). The workflow opens the issue `WhatsApp Web build <build>: the signature sweep found new changes` when the build differs from the verified one **and** the sweep shows a target that is not in that list. It never opens a second one for the same build (open or closed), and it closes the issue of an older build as superseded. Write a target into the known list **in the pull request that tracks it**, with the plan step that owns it.
- **What it does not see.** A change in the type of an argument, a module that loads on demand (about a sixth of the calls are not judged: the count is in the report) and everything that needs a linked account. A clean sweep is not a verified build.
- **It says when it cannot look.** If the sweep fails (the page changed, no Chrome, or fewer than 60% of the calls could be judged, so "nothing changed" would be a guess) the job opens one issue, `WhatsApp Web build watch: the sweep failed`; close it when repaired.
- **What it does at run time.** `GatewayWhatsAppWebDrift` (`gw_wa_web_drift_errors_total{kind,target}`) counts the calls the patch refused because a function or a module is gone, by target. Together with `gw_wa_web_build_info` it says which function broke on which build.

### Moving the verified build

A person, never the workflow. Do it when a build has passed the checks, or when the sweep of the build now live is clean and you want the warning `WhatsApp Web build X is not the verified build Y` to stop.

1. Take the build from `gw_wa_web_build_info` or `GET /v1/system/info`, and the report of the sweep for that build (the issue, or the job summary of the last run).
2. Every new finding is fixed (patch and test), or written to `ops/wa-web-sweep-known.json` with the plan step that owns it.
3. Run the live checks of `sessions.md` on that build with a spare number (never a number the business cannot lose). Do not use a number that was just linked.
4. In **one** pull request, change `ops/wa-web-verified-build.txt` and the value of `WWEB_VERIFIED_BUILD` of the deployment to the same build, and say in the description which checks ran and on which date. If you also pin the page (next part), the same pull request moves `WWEB_VERSION`.
5. Keep the previous value in the description: the rollback of a verified build is the previous pull request.

### Pinning a WhatsApp Web build

`WWEB_VERSION=<build>` with `WWEB_VERSION_CACHE_TYPE=local` and `WWEB_VERSION_STRICT=true` makes the gateway load the saved HTML of that build instead of the live one. Read these limits before you rely on it:

- **What is saved is the entry page of that build** (a small HTML file with the addresses of its scripts), kept as `<WWEB_CACHE_PATH>/<build>.html`. The scripts themselves are still downloaded from WhatsApp's servers. The pin works **only while WhatsApp keeps serving the files of that build**. When it retires them, or expires an old client, the pinned build stops loading (with `STRICT` the session fails to start, which is what you want: it says so), and the pin must move to a newer build.
- **There is no saved page of the build that was checked best today.** The first live pass of F9b (media, groups, restarts, relogin) ran on build 2.3000.1054292354, and nobody kept `2.3000.1054292354.html`. It cannot be rebuilt from this repository, and WhatsApp serves another build by now. The builds after it were seen with problems (sessions logged out after `participants add`, no cause proven). So today there is **no good snapshot to pin**: the first one has to be made from a build that passes the live checks.
- **How a snapshot is made.** Start the gateway without `WWEB_VERSION` and with `WWEB_VERSION_CACHE_TYPE=local` (the default). When the session is ready, the library has saved the page it loaded as `<WWEB_CACHE_PATH>/<build>.html`, named by the build (read from the source of `whatsapp-web.js` 1.34.8, `LocalWebCache`; check that the file is there and that its name matches `wwebVersion`). Run the live checks of `sessions.md` on that build. If they pass, copy the file to a place that is backed up (not into the repository: it is WhatsApp's page, and the repository is public) and set `WWEB_VERSION` to that build, `WWEB_VERSION_STRICT=true`, and `WWEB_VERIFIED_BUILD` to the same value. Record the build in the pull request that moves the pin.
- **Do not use the remote cache of a third party** (`WWEB_VERSION_CACHE_TYPE=remote`, for example a public list of saved WhatsApp Web pages). The page it serves runs **inside the browser that is linked to the account**: whoever controls that host controls the account. If you need remote snapshots, host them yourself.
- **Moving the pin is a change like any other**: take the new live build, run the checks, save its page, change the three values, restart (the sessions of the volume come back without a QR code), and keep the previous page for a rollback. The rollback of an image is the previous tag.

### What the logs and metrics say

| Where | What | Meaning |
| --- | --- | --- |
| warn | `WhatsApp Web build changed from X to Y` | A session became ready on a build different from the last one seen |
| warn | `WhatsApp Web build X is not the verified build Y` | `WWEB_VERIFIED_BUILD` is set and this session runs another build (once per build) |
| warn | `Incoming calls will not be reported: this WhatsApp Web build has no call hook` | Checked each time a session becomes ready: the patch found neither function it wraps |
| warn | `Looking for the call hook failed` | The page could not be asked; nothing is concluded |
| metric | `gw_wa_call_hook_missing` | Ready sessions without the hook. `0` does not prove calls arrive: a build can keep the functions and stop calling them (only a real call shows that) |
| warn | `WhatsApp Web reported a LOGOUT (…, logoutReason=N)` | WhatsApp Web logged the session out; `0` fatal failure of the page, `1` sync failure, `2` initial history sync timeout, `3` account locked, none: unlinked on the phone or revoked |
| debug | `WhatsApp Web page: …`, `…page before the logout: …` | The few fixed console lines about a reload or logout (numbers and addresses masked) |
| metric | `gw_wa_web_build_info{version}` | Sessions per build; more than one version is a mixed fleet |
| metric | `gw_logout_total{reason}` | Logouts by reason |
| error | `Redis connection error: … (N more since the last line)` | Redis does not answer. One line per connection every 30 s, not one per retry (ioredis retries about every 2 s); `N` counts the errors held back |
| log | `Redis connection restored` | A connection that had failed is ready again; the queues and workers go on by themselves |

## The weekly scan of the image

`.github/workflows/image-scan.yml` (Mondays and by hand) builds the image of `main` with no layer cache and scans it with Trivy exactly as the `security-scan` job of a pull request does, with the same `.trivyignore`: a vulnerability published after the last pull request, or an accepted finding whose `exp:` date passed, shows up within a week. While a run of `main` does not pass, one issue, `Weekly image scan: failed`, stays open and each further failure is added to it as a comment; close it when a run passes. It publishes no image, and it says nothing about the image a server runs, which changes only when it is rebuilt and deployed.

When it fails, read the log of the run:

1. **A Debian package has a fix.** The weekly build already installs and upgrades from what Debian serves that day, so look at why apt did not bring the fix (the base digest in the `Dockerfile`, a package held back). The other way round is expected, for servers: CI builds with a key made from the day and a digest of what the Debian archive lists (`scripts/apt-cache-key.sh`), so a fix reaches the builds of pull requests when Debian publishes it, but a server build that passes the ISO week (`APT_CACHE_BUST`, as the deploy files do) takes it the next week. To get it onto a server sooner, build with a new value of `APT_CACHE_BUST` and deploy ([deploy-vps](deploy-vps.md)).
2. **A Node package has a fix.** Update the dependency, or force the fixed version in the `overrides` of `pnpm-workspace.yaml`.
3. **No fix can be installed.** An entry in `.trivyignore` with the reason, the decision of the owner and an `exp:` date.
4. **The build, the setup of the scanner or the download of its database failed, or the run ran out of time.** Nothing was scanned: run it again from the **Actions** tab (**Run workflow**), and repair what broke if it fails twice.

GitHub pauses scheduled workflows after 60 days without activity in the repository; re-enable it in the **Actions** tab.

## What the logs hold

The logs are JSON lines. They are meant to hold no message content and no credential:

- **A request** is written with its id, method, path, caller address and the headers `host`, `user-agent`, `accept`,
  `content-type`, `content-length`, `x-request-id`, `x-forwarded-for` and `x-forwarded-proto`; a header that holds a
  credential shows as `[Redacted]`, and any other is left out. The query string is replaced as a whole by
  `?[Redacted]`, and the token of an inbound hook in the path is redacted. **The rest of the path is written**, and
  the paths of chats, contacts and messages hold phone numbers: treat the logs as personal data.
- **An object** that is logged keeps only identifiers of the gateway, kinds, counts and times; `omittedFields` says
  how many fields were left out. **An error** keeps its type, message, stack, causes and system codes. The text of a
  Prisma validation error is replaced, because it quotes the data it refused.
- **A text** is only scrubbed for keys, tokens, QR strings and passwords in URLs. The message of an error written by a
  library can quote something else.
- **An inbound hook** writes `Inbound hook <hookId> was called` with the session for every call with a valid token,
  also the ones refused afterwards (the allowance, the body). The request line with the same request id has the caller
  address: look there when a URL may have leaked, and revoke that hook.

See [ADR 0040](adr/0040-logged-objects-keep-only-listed-fields.md).

## Alerts

[`ops/prometheus-alerts.yml`](../ops/prometheus-alerts.yml) holds the rules. Put it under `rule_files:` of Prometheus and set the `job` of the `GatewayDown` rule to the name of your scrape job. Each rule has a `description` (what fires it and why that threshold) and an `action` (what to do first). The thresholds are small because the gateway is one instance with a few sessions; raise them with your volume. A test (`tests/ops/prometheus-alerts.spec.ts`) fails when a rule cites a series or label that [`metrics.md`](metrics.md) does not have, so a renamed metric cannot leave an alert that never fires.

`gw_wa_call_duration_seconds{op}` and `gw_wa_call_errors_total{op,type}` measure every call into the library;
`gw_send_refused_total{reason}` counts the sends the queue did not accept, `gw_dependency_unavailable_total{dependency}`
the readiness checks that found a dependency down (it only moves while something asks `/ready`), and
`gw_webhook_deliveries_total{result="deferred"}` the deliveries sent back because their webhook was at its limit. No
rule uses these four yet: thresholds for them need the volume of a pilot.
