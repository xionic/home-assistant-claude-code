#!/usr/bin/env bash
#
# Cut a release without ever offering users a version that has no image.
#
#   tools/release.sh 1.20.0
#
# Home Assistant offers an update the moment master's config.yaml names a new
# version, so the bump must not reach master until that version is published.
# This script makes the release commit (CHANGELOG "## Unreleased" renamed to the
# version, config.yaml bumped) and pushes it to release/<version>, never to
# master. CI then tests that branch, publishes the image, and only after the
# publish succeeds fast-forwards master to it (the `promote` job in
# .github/workflows/build.yml). If anything fails, master and users are
# untouched. A test failure publishes nothing, so fix it on master and run this
# again with the same version; once a version is published it can't be reused.
#
# The commit is built in a throwaway worktree from HEAD, so only committed work
# is released. Uncommitted changes in this checkout (another session's, say)
# are neither released nor disturbed. Commits on local master that aren't
# pushed yet go out with it, and are tested on the release branch first.
#
# It lives outside claude-code-ui/ so that editing it doesn't trigger CI.
#
set -euo pipefail

VERSION="${1:-}"
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "Usage: tools/release.sh <x.y.z>" >&2; exit 2; }

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO"
BRANCH="release/$VERSION"
CHANGELOG=claude-code-ui/CHANGELOG.md
CONFIG=claude-code-ui/config.yaml

die() { echo "Error: $*" >&2; exit 1; }

[ "$(git symbolic-ref --short HEAD 2>/dev/null)" = master ] || die "run it on master"
git fetch -q origin
git merge-base --is-ancestor origin/master HEAD \
    || die "origin/master has commits this checkout doesn't; pull (or merge) first"

CURRENT=$(grep '^version:' "$CONFIG" | head -1 | cut -d'"' -f2)
[ "$CURRENT" != "$VERSION" ] || die "config.yaml is already at $VERSION"
head -1 "$CHANGELOG" | grep -qx '## Unreleased' || die "$CHANGELOG doesn't start with '## Unreleased'"
! grep -qx "## $VERSION" "$CHANGELOG" || die "$CHANGELOG already has a $VERSION section"
sed -n '2p' "$CHANGELOG" | grep -q '^- ' || die "nothing under '## Unreleased' to release"

WT=$(mktemp -d)
cleanup() { git worktree remove --force "$WT" 2>/dev/null || rm -rf "$WT"; }
trap cleanup EXIT
git worktree add -q --detach "$WT" HEAD

sed -i '1s/^## Unreleased$/## '"$VERSION"'/' "$WT/$CHANGELOG"
sed -i 's/^version: "'"$CURRENT"'"$/version: "'"$VERSION"'"/' "$WT/$CONFIG"
grep -qx "version: \"$VERSION\"" "$WT/$CONFIG" || die "couldn't bump the version in config.yaml"

git -C "$WT" commit -q -m "Release $VERSION" -- "$CHANGELOG" "$CONFIG"
# --force: a re-run after a failed release replaces the old release commit.
git -C "$WT" push -q --force origin "HEAD:refs/heads/$BRANCH"

cat <<DONE
Pushed $BRANCH. CI now tests it, publishes $VERSION and then moves master to it;
users are offered the update only at that last step.

  Watch it:   prsecret github -- gh run list --repo xionic/home-assistant-claude-code --branch $BRANCH
  Afterwards: git pull --ff-only     (brings the release commit into this checkout)

If the tests fail, master is unchanged: fix it on master and run this again.
If only the last step fails (master moved on meanwhile), $VERSION is published
but not offered: release a new version rather than re-running this one.
DONE
