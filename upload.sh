#!/bin/bash
set -o errexit
set -o nounset
set -o pipefail
shopt -s nullglob dotglob
export LC_ALL=C

# Uploads built sites to the whatwg-sites Cloudflare R2 bucket, one directory
# per site, named after its host:
#
#   upload.sh [--delete] [--dry-run] <directory>...
#
# Needs the AWS CLI, jq and R2 credentials in AWS_ACCESS_KEY_ID,
# AWS_SECRET_ACCESS_KEY and AWS_ENDPOINT_URL (and AWS_SESSION_TOKEN for
# temporary ones): in GitHub Actions, the action in this repository gets them
# and runs this; by hand, an R2 API token works. See README.md.
#
# Only files that are new or changed are uploaded: R2's ETag of an object
# uploaded in one part is its MD5, which is compared with the file's. With
# --delete, what isn't in the directory is deleted, except commit snapshots
# and review drafts. Those are write-once in R2 (bucket lock rules), so of
# them, only the files that aren't in R2 yet are uploaded: a re-run deploy
# uploads nothing again, and one that failed half-way is completed.
#
# --dry-run only lists R2 and prints what would be uploaded and deleted.

BUCKET="whatwg-sites"
HOST_PATTERN='^([a-z0-9]+(-[a-z0-9]+)*\.)*whatwg\.org$'
WRITE_ONCE='^[^/]+/(commit-snapshots|review-drafts)/'

fail() {
    echo "upload.sh: $*" >&2
    exit 1
}

DELETE=false
DRY_RUN=false
while [[ "${1:-}" == --* ]]; do
    case "$1" in
    --delete) DELETE=true ;;
    --dry-run) DRY_RUN=true ;;
    *) break ;;
    esac
    shift
done
if [[ $# -eq 0 || "$1" == --* ]]; then
    echo "Usage: upload.sh [--delete] [--dry-run] <directory>..." >&2
    exit 1
fi
for VARIABLE in AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_ENDPOINT_URL; do
    if [[ -z "${!VARIABLE:-}" ]]; then
        fail "$VARIABLE isn't set"
    fi
done
for COMMAND in aws jq md5sum; do
    command -v "$COMMAND" >/dev/null || fail "$COMMAND isn't installed"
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
    # Keys are compared one per line, and md5sum escapes backslashes.
    BAD=$(find "$DIR" \( -name $'*\n*' -o -name $'*\t*' -o -name '*\\*' \) -print -quit)
    [[ -z "$BAD" ]] || fail "$BAD has a newline, tab or backslash in its name"
    # An empty build would otherwise delete the whole site.
    if [[ "$DELETE" == true && -z "$(find "$DIR" -type f -print -quit)" ]]; then
        fail "$DIR has no files, so --delete would delete the whole site"
    fi
done

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
# Uploading in one part keeps each object's ETag its MD5. R2's limit for one
# part is 5 GiB.
export AWS_CONFIG_FILE="$WORK/config"
cat >"$AWS_CONFIG_FILE" <<'EOF'
[default]
region = auto
s3 =
  multipart_threshold = 4GB
EOF

# Whether a key is a commit snapshot's or review draft's, from stdin to stdout.
write_once() { awk -v re="$WRITE_ONCE" '$0 ~ re'; }
not_write_once() { awk -v re="$WRITE_ONCE" '$0 !~ re'; }

for DIR in "$@"; do
    DIR=$(cd "$DIR" && pwd)
    HOST=$(basename -- "$DIR")
    echo "Uploading $DIR to s3://$BUCKET/$HOST/"

    # "key<tab>md5", sorted, of what R2 has and of the directory. A failed
    # listing fails the upload: it must never look like "nothing there yet".
    aws s3api list-objects-v2 --bucket "$BUCKET" --prefix "$HOST/" --query 'Contents[].[Key, ETag]' \
        --output text >"$WORK/listing" || fail "couldn't list s3://$BUCKET/$HOST/"
    awk -F '\t' '$0 != "None" { gsub(/"/, "", $2); print $1 "\t" $2 }' "$WORK/listing" | sort >"$WORK/remote"
    (cd "$DIR" && find . \( -type f -o -type l \) -print0 | xargs -0 --no-run-if-empty md5sum) |
        awk -v host="$HOST" '{ print host "/" substr($0, 37) "\t" substr($0, 1, 32) }' | sort >"$WORK/local"
    cut -f1 "$WORK/remote" >"$WORK/remote-keys"
    cut -f1 "$WORK/local" >"$WORK/local-keys"

    # New or changed files, and of commit snapshots and review drafts only new
    # ones.
    {
        comm -23 "$WORK/local" "$WORK/remote" | cut -f1 | not_write_once
        comm -23 "$WORK/local-keys" "$WORK/remote-keys" | write_once
    } >"$WORK/upload"
    if [[ "$DRY_RUN" == true ]]; then
        sed 's/^/would upload: /' "$WORK/upload"
    elif [[ -s "$WORK/upload" ]]; then
        # Copies, so that a symlink is uploaded as what it points to.
        rm -rf "$WORK/files"
        mkdir "$WORK/files"
        cut -d/ -f2- "$WORK/upload" | tr '\n' '\0' |
            (cd "$DIR" && xargs -0 cp --dereference --parents --target-directory="$WORK/files")
        aws s3 cp --recursive --no-progress "$WORK/files/" "s3://$BUCKET/$HOST/"
    fi

    # Deleted after uploading, so that nothing is missing in between.
    : >"$WORK/delete"
    if [[ "$DELETE" == true ]]; then
        comm -13 "$WORK/local-keys" "$WORK/remote-keys" | not_write_once >"$WORK/delete"
    fi
    if [[ "$DRY_RUN" == true ]]; then
        sed 's/^/would delete: /' "$WORK/delete"
    else
        split --lines=1000 "$WORK/delete" "$WORK/batch-"
    fi
    for BATCH in "$WORK"/batch-*; do
        jq --raw-input --slurp --compact-output \
            'split("\n") | map(select(. != "")) | {Objects: map({Key: .}), Quiet: true}' "$BATCH" >"$WORK/delete.json"
        aws s3api delete-objects --bucket "$BUCKET" --delete "file://$WORK/delete.json" --output json >"$WORK/deleted" ||
            fail "couldn't delete from s3://$BUCKET/$HOST/"
        if ! jq --exit-status '(.Errors // []) | length == 0' "$WORK/deleted" >/dev/null; then
            fail "couldn't delete from s3://$BUCKET/$HOST/: $(jq --compact-output '.Errors' "$WORK/deleted")"
        fi
        rm "$BATCH"
    done

    UNCHANGED=$(($(wc -l <"$WORK/local") - $(wc -l <"$WORK/upload")))
    echo "$HOST: $(wc -l <"$WORK/upload") uploaded, $(wc -l <"$WORK/delete") deleted," \
        "$UNCHANGED unchanged or already in R2$([[ "$DRY_RUN" == true ]] && echo " (dry run)")"
done
