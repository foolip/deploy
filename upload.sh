#!/bin/bash
set -o errexit
set -o nounset
set -o pipefail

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
# review drafts, which are write-once in R2 (bucket lock rules): each of those
# is uploaded only if it isn't there yet, e.g. when a deploy is re-run.

BUCKET="s3://whatwg-sites"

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
        echo "$VARIABLE isn't set" >&2
        exit 1
    fi
done

for DIR in "$@"; do
    DIR=${DIR%/}
    HOST=$(basename "$DIR")
    DEST="$BUCKET/$HOST"
    echo "Uploading $DIR to $DEST/"
    aws s3 sync "${DELETE[@]}" "$DIR/" "$DEST/" \
        --exclude "commit-snapshots/*" --exclude "review-drafts/*"
    for ENTRY in "$DIR"/commit-snapshots/* "$DIR"/review-drafts/*; do
        [[ -e "$ENTRY" ]] || continue
        KEY=${ENTRY#"$DIR"/}
        [[ -d "$ENTRY" ]] && KEY="$KEY/"
        if [[ -n "$(aws s3 ls "$DEST/$KEY" || true)" ]]; then
            echo "$KEY is already in R2, skipping"
        elif [[ -d "$ENTRY" ]]; then
            aws s3 sync "$ENTRY/" "$DEST/$KEY"
        else
            aws s3 cp "$ENTRY" "$DEST/$KEY"
        fi
    done
done
