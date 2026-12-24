#!/usr/bin/env bash
# Print the app version.
#
# The version is based on an explicit number or a release tag, plus the number
# of commits since that base was set. The raw commit count is NOT used as the
# version: a rewritten, squashed or shallow history can have fewer commits than
# the installed version, and then the same version ships again.
#
# Base, in order:
#   1. THEDOREY_VERSION, when set (must be X.Y.Z). Used as-is.
#   2. The highest release tag vX.Y.Z on the history of HEAD, when that tag is
#      newer than the VERSION file. Commits from that tag to HEAD are added to
#      its patch number, so the tag's own commit gets exactly the tagged version.
#   3. The VERSION file at the repo root (X.Y.Z). Commits since the commit that
#      last changed VERSION are added to its patch number. Uncommitted edits to
#      VERSION, a missing commit (shallow clone) or no git at all add 0.
#
# Prints only X.Y.Z on stdout; problems go to stderr.
set -euo pipefail
cd "$(dirname "$0")/.."

is_version() {
    printf '%s' "$1" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$'
}

# True when X.Y.Z $1 is newer than X.Y.Z $2. Pure shell: macOS has no sort -V.
version_gt() {
    local a1 a2 a3 b1 b2 b3
    IFS='.' read -r a1 a2 a3 <<< "$1"
    IFS='.' read -r b1 b2 b3 <<< "$2"
    if [ "$((10#$a1))" -ne "$((10#$b1))" ]; then
        [ "$((10#$a1))" -gt "$((10#$b1))" ]
        return
    fi
    if [ "$((10#$a2))" -ne "$((10#$b2))" ]; then
        [ "$((10#$a2))" -gt "$((10#$b2))" ]
        return
    fi
    [ "$((10#$a3))" -gt "$((10#$b3))" ]
}

if [ -n "${THEDOREY_VERSION:-}" ]; then
    if ! is_version "$THEDOREY_VERSION"; then
        echo "THEDOREY_VERSION='${THEDOREY_VERSION}' is not X.Y.Z" >&2
        exit 1
    fi
    printf '%s\n' "$THEDOREY_VERSION"
    exit 0
fi

FILE_BASE=""
if [ -f VERSION ]; then
    FILE_BASE="$(tr -d ' \t\r\n' < VERSION)"
fi
if [ -n "$FILE_BASE" ] && ! is_version "$FILE_BASE"; then
    echo "VERSION='${FILE_BASE}' is not X.Y.Z" >&2
    exit 1
fi

HAS_GIT=0
if command -v git >/dev/null 2>&1 && git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    HAS_GIT=1
fi
HEAD_SHA=""
if [ "$HAS_GIT" = 1 ]; then
    HEAD_SHA="$(git rev-parse HEAD 2>/dev/null || true)"
fi

TAG_BASE=""
TAG_REF=""
if [ "$HAS_GIT" = 1 ] && [ -n "$HEAD_SHA" ]; then
    TAG_REF="$(git tag --merged HEAD --list 'v[0-9]*' 2>/dev/null | sort -V | tail -n 1 || true)"
    if [ -n "$TAG_REF" ]; then
        candidate="${TAG_REF#v}"
        if is_version "$candidate"; then
            TAG_BASE="$candidate"
        fi
    fi
fi

choose_tag=0
if [ -n "$TAG_BASE" ]; then
    if [ -z "$FILE_BASE" ]; then
        choose_tag=1
    elif version_gt "$TAG_BASE" "$FILE_BASE" || [ "$TAG_BASE" = "$FILE_BASE" ]; then
        choose_tag=1
    fi
fi

if [ "$choose_tag" = 1 ]; then
    BASE="$TAG_BASE"
    OFFSET="$(git rev-list --count "${TAG_REF}..HEAD" 2>/dev/null || echo 0)"
    SOURCE="tag ${TAG_REF}"
else
    BASE="$FILE_BASE"
    OFFSET=0
    SOURCE="VERSION"
    if [ -n "$BASE" ] && [ "$HAS_GIT" = 1 ] && [ -n "$HEAD_SHA" ]; then
        COMMITTED="$(git show "HEAD:VERSION" 2>/dev/null | tr -d ' \t\r\n' || true)"
        if [ "$COMMITTED" = "$BASE" ]; then
            BASE_REF="$(git log -1 --format=%H -- VERSION 2>/dev/null || true)"
        else
            # The file has uncommitted changes (or is new): the base starts here.
            BASE_REF="$HEAD_SHA"
        fi
        if [ -n "$BASE_REF" ]; then
            OFFSET="$(git rev-list --count "${BASE_REF}..HEAD" 2>/dev/null || echo 0)"
        fi
    fi
fi

if [ -z "$BASE" ]; then
    echo "no VERSION file and no vX.Y.Z release tag: cannot compute the app version" >&2
    exit 1
fi
case "$OFFSET" in ''|*[!0-9]*) OFFSET=0 ;; esac

PREFIX="${BASE%.*}"
PATCH="${BASE##*.}"
NEXT="${PREFIX}.$((10#$PATCH + OFFSET))"
echo "app-version: ${NEXT} (${SOURCE}, ${OFFSET} commit(s) since base)" >&2
printf '%s\n' "$NEXT"
