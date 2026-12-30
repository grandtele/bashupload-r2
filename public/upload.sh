#!/usr/bin/env bash
# Usage: bash upload.sh https://your-server.example /path/to/file
# Optional environment variables: BASHUPLOAD_PASSWORD, BASHUPLOAD_EXPIRATION.
set -euo pipefail

if [[ $# != 2 || ! -f $2 || ! -r $2 ]]; then
    echo 'Usage: bash upload.sh SERVER_URL FILE' >&2
    exit 2
fi
server=${1%/}
file=$2
size=$(wc -c < "$file" | tr -d '[:space:]')
headers=(-H "Accept: text/plain")
if [[ -n ${BASHUPLOAD_PASSWORD:-} ]]; then
    headers+=(-H "Authorization: $BASHUPLOAD_PASSWORD")
fi
if [[ -n ${BASHUPLOAD_EXPIRATION:-} ]]; then
    headers+=(-H "X-Expiration-Seconds: $BASHUPLOAD_EXPIRATION")
fi

# Keep a single part on disk so curl can send Content-Length and retry a PUT.
tmp=$(mktemp -d)
token=''
cleanup() {
    if [[ -n $token ]]; then
        curl -fsS --max-time 10 "${headers[@]}" -X DELETE "$server/api/multipart" >/dev/null || true
    fi
    rm -rf -- "$tmp"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

if (( size == 0 )); then
    curl -fsS "${headers[@]}" -T "$file" "$server/"
    exit 0
fi

curl -fsS "${headers[@]}" -X POST -H "X-Upload-Size: $size" \
    -H 'Content-Type: application/octet-stream' "$server/api/multipart" -o "$tmp/start"
read -r id bytes < "$tmp/start" || { echo 'Server does not support multipart uploads.' >&2; exit 1; }
if [[ ! $id =~ ^[0-9a-f]{32}$ || ! $bytes =~ ^[1-9][0-9]{0,7}$ ]]; then
    echo 'Invalid upload session. Check the server URL and version.' >&2
    exit 1
fi
headers+=(-H "X-Upload-Token: $id")
token=$id
parts=$(( (size + bytes - 1) / bytes ))
for (( i=1; i<=parts; i++ )); do
    printf 'Uploading part %d of %d\n' "$i" "$parts" >&2
    dd if="$file" of="$tmp/part" bs="$bytes" skip="$((i - 1))" count=1 2>"$tmp/dd.log" || { cat "$tmp/dd.log" >&2; exit 1; }
    curl -fsS --retry 2 "${headers[@]}" -T "$tmp/part" "$server/api/multipart/$i" -o "$tmp/tag"
    cat "$tmp/tag" >> "$tmp/tags"
done
curl -fsS "${headers[@]}" --data-binary "@$tmp/tags" "$server/api/multipart/complete"
token=''
