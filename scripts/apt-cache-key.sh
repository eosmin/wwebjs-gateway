#!/usr/bin/env bash
# Prints the key CI builds the image with (build argument APT_CACHE_BUST), so that a fix published by
# Debian reaches the image when it is published, not when the week ends.
#
# CI keeps the layers of the build (type=gha) for as long as the text of a RUN and its arguments do not
# change, and the RUN that installs the packages never changes: the key is what changes. It is
# <day>-<digest of the three InRelease files of the Debian the base image is>. Those files list the
# hash of every package list of the archive, so the digest moves exactly when the archive does, and a
# fix of Chromium (security archive) gives a new key within the hour. The day bounds what the digest
# cannot see: a mirror that answers with a list older than its InRelease is built into the layer under
# the new key, and the next day rebuilds it.
#
# A key that cannot be computed (the archive does not answer) is one nobody has built with, so the
# layer is rebuilt and the log says why. A Dockerfile that names no Debian is an error: a key made from
# the wrong archive would be worse than none.
#
# APT_MIRROR points the script at another server; the tests of the key use it.
set -euo pipefail

mirror="${APT_MIRROR:-https://deb.debian.org}"
dockerfile="${1:-Dockerfile}"

# The base image is node:<version>-<codename>-slim, pinned by digest
codename="$(sed -n 's/^FROM node:[^ @]*-\([a-z]*\)-slim@.*/\1/p' "$dockerfile" | head -n 1)"
if [ -z "$codename" ]; then
  echo "no Debian release in the FROM line of $dockerfile (expected node:<version>-<release>-slim)" >&2
  exit 1
fi

day="$(date -u +%F)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

fetched=true
n=0
# The suites the sources of the base image list, in this order
for path in "debian/dists/$codename" "debian/dists/$codename-updates" "debian-security/dists/$codename-security"; do
  n=$((n + 1))
  # An answer that is not a release file (an empty body, an error page) counts as no answer
  if ! curl --fail --silent --show-error --location --max-time 30 --retry 3 \
    --output "$work/$n" "$mirror/$path/InRelease" || ! grep -q '^Suite:' "$work/$n"; then
    fetched=false
  fi
done

if [ "$fetched" = true ]; then
  digest="$(cat "$work/1" "$work/2" "$work/3" | shasum -a 256 | cut -c1-12)"
  echo "$day-$digest"
else
  echo "::warning::the Debian archive did not answer, so the apt layer of the image is rebuilt" >&2
  echo "$day-unknown-$(date -u +%s)-$$"
fi
