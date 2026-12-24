#!/bin/bash
set -o errexit
set -o nounset
set -o pipefail
shopt -s nullglob dotglob

# Uploads built sites to the whatwg-sites Cloudflare R2 bucket, one directory
# per site, named after its host:
#
#   upload.sh [--delete] <directory>...
#
# Needs the AWS CLI and R2 credentials in AWS_ACCESS_KEY_ID,
# AWS_SECRET_ACCESS_KEY and AWS_ENDPOINT_URL (and AWS_SESSION_TOKEN for
# temporary ones): in GitHub Actions, the action in this repository gets them
# and runs this; by hand, an R2 API token works. See README.md.
#
# --delete deletes what isn't in the directory, except commit snapshots and
# review drafts. Those are write-once in R2 (bucket lock rules), so of each,
# only the files that aren't in R2 yet are uploaded: a re-run deploy uploads
# nothing again, and one that failed half-way is completed.

BUCKET="whatwg-sites"
HOST_PATTERN='^([a-z0-9]+(-[a-z0-9]+)*\.)*whatwg\.org$'

fail() {
    echo "upload.sh: $*" >&2
    exit 1
}

DELETE=()
if [[ "${1:-}" == "--delete" ]]; then
    DELETE=(--delete)
    shift
fi
if [[ $# -eq 0 ]]; then
    echo "Usage: upload.sh [--delete] <directory>..." >&2
    exit 1
fi
for VARIABLE in AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_ENDPOINT_URL; do
    if [[ -z "${!VARIABLE:-}" ]]; then
        fail "$VARIABLE isn't set"
    fi
done

# Check everything before uploading anything.
for DIR in "$@"; do
    [[ -d "$DIR" ]] || fail "$DIR isn't a directory"
    HOST=$(basename -- "$DIR")
    [[ "$HOST" =~ $HOST_PATTERN ]] || fail "$DIR isn't named after a whatwg.org host"
    # A symlink is uploaded as a copy of what it points to, so only one to a
    # regular file in its own directory is allowed (the lists.whatwg.org
    # archive has those, for messages with two numbers). Any other could
    # publish anything on the runner, such as /proc/self/environ, which holds
    # the credentials.
    while IFS= read -r -d '' PARENT && IFS= read -r -d '' NAME && IFS= read -r -d '' TARGET; do
        if [[ "$TARGET" == */* || "$TARGET" == "." || "$TARGET" == ".." ||
              -L "$PARENT/$TARGET" || ! -f "$PARENT/$TARGET" ]]; then
            fail "$PARENT/$NAME isn't a symlink to a file in the same directory (it points to $TARGET)"
        fi
    done < <(find "$DIR" -type l -printf '%h\0%f\0%l\0')
    # An empty build would otherwise delete the whole site.
    if [[ ${#DELETE[@]} -gt 0 && -z "$(find "$DIR" -type f -print -quit)" ]]; then
        fail "$DIR has no files, so --delete would delete the whole site"
    fi
done

# The keys under a prefix in the bucket, one per line. A failed listing fails
# the upload: it must never look like "nothing there yet".
existing_keys() {
    local KEYS
    KEYS=$(aws s3api list-objects-v2 --bucket "$BUCKET" --prefix "$1" --query 'Contents[].Key' --output text) ||
        return 1
    if [[ "$KEYS" != "None" ]]; then
        tr '\t' '\n' <<<"$KEYS"
    fi
}

for DIR in "$@"; do
    DIR=$(cd "$DIR" && pwd)
    HOST=$(basename -- "$DIR")
    echo "Uploading $DIR to s3://$BUCKET/$HOST/"
    aws s3 sync --follow-symlinks "${DELETE[@]}" "$DIR/" "s3://$BUCKET/$HOST/" \
        --exclude "commit-snapshots/*" --exclude "review-drafts/*"
    for ENTRY in "$DIR"/commit-snapshots/* "$DIR"/review-drafts/*; do
        RELATIVE=${ENTRY#"$DIR"/}
        if [[ -d "$ENTRY" ]]; then
            PREFIX="$HOST/$RELATIVE/"
        else
            PREFIX="$HOST/$RELATIVE"
        fi
        EXISTING=$(existing_keys "$PREFIX") || fail "couldn't list s3://$BUCKET/$PREFIX"
        UPLOADED=0
        SKIPPED=0
        while IFS= read -r -d '' FILE; do
            KEY="$HOST/${FILE#"$DIR"/}"
            if grep -qxF -- "$KEY" <<<"$EXISTING"; then
                SKIPPED=$((SKIPPED + 1))
            else
                aws s3 cp "$FILE" "s3://$BUCKET/$KEY"
                UPLOADED=$((UPLOADED + 1))
            fi
        done < <(find "$ENTRY" \( -type f -o -type l \) -print0)
        echo "$RELATIVE: uploaded $UPLOADED files, $SKIPPED already in R2"
    done
done
