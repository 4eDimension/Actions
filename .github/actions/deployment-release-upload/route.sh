#!/usr/bin/env bash
# Route release assets: ≥ MAX_GITHUB_BYTES → private FTP; else GitHub Release via softprops.
set -euo pipefail

LIMIT="${MAX_GITHUB_BYTES:-2147483648}"
case "$LIMIT" in
  ''|*[!0-9]*) LIMIT=2147483648 ;;
esac

FTP_BASE="${FTP_PRIVATE_PATH%/}/"
shopt -s nullglob

github_files=()
ftp_names=()

while IFS= read -r pattern || [ -n "${pattern:-}" ]; do
  pattern="${pattern#"${pattern%%[![:space:]]*}"}"
  pattern="${pattern%"${pattern##*[![:space:]]}"}"
  [ -z "$pattern" ] && continue
  # shellcheck disable=SC2206
  matches=( $pattern )
  if [ ${#matches[@]} -eq 0 ] && [ -e "$pattern" ]; then
    matches=( "$pattern" )
  fi
  for f in "${matches[@]}"; do
    [ -f "$f" ] || continue
    size=$(stat -f%z "$f" 2>/dev/null || stat -c%s "$f")
    base=$(basename "$f")
    mb=$(( size / 1048576 ))
    if [ "$size" -ge "$LIMIT" ]; then
      echo "📦 $base is ${mb} MiB (≥ $(( LIMIT / 1048576 )) MiB) — FTP instead of GitHub Release"
      # No --ftp-pasv: Apple curl rejects it; PASV is already the default.
      curl --ftp-ssl-reqd --retry 3 --retry-all-errors --retry-delay 2 \
        --connect-timeout 30 --max-time 3600 \
        --user "${FTP_PRIVATE_LOGIN}:${FTP_PRIVATE_PASSWORD}" \
        --upload-file "$f" "${FTP_BASE}${base}"
      echo "✅ FTP OK: ${FTP_BASE}${base}"
      ftp_names+=( "$base (${mb} MiB)" )
    else
      echo "⬆️  $base is ${mb} MiB — GitHub Release"
      github_files+=( "$f" )
    fi
  done
done <<< "$FILES_SPEC"

body_for_github="${RELEASE_BODY:-}"
if [ ${#ftp_names[@]} -gt 0 ]; then
  note=$'\n\n### Large assets (private FTP)\n'
  note+=$'GitHub Releases reject assets ≥ 2 GiB. These files were uploaded to the private FTP instead:\n'
  for n in "${ftp_names[@]}"; do
    note+="- \`${n}\`"$'\n'
  done
  if ! printf '%s' "$body_for_github" | grep -q 'Large assets (private FTP)'; then
    body_for_github="${body_for_github}${note}"
  fi

  json_get() {
    local json="$1" key="$2"
    if command -v python3 >/dev/null 2>&1; then
      printf '%s' "$json" | python3 -c 'import json,sys; print(json.load(sys.stdin).get(sys.argv[1]) or "")' "$key"
    elif command -v python >/dev/null 2>&1; then
      printf '%s' "$json" | python -c 'import json,sys; print(json.load(sys.stdin).get(sys.argv[1]) or "")' "$key"
    elif command -v node >/dev/null 2>&1; then
      printf '%s' "$json" | node -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>{const o=JSON.parse(d);const v=o[process.argv[1]];process.stdout.write(v==null?"":String(v))})' "$key"
    else
      echo "Need python3/python/node to update release notes" >&2
      exit 1
    fi
  }
  json_body_payload() {
    local body="$1"
    if command -v python3 >/dev/null 2>&1; then
      printf '%s' "$body" | python3 -c 'import json,sys; print(json.dumps({"body": sys.stdin.read()}))'
    elif command -v python >/dev/null 2>&1; then
      printf '%s' "$body" | python -c 'import json,sys; print(json.dumps({"body": sys.stdin.read()}))'
    elif command -v node >/dev/null 2>&1; then
      BODY="$body" node -e 'console.log(JSON.stringify({body: process.env.BODY}))'
    else
      echo "Need python3/python/node to update release notes" >&2
      exit 1
    fi
  }

  api="https://api.github.com/repos/${GITHUB_REPOSITORY}/releases/tags/${TAG_NAME}"
  release_json=$(curl -fsSL -H "Authorization: Bearer ${GITHUB_TOKEN}" \
    -H "Accept: application/vnd.github+json" \
    -H "X-GitHub-Api-Version: 2022-11-28" \
    "$api")
  release_id=$(json_get "$release_json" id)
  current_body=$(json_get "$release_json" body)
  if printf '%s' "$current_body" | grep -q 'Large assets (private FTP)'; then
    echo "ℹ️ Release notes already mention FTP large assets"
  else
    if [ -n "${RELEASE_BODY:-}" ]; then
      patch_body="$body_for_github"
    else
      patch_body="${current_body}${note}"
      body_for_github="$patch_body"
    fi
    payload=$(json_body_payload "$patch_body")
    curl -fsSL -X PATCH \
      -H "Authorization: Bearer ${GITHUB_TOKEN}" \
      -H "Accept: application/vnd.github+json" \
      -H "X-GitHub-Api-Version: 2022-11-28" \
      -H "Content-Type: application/json" \
      -d "$payload" \
      "https://api.github.com/repos/${GITHUB_REPOSITORY}/releases/${release_id}" \
      >/dev/null
    echo "✅ Release notes updated with FTP pointers"
  fi
else
  echo "ℹ️ No oversized assets — nothing sent to FTP"
fi

{
  echo "has_github_files=$([ ${#github_files[@]} -gt 0 ] && echo true || echo false)"
  echo "ftp_count=${#ftp_names[@]}"
  echo "github_files<<EOF"
  if [ ${#github_files[@]} -gt 0 ]; then
    printf '%s\n' "${github_files[@]}"
  fi
  echo "EOF"
  echo "ftp_files<<EOF"
  if [ ${#ftp_names[@]} -gt 0 ]; then
    printf '%s\n' "${ftp_names[@]}"
  fi
  echo "EOF"
  echo "body_for_github<<EOF"
  printf '%s' "$body_for_github"
  echo ""
  echo "EOF"
} >> "$GITHUB_OUTPUT"
