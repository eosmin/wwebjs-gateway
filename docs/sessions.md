# Sessions

A session is one WhatsApp account linked to the gateway, with its own browser. The `SessionManager` owns the whole life of every session: it builds the client, follows the status, brings the session back after a drop and starts the linked sessions again when the gateway boots. The database says which sessions exist and what their last status was; the memory of the process says which ones are running.

## Status

```
created → starting → qr | pairing_code → authenticating → ready
```

Any status can move to `disconnected` or `failed`, and a stop moves it to `stopped`.

| Status           | Meaning                                                                                  |
| ---------------- | ---------------------------------------------------------------------------------------- |
| `created`        | The row exists and was never started, or the account was logged out.                     |
| `starting`       | The browser is launching.                                                                |
| `qr`             | Waiting for a scan. The latest QR code is kept in memory only; it is never persisted.    |
| `pairing_code`   | A pairing code for a phone-number login was issued and is pending.                       |
| `authenticating` | WhatsApp accepted the login; waiting for `ready`.                                        |
| `ready`          | Usable.                                                                                  |
| `disconnected`   | The connection dropped; the manager is waiting to reconnect (see below).                 |
| `stopped`        | Stopped on purpose.                                                                      |
| `failed`         | It cannot recover alone and needs a person: a manual `start` is the only way out.        |

Every change of status is written to the `sessions` row and published as a `session_status` event (`status`, `previous`, `reason`). The event goes through the same queue as the rest of the events of the session, so it carries the next `seq` ([ordering](ordering.md)). A QR code that is replaced by a newer one is not a change of status and publishes nothing. Failing to save or publish a status is logged and never undoes the change: the client has already made it. A row that could not be written is written again until it works (5 s, doubling to 5 minutes), together with the next change of that session, and once more at shutdown; `stop` and `logout` answer `503 DATABASE_UNAVAILABLE` meanwhile, because the next boot would undo them. What is still unwritten when the process ends is lost ([ADR 0030](adr/0030-a-failed-write-of-a-session-is-not-forgotten.md)).

The `gw_sessions{status}` gauge counts the sessions of each status.

### What the events of the client do

| Event                          | Result                                                                                                  |
| ------------------------------ | ------------------------------------------------------------------------------------------------------- |
| `qr`                           | `qr`, with the code cached                                                                              |
| `code`                         | `pairing_code`                                                                                          |
| `authenticated`                | `authenticating`, the QR code is dropped                                                                |
| `ready`                        | `ready` (see below)                                                                                     |
| `auth_failure`                 | `failed`, no retry: the saved login was refused and a new QR is needed                                  |
| `disconnected` with `LOGOUT`   | `created`, no retry; the account, the name and `linkedAt` are cleared, `autoStart` is turned off and the saved login that is left is moved to quarantine, so the next start shows a QR code |
| `disconnected`, any other cause | reconnect                                                                                              |
| `session_error`                | reconnect                                                                                               |
| `change_state` `CONFLICT`      | `failed` unless `TAKEOVER_ON_CONFLICT=true`; with the takeover on, the adapter takes the session back   |

On `ready` the manager stores `phoneNumber`, `pushName` and `lastConnectedAt`, clears `lastError` (it is also cleared when the session reaches `qr`, `pairing_code` or `authenticating`, so a session that recovered does not show the failure it left), sets `linkedAt` the first time, resets the reconnect counter and applies the flags of the session settings that are set: `autoDownloadAudio`, `autoDownloadDocuments`, `autoDownloadPhotos`, `autoDownloadVideos` and `backgroundSync`. A call that fails is logged and skipped. The catch-up of missed messages listens to the `session_status` event with `ready`.

Once the session is `ready` the reconciler looks for messages that arrived while it was away (see [ordering](ordering.md#catch-up-reconciliation)).

`settings.ordering.enabled` is read when the client starts and decides whether the pipeline orders the inbound messages of that session.

`settings.humanize` sets what a text message gets when its request has no `humanize` (TDD §6.8): `enabled` (default `true`; `false` switches the typing off for the session), `typing` (`auto` or milliseconds), `recording`, `markSeenFirst` and `minReplyDelayMs` (shortest typing pause; default `HUMANIZE_MIN_REPLY_DELAY_MS`). Only text is humanized by default; media, locations, contacts, polls, events and forwards are not. A request that has a `humanize` of its own replaces these as a whole. The value is read when the send is accepted and stored in the job, so changing the setting does not change messages already queued. Settings that do not fit the schema are ignored (a warning is logged) and the plain defaults apply.

## Reconnecting

After a `disconnected` (not `LOGOUT`), a `session_error` or a browser that does not start, the manager:

1. closes the pipeline of the session, so it flushes what it holds while the client still answers;
2. destroys the client (a destroy that hangs is given up after 15 s);
3. sets `disconnected` with the cause in `lastError`;
4. starts a new client after a wait.

The wait doubles with every attempt, from 5 s up to 5 min, and the gateway uses a random value between half of that and all of it, so a session that keeps failing never retries at once and sessions that dropped together do not come back together. The attempts count from the last `ready`.

`SESSION_RECONNECT_MAX_ATTEMPTS` limits them: `0` means unlimited, any other number ends in `failed` (`lastError: reconnect attempts exhausted`) once the attempts are spent.

A client that was replaced is ignored: whatever it still emits is dropped.

### A browser that does not start

A failed `initialize` is retried like any drop, but only `SESSION_INITIALIZE_MAX_ATTEMPTS` times (default 5, at least 3: a lower value in an old `.env` stops the boot with a validation error) **in a row**. The count starts again at any sign that a browser did come up (`qr`, `code`, `authenticated`, `ready`). When it is spent the session ends in `failed` and `lastError` says `the browser did not start 5 times in a row (last: initialize failed (<kind>)…); check the browser, the data folder and the saved login, then start the session again`. A manual `start` begins a new count. This holds with `SESSION_RECONNECT_MAX_ATTEMPTS=0` too, since that limit counts the drops of a browser that ran.

These causes have their own treatment:

- **Unlinked from the phone.** On `disconnected` with `LOGOUT` the gateway moves whatever is left of the folder of the session in `WWEBJS_DATA_PATH` (`session-<id>`) to the quarantine as `logged-out-session-<id>-<ms>`, once its browser is gone. The library removes that folder itself right after it reports the event, so what is kept may be empty or partial: do not count on restoring a login after a `LOGOUT`. Without that, WhatsApp Web refused to load on the dead login (`initialize failed`, never reaching the QR code). If it cannot be moved it stays and `lastError` says so. `POST /logout` of a `ready` session deletes the folder instead (see below for the others).
  Every `disconnected` is written to the log (level `warn`) before the gateway acts on it, as `[<id>] disconnected (reason=…, status=…, sinceReadyMs=…)`: the reason, the status the session had and the time since it last became `ready`, and nothing about the account. A `LOGOUT` adds a line from the adapter, `WhatsApp Web reported a LOGOUT (flagStale=…, postLogoutUrl=…)`: whether the flag of whatsapp-web.js that turns a navigation into a logout was already set, and whether the page went to the logout address (two booleans, never the address). A `LOGOUT` a second after `ready` with `flagStale=true` and `postLogoutUrl=false` points at that flag and not at an unlink.
- **A browser left by a gateway that died** (`kill -9`, a crash, the OOM killer). Chromium holds the profile with `SingletonLock -> <host>-<pid>` and never removes it. Before each browser start the adapter reads that lock: if the process is dead, was started for another profile (the pid was reused), or the lock comes from another host (a container that was replaced), it removes the lock files; if the process is alive, **was started with this session's own `--user-data-dir`, and was orphaned (its parent is init)**, it is closed (SIGTERM, then SIGKILL after 5 s) and the lock removed. A live browser of this profile that is not an orphan is never touched (one that is a child of this gateway is still closing: the start fails and is retried): the start fails with `lastError` `the browser profile is locked by process <pid> (<reason>); end that process and start the session again`, and counts toward the limit above. A gateway that runs as PID 1 never closes anything, since an orphan cannot predate it.

- **Unlinked from the phone while the gateway was stopped.** No `LOGOUT` event is seen, so the saved login on disk is still there but WhatsApp refuses it: the page loads and the connection never opens (`initialize failed`, `TimeoutError`, never a QR code). The adapter tells that case apart (`WaAuthStalledError`: the page of WhatsApp Web had loaded, its build number is defined) from a browser, network or lock failure. When **every** one of the `SESSION_INITIALIZE_MAX_ATTEMPTS` failed starts of the run was of that kind, the session had been linked, and the login folder exists, the gateway starts **one browser on a throwaway profile** (`session-probe-<random>`, deleted afterwards; nothing is published. One left by a gateway that died is removed at a later boot once it is an hour old, unless a session has that id; no new id can start with `probe-`) and waits up to 60 s for its QR code:
  - it reaches the QR code: the browser and the network are fine now, but that does not yet prove the login is dead (the failed starts may have been an outage that ended, or a WhatsApp that was down). The saved login gets **one more real start**. If that start shows any sign of life (`qr`, `code`, `authenticated`, `ready`) nothing moves and the session goes on from there. If it stalls too, the saved login is what WhatsApp refuses. The folder is **moved, never deleted**, to `WWEBJS_DATA_PATH/.quarantine/session-<id>-<ms since epoch>`; `session_error` `AUTH_QUARANTINED` is published, then the session goes to `created` with `autoStart=false`, no phone number and `lastError` `the saved login was rejected by WhatsApp ... moved to quarantine, not deleted; start the session and scan the QR code`. It does not start again by itself. `gw_auth_quarantined_total` counts it;
  - it does not (or the 60 s pass): the browser or a new build of WhatsApp Web is at fault, not the login. The login stays where it is and the session ends in `failed` with `lastError` saying so.

  The device stays linked on the phone until it is removed there, since no logout is sent. The gateway moves a login on its own **once per session per 24 hours** (a quarantine made by `POST /logout` counts too) (read from the quarantine folder names, so it survives a restart); the next time ends in `failed` and needs a person. Entries older than `SESSION_AUTH_QUARANTINE_TTL_DAYS` (default 7) are deleted at boot, every 6 hours while the gateway runs and at each automatic quarantine; nothing else in the data folder is ever deleted by this.
- **`POST /v1/sessions/:id/logout` on a session that is not `ready`** (`starting`, `qr`, `disconnected`, `failed`, `stopped`, `created`...): there is no connection to log out of, so the gateway does not ask WhatsApp (that was the `502 ... reading 'Socket'` of a page that never loaded, or the `409` of a session without a client). It ends the run, forgets the account (`created`, `autoStart=false`) and moves the saved login to quarantine. It answers `200` for a session that has no login too. On a `ready` session it logs out at WhatsApp first, as before, and a failing logout keeps the login.

- **Deleting a session** (`DELETE /v1/sessions/:id`) does not leave its login in `WWEBJS_DATA_PATH/session-<id>`, where a session created again with the same id would silently reconnect the old account: what the logout did not remove goes to the same quarantine folder as `removed-session-<id>-<ms since epoch>` (it does not count for the once-per-24-hours rule of a session created again under that id), and is deleted for good after `SESSION_AUTH_QUARANTINE_TTL_DAYS`. If the row then cannot be deleted, the login is put back and the session goes on. The owner deleted the session on purpose, but a deletion by mistake can be undone within that time (below; the session itself must be created again). If the folder cannot be moved, the session is **not** deleted and the error says how to move it by hand.

To **restore a quarantined login** (a false positive: the account was not unlinked), stop the session (`POST /stop`), move the folder back by hand, then start it:

```sh
# inside WWEBJS_DATA_PATH; <ms> is the stamp of the quarantine to undo
mv .quarantine/session-<id>-<ms> session-<id>        # or removed-session-<id>-<ms> for a deleted session
```

Do it with the session stopped and before the TTL passes. If `session-<id>` exists already (a new QR was scanned since), remove or move that one first; the restored login replaces it. The session row was reset to `created` without a phone number: after the start the first `ready` links it again. The shutdown of the gateway ends every running probe at once, and no probe starts once the shutdown has begun. A `restore-auth` operation is tracked in the plan (10.4).

## Checking an upgrade of whatsapp-web.js with a real account

CI cannot reach WhatsApp, so a new `whatsapp-web.js` (or a new WhatsApp Web build) is checked by hand with a **test account** before it reaches production (F9b for 1.34.8). Use a throwaway number and a second phone to talk to, never a production session, and write nothing from the run (numbers, texts, QR strings) into the repository or a PR.

1. Start the gateway locally with the branch (`pnpm dev`), create a session `smoke` and link it from the test phone (`GET /sessions/smoke/qr`). Expect `qr` then `authenticated` then `ready`.
2. **Restart with a saved login:** stop and start the gateway. The session must come back to `ready` without a QR. Repeat 5 times; `ready` must fire every time (the `exposeFunctionIfAbsent` patch).
3. **Media (H-FB-06):** from the test account send an image, a document and a voice note to the second phone (`POST /sessions/smoke/messages`, `media` by URL and by base64). Expect `201` and the media on the phone; then download one received media (`GET .../media`) and a message whose media is gone (expect the documented "unavailable" answer, never a 500).
4. **Groups (H-FB-09):** `POST /sessions/smoke/groups` with the second phone. Expect `201` with a `gid`. Do it right after a restart (the lazy bundle is not loaded yet) and again; both must work. If it fails, the `reason` carries the cause after `CreateGroupError`.
   The group writes (create, add, remove, promote, demote, revoke an invite link, join) are **off** (`ENABLE_GROUP_WRITES=false`): two test accounts were logged out and restricted after them (cause not proven). To check them live, turn the variable on only with a disposable test account, once per pass, and expect a possible `LOGOUT`; do not turn it on in production.
5. **The methods whose WhatsApp Web module loads lazily (H-F9B-03, F14).** From the test account: `messages.forward` of one message to the same chat, `messages.acceptGroupInvite` (the owner sends a V4 invite to the test account from another phone; leave the group afterwards), `profile.setDisplayName` with the name it already has, `messages.revokeStatus` (post a text status from the test session only, with `allowColdSends`, then revoke it) and `calls.createLink`. Each must answer 2xx. A `502` is logged with its cause, for example `[lazy-module] WAWebChatForwardMessage is not available in WhatsApp Web <build> (its bundle WAWebForwardMessageFlowLoadable did not load it)`: that Loadable has another name in this build. Find the new one with a probe on an unlinked page that never reloads it: list the module names ending in `Loadable` or `Bundle` from `window.require('__debug').modulesMap`, call `requireBundle()` of the candidates on a fresh page each, and keep the one after which `window.require('<module>')` is an object (`requireLazy` does nothing, and `null` is not loaded). `calls.createLink` has no known loader yet (F14b): expect `no bundle is known to load it` until one is found, and the same for the call link of an event (`callType` other than `none`). Posting a status of the own account answered 502 with an unknown cause on 2.3000.1054303363: read the cause in the log. Also check `GET /groups/{id}/invite` (200 with a code), a status post to `status@broadcast` (needs `allowColdSends`; send it and revoke it at once with `DELETE /status-messages/{id}`) and, after each new WhatsApp Web build, run the audit of every `window.require(name).member` the library uses (F14b found 12 members gone on 2.3000.1054320313; the list is in `docs/IMPLEMENTATION_PLAN.md` 10.4).
5b. **The functions whose signature WhatsApp Web changed (H-LIVE-01, H-LIVE-02, F23).** WhatsApp Web 2.3000.1054445547 moved `sendPinInChatMsg` and `setGroupDescription` from positional arguments to one object, and the patch now calls them that way (not verified with a live account yet). From the test account, one call at a time, with the debug log on and the UTC time of each request noted: `POST .../messages/:id/pin` with `duration` 86400 on a text sent to the test phone (expect `204` and the pin on the phone), then `.../unpin` (expect `204`); repeat on a message of a chat whose id ends in `@lid` and in a group of the test account. Then `PATCH .../groups/:id` with only `description`, one request, and wait 60 s without sending anything else; the session must stay `ready`. Try `description: ""` (and `null` if the body accepts it): which one removes the description is **not verified live** (`desc: null` deletes it in WhatsApp Web). Run `groups.participants` `add` as its own test, never right after the description change, because the session dropped once about 15 s after one (H-LIVE-03, cause not proven). A `502` whose log reads `[signature] <module>.<function> is not available in WhatsApp Web <build>` means the function was renamed again: probe it on an unlinked page as in step 5.
6. **Unlink and link again (H-FB-11):** in the phone, "Linked devices" then unlink the gateway. The session must go to `logged_out` and `POST /sessions/smoke/start` must reach `qr` (not loop on `initialize failed`); link again and expect `ready`.
7. **Call (#42, F12):** check that `gw_wa_call_hook_missing` is `0` and that the log has no `Looking for the call hook failed` since the session became ready (the gauge is also `0` when the page could not be asked), then call the test account from the second phone (voice, then video), let it ring about 20 s and hang up. Expect exactly one `call` event each, with `isVideo` right. Also try a group call, a call answered on the phone, a call placed from the linked account and a call that rings while the session is offline (F12b, not probed yet). After every new WhatsApp Web build this check is mandatory: the hook has already had to move once.
8. Record the WhatsApp Web build used (`GET /v1/system/info`, field `wwebVersion` of the session) in the PR. If everything passes and production should stop following WhatsApp Web, save the page of that build ([`operations.md`](operations.md), "Pinning a WhatsApp Web build") and pin it: `WWEB_VERSION=<build>`, `WWEB_VERSION_CACHE_TYPE=local` with the HTML saved on the volume, `WWEB_VERSION_STRICT=true`. Roll back by restoring the previous image tag.

### Risk and protocol for live tests

A live pass can cost the account. A test account was restricted by WhatsApp for terms-of-service activity ("This account can't use WhatsApp, some activity on your account may not have followed our terms of service", no end date) right after a `LOGOUT` of the session, following several links and unlinks in two days, a "can't link new devices right now" notice before, and about 25 varied actions in 20 minutes (sends, media, a poll, a location, a group creation). So:

1. Use **only a disposable test account**, never the number of production.
2. Keep the links and unlinks to a minimum: one link per pass, and do not restart the gateway without a reason. Never open a second client on the profile of a linked session.
3. Space the actions out: a few dozen an hour at most, with pauses between them.
4. On "can't link new devices right now" or any restriction notice: **stop**, do not retry, and appeal at most once.
5. What depends on the account is checked in batches hours or days apart, not in one session.

**A ban can be a terms-of-service sanction, not a technical failure.** The WhatsApp guidance shown on the review screen of a blocked account forbids automated messaging ("auto-message or auto-dial"), creating accounts or groups with automation, and bulk or unsolicited messages. Two disposable test accounts were blocked minutes after a group was created through the API (and, on both, after a participant `add` that ended in a `LOGOUT`), so the block may be a sanction and not a bug; the cause is not proven. This gateway uses an unofficial client: any use with a real number carries a risk of restriction, and the official route is the WhatsApp Business API. Operating advice: treat creating groups and changing participants through the API as high-risk operations, keep the send policy conservative, and never use the production number for tests.


## WhatsApp Web builds, reloads and the reason of a logout

The steps to follow when a build breaks something, and how to pin one, are in [`operations.md`](operations.md).

WhatsApp Web is not a fixed program: it ships a new build every few hours (three on one day in November 2026: 2.3000.1054445547, 2.3000.1054456698 and 2.3000.1054477537) and the page can reload itself to take one. The library calls functions inside the page by name, and a build can rename them, change their arguments or drop them, so a gateway that follows the live build may break between two restarts without any change on our side (H-LIVE-01, H-LIVE-02, F23).

- **What is known.** Build `2.3000.1054292354` was checked with a real account in the first pass of F9b: media, groups, restarts and relogin worked. On builds `2.3000.1054445547` and `2.3000.1054477537` a session was seen to be logged out by WhatsApp Web shortly after a `participants add`; the cause is **not** proven (it can be the call, the account, or a reload of the page for a new build), and the call is to be kept off by default until it is checked again (`ENABLE_GROUP_WRITES`, default `false`: the group writes answer `403 OPERATION_DISABLED`).
- **Pinning a build.** `WWEB_VERSION=<build>`, `WWEB_VERSION_CACHE_TYPE=local` (the page HTML is kept on the volume) and `WWEB_VERSION_STRICT=true` (a missing file fails the start instead of falling back to the live build) keep a build from changing under a session. **Today there is no saved page of a good build to pin** ([`operations.md`](operations.md), "Pinning a WhatsApp Web build", says how one is made and the limits): the pin is possible once a build has passed the smoke test above and its page was saved. WhatsApp can still retire an old build, so the pin is moved by hand, and every change of it is recorded.
- **The reason of a logout.** When WhatsApp Web logs the session out it reloads its page with `post_logout=1`. The warn line `WhatsApp Web reported a LOGOUT (flagStale=…, postLogoutUrl=…, logoutReason=…)` adds `logoutReason` when the address carries one: WhatsApp Web writes a code, `0` a fatal failure of the page (storage or a chat write), `1` a sync failure, `2` the initial history sync timing out, `3` the account locked (any other short word or one or two digit number is logged as it is; anything longer or with other characters is left out). No value means WhatsApp Web gave no code, which is the case of a device unlinked from the phone or revoked by WhatsApp. The address itself is never logged. The metric `gw_logout_total{reason}` counts them as `client_fatal`, `sync_fail`, `history_sync_timeout`, `account_locked`, `unspecified` and `other`.
- **What the page says about a reload.** At debug level the gateway keeps the lines of the page console that start with `[reload]` or contain `storage initialization error` or `logging out` (fixed texts, cut to 160 characters, runs of six or more digits masked). While the session is not ready they are logged as they come, at most 50 per boot; while it is ready the last 20 are held and written only if a LOGOUT follows within 5 s. Turn the log level to `debug` for a live check, never leave it on in production.
- **Functions WhatsApp Web no longer exports.** `setStatus` (`setMyStatus`), `contacts.getAbout` (`getStatus`) and `groups.revokeInvite` (`resetGroupInviteCode`) answer a `502` whose cause reads `[signature] <module>.<function> is not available in WhatsApp Web <build>` before anything is sent. For the invite message of a participant WhatsApp refuses with 403 (`sendGroupInviteMessage`, used by `groups.create` and `groups.participants` `add` with `autoSendInviteV4`), the group and the other participants are left as they are: the 403 stays, `isInviteV4Sent` is `false` and its `message` ends with `(the invite message was not sent: [signature] …)`.

## Watchdog

The watchdog looks at every running session each `WATCHDOG_INTERVAL_MS` (30 s). A pass that finds the previous one still running does nothing. It only reads the state of a client; for a fix it asks the manager, which ignores a request about a run that has moved on (a reconnect, a stop or the next phase came first). The pass does not wait for the request, so a session with a slow teardown does not delay the checks of the others. Each reconnect it asks for counts in `gw_watchdog_restarts_total` (a frozen browser, a start that never ended, the memory guard). A browser that dies by itself (the process killed, the page crashed or closed) is not the watchdog's: the adapter reports `session_error` with `BROWSER_DISCONNECTED`, `PAGE_CLOSED` or `PAGE_CRASHED`, the manager reconnects, and `gw_browser_recoveries_total{code}` counts it. Every action starts with a `session_error` event (`WATCHDOG_START_TIMEOUT`, `WATCHDOG_HEALTH_CHECK` or `WATCHDOG_BLOCKED_STATE`, with the reason as `message`) that arrives before the `session_status` it causes.

| Finding                                                                                                               | What happens                                                                                           |
| --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `starting` or `authenticating` for more than `SESSION_START_TIMEOUT_MS` (180 s)                                       | Reconnect, as after a drop (same wait, same attempt count)                                             |
| `ready` and `getState()` is not `CONNECTED`, throws or takes over 10 s, `WATCHDOG_MAX_FAILURES` (3) checks in a row   | Reconnect (`lastError: health check failed N times`)                                                   |
| `ready` and `getState()` is `UNPAIRED`, `UNPAIRED_IDLE`, `DEPRECATED_VERSION`, `TOS_BLOCK` or `PROXYBLOCK`            | `failed` when two checks in a row read it, `lastError: WhatsApp Web state <state>`; no retry while the gateway runs |
| `ready` and `getState()` is `CONFLICT`                                                                                | As the line above, unless `TAKEOVER_ON_CONFLICT=true`, where it counts as a failed check               |

The time limit counts from the start of the phase: `authenticating` starts when the code is scanned, so the time a person takes to scan is never counted. A session in `qr` or `pairing_code` is never restarted. One answer of `CONNECTED` resets the count of failed checks, and a session that came back with a new browser starts from zero.

A `failed` session keeps `autoStart` on, so the next boot of the gateway tries it once more (a `DEPRECATED_VERSION` is solved by an upgrade, which is a new boot). The second read of a blocking state is a debounce: one transient answer does not end the retries.

The memory guard (`MEMORY_RESTART_THRESHOLD_MB`, 0 = off) restarts the ready session with the biggest browser that is not sending when the gateway process plus the browsers of its sessions pass the limit, at most once every 10 minutes (`session_error` code `WATCHDOG_MEMORY`). How it measures and what "sending" means: [send-queue.md](send-queue.md#memory-guard).

## Commands

| Command        | What it does                                                                                                   |
| -------------- | -------------------------------------------------------------------------------------------------------------- |
| `create`       | Discards what Redis may still hold for the id (503 `QUEUE_UNAVAILABLE` while it cannot), then makes the row (`created`). 409 `SESSION_ALREADY_EXISTS` if it exists, 409 `MAX_SESSIONS_REACHED` at the limit. Ids that start with `probe-` are refused. |
| `start`        | Builds the client and the pipeline and lets the browser start, and turns `autoStart` back on (a stop or a logout had turned it off). A session that already runs is left as it is. |
| `stop`         | Destroys the client without logging out, `stopped`, `autoStart` off: it does not come back at boot.            |
| `restart`      | `stop` then `start`, keeping `autoStart` as it was. A session that does not run is started without a stop.     |
| `logout`       | Logs the account out and ends as `created`, `autoStart` off. 409 `SESSION_NOT_READY` when there is no client.  |
| `remove`       | Logs out when it can, destroys the client, moves the saved login that is left (if the logout did not remove it) to quarantine, deletes the row (and with it the keys, hooks and messages), then the send queue, the policy state, the idempotency keys and the Redis keys `seq:<id>`, `events:<id>` and `dedupe:<id>:*`; what cannot be removed then is retried and the call still succeeds. A login that cannot be moved stops the deletion (500, the session stays). |
| `resetState`   | Calls `resetState` of the client of a ready session.                                                           |
| `requireReady` | Gives the client of a ready session; 409 `SESSION_NOT_READY` otherwise, 404 when the session does not exist.   |

The commands and the events of one session run one at a time, so a stop cannot overlap a ready.

`MAX_SESSIONS` counts the sessions that run, including one that waits to reconnect. `create`, `start` and `restart` answer 409 `MAX_SESSIONS_REACHED` while that many run; a session that is stopped, failed or only created does not count.

## REST API

Every route is under `/v1/sessions` and needs an API key ([authentication](authentication.md)). The list and the creation touch every session, so they are `admin` (only admin keys). The routes with a `:sessionId` need the scope in the table, and a key limited to a session reaches only that session: any other id is `403 FORBIDDEN`, checked by the `ApiKeyGuard` for every route with a `:sessionId`.

| Route | Scope | Does |
| --- | --- | --- |
| `POST /v1/sessions` | `admin` | Creates the session as `created` (`id`, `name?`, `autoStart?`, `settings?`). Nothing runs until it is started. `201`. |
| `GET /v1/sessions` | `admin` | Every session, oldest first. |
| `GET /v1/sessions/:sessionId` | `read` | The row: configuration and status. |
| `PATCH /v1/sessions/:sessionId` | `manage` | `name`, `autoStart` and `settings`. It does not restart the session: a running one reads the new settings at its next start. |
| `DELETE /v1/sessions/:sessionId` | `manage` | `remove`. `204`. |
| `POST /v1/sessions/:sessionId/start` `/stop` `/restart` `/logout` | `manage` | The commands above; they answer the session. `logout` outside `ready` forgets the account and quarantines the saved login (see "A browser that does not start"). |
| `POST /v1/sessions/:sessionId/reset-state` | `manage` | `resetState`. `204`; `409 SESSION_NOT_READY` unless the session is ready. |
| `GET /v1/sessions/:sessionId/qr` | `manage` | `{ qr, status }`: the text WhatsApp encodes. `404` when the session shows no QR code. |
| `GET /v1/sessions/:sessionId/qr.png` | `manage` | The same QR code as a PNG (`image/png`). |
| `GET /v1/sessions/:sessionId/state` `/wweb-version` `/info` | `read` | What the client of a ready session answers: the connection state, the WhatsApp Web version and the linked account, with the battery of the phone (`battery`) when WhatsApp Web can read it; a linked device often cannot, and the field is then absent. `409 SESSION_NOT_READY` otherwise. |
| `POST /v1/sessions/:sessionId/pairing-code` | `manage` | Links by a code instead of a QR code. Body `{ phoneNumber, showNotification? }` (digits, country code included, no `+`); answers `{ code }`. The session must be in `qr` or `pairing_code` (a new request replaces the pending code); otherwise `409 SESSION_NOT_READY`. |
| `DELETE /v1/sessions/:sessionId/pairing-code` | `manage` | Drops the pending code and goes back to the QR code. `204`; `409 SESSION_NOT_READY` unless the session is in `qr` or `pairing_code` (the `code` event can arrive after the answer of the request). |

The session DTO has the columns of the row except `seqHighWater`, an internal bigint that never leaves the gateway. `settings` accepts the keys `ordering.enabled`, `autoDownloadAudio`, `autoDownloadDocuments`, `autoDownloadPhotos`, `autoDownloadVideos` and `backgroundSync`, and nothing else; a `PATCH` replaces the keys it names as a whole (the `ordering` object is replaced, its keys are not merged) and keeps the others, including those that other services keep in the same column. The merge is one SQL statement (`jsonb ||`), so concurrent requests, or another service writing its own keys, never overwrite each other. A `PATCH` with no field is `400 VALIDATION_ERROR`. `settings` is returned whole to any key that can read the session, so it never holds a secret: those live in their own tables.

The QR code is a credential until it is scanned: whoever scans it links a device to the account and reads and sends as it, so both routes need `manage` and not `read`, which is in the default scopes of a key (a chatbot key must not be able to ask for it). Besides that, both routes answer `Cache-Control: no-store`, the code is kept in memory only, and it never reaches the logs or the database. WhatsApp renews it every few seconds, so read it again instead of keeping it.

The pairing code is a credential like the QR code, so its routes need `manage`, the code is also delivered as the `code` event (which moves the session to `pairing_code`), and the gateway never logs it. WhatsApp Web renews the code about every three minutes while it is pending; each one arrives as a `code` event. The manager reaches the client of a session that is not ready only through `requireLinking`, which names the statuses it accepts.

## Boot and shutdown

When the gateway boots it does not wait for the sessions. In the background it:

1. loads the status of every session, and then lets the send workers start (`whenLoaded()`): until then a session that exists would be answered `NOT_FOUND`;
2. marks as `stopped` the sessions that say they are running (`starting`, `qr`, `ready`, ...) but will not start now: a crash left that status behind and nothing runs for them;
3. starts, one after another, every session with `autoStart` on that was linked before (`linkedAt` set). `SESSION_START_STAGGER_MS` is the wait between two starts, so the browsers do not launch together. A session that cannot start is logged and the next one goes on; one that would pass `MAX_SESSIONS` is skipped.

At shutdown every client is destroyed **without logging out** and the sessions keep the status they had, so the next boot finds them linked. The pending reconnects and the rest of the restore are cancelled, and a start that is in flight finishes up to the launch of the browser and the queued teardown destroys it right after: nothing starts a browser once the shutdown began. Before the shutdown hooks run, the signal handler publishes, sorted by `sentAt`, the messages the order buffers hold (`flushAll`, at most 5 s: what does not go out in time, and every incoming message after the flush, stays stored with `emittedAt` null and the next `ready` publishes it, as after a crash, with the events about it behind it, [ordering](ordering.md)). The teardown of each session goes through its queue and all of them get 4 s in all (a browser still up then ends with the process); the manager then closes the pipelines and settles the `seq` bounds from `beforeApplicationShutdown`, while Postgres and Redis are still open.

## Redis restarts and `seq`

`seq` is a Redis counter ([ordering](ordering.md)). Redis runs with AOF `everysec`, so a crash of Redis can lose about one second of increments, and a counter that goes back would repeat numbers already delivered. Two guards keep `seq` strictly increasing:

- **A reserved bound in Postgres** (`sessions.seqHighWater`). Before the first `seq` above the bound is used, the gateway writes a new bound 100 numbers higher. When the gateway counts a session for the first time after it booted, the counter is lifted above the bound, so it starts above everything the session ever delivered, whatever Redis remembers. A session that stops and starts again in the same run goes on from its last `seq`: the memory knows everything it handed out, so a stop and a start leave no gap.
- **The last `seq` in memory.** If Redis loses increments while the gateway runs, the next `seq` is taken above the last one and the counter in Redis is corrected. The memory keeps the count of a session until the session is deleted, also while it is stopped (its last `session_status` still needs a `seq`).

A **clean shutdown** of the gateway sets the bound to the last `seq` delivered, so the next boot leaves no gap (best effort: it needs Postgres to answer at that moment). After a crash (or a kill) the bound is still the reserved block, so the first `seq` of the next boot skips up to 100 numbers. `seq` never goes back, but after a crash it can skip. The gateway cannot tell the numbers it never used from events a crash lost, so a `replay` across such a gap answers `truncated: true` (see [websocket](websocket.md)): what a consumer does about it is to fill from REST once, then carry on.

If Postgres cannot be read when a session starts, the start fails and is retried like any other failure (no events flow without the bound). If a write of the bound fails while the session runs, it is logged and tried again after 5 s with a bound that covers what was delivered meanwhile; until a write succeeds the guarantee is best effort, since the events keep flowing. Writes of the reserved bound only ever raise it, so one that arrives late cannot lower a newer one; only the write of the shutdown lowers it.

The write of a status has the same 5 s limit. If it expires and the database later applies it after a newer status, the row can hold an older status than the process does until the next change of status; the process is always right, and the boot settles any status that says a session runs when it does not.
