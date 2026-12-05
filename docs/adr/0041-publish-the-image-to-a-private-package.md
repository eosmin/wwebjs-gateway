# ADR 0041: CI publishes the image to a private package, and only after reading that it is private

Status: Accepted (2026-12-04)

## Context

Step 11.6 publishes the image of `main` to GitHub's container registry. The repository is public and
licensed as all rights reserved, so the image has to stay private. The documentation of GitHub says both
that a first publish is private and that a package a workflow creates takes the visibility of its
repository, and a public package cannot be made private again.

## Decision

- The owner created the package by hand, saw that it is private and gave the repository the Write role on
  it. No workflow creates it.
- The `publish` job runs only for a push to `main`, after the four required checks, and is the only job
  with `packages: write`. It uses the token of the run, no secret.
- Right before the push, `scripts/check-package-private.ts` reads the visibility of the package. Anything
  but a clear `private` fails the job: another value, a missing package, no permission, no answer. A run on
  a pull request showed that the token of a workflow can read it, which the documentation leaves unclear.
- The job builds from the layer cache of `security-scan`, refuses an image whose layers differ from the
  ones that job started and tried, and scans the image again before it pushes it.
- One tag for each commit, `sha-<commit>`. No tag moves.

## Consequences

- A lost cache, or a package that cannot be read, leaves `main` red and nothing published. Running all the
  jobs again builds both from the same cache.
- The start, browser, compose and egress tries run on the image of `security-scan`, not again on the one
  that is pushed; the two have the same files.
- GitHub keeps only one pending run of `main`: a commit pushed while two others wait is not published.
- Nothing deletes old images, and nothing deploys them (the host is not chosen).
- The check and the push are two requests: a visibility changed between them, by someone who can change
  it, is not seen.

## Alternatives considered

- Letting the first run create the package: it may be born public, and that cannot be undone.
- Passing the image from `security-scan` as an artifact: the artifacts of a public repository can be
  downloaded by others, so the image would be public by another way.
- Pushing from `security-scan`: it runs on pull requests and would need `packages: write` there, and it
  would not wait for the other checks.
- A `latest` tag: running an old run again would move it back.
