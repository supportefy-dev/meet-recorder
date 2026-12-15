#!/usr/bin/env bash
# Builds the Chrome Web Store package from the committed tree:
#   tools/release/package.sh [git-ref] [out-dir]
# Prints the path of meet-recorder-<version>-webstore.zip. Only the files the extension loads go
# in; tests, tools, docs and store artwork stay out, and the manifest "key" is removed. Fails if a page references a missing file or
# manifest.json and package.json disagree on the version.
set -euo pipefail

ref="${1:-HEAD}"
out="${2:-.}"
root="$(git rev-parse --show-toplevel)"
cd "$root"

files=(manifest.json service-worker.js theme.css
  popup.html popup.css popup.js
  options.html options.css options.js
  mic-permission.html mic-permission.css mic-permission.js
  offscreen.html offscreen.js
  icons vendor lib)
# Files added by later releases (AI notes) are packed when the ref has them.
for optional in options-ai.js notes.html notes.css notes.js captions-content.js; do
  if git cat-file -e "$ref:$optional" 2>/dev/null; then files+=("$optional"); fi
done

version="$(git show "$ref:manifest.json" | sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' | head -1)"
package_version="$(git show "$ref:package.json" | sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' | head -1)"
if [ -z "$version" ] || [ "$version" != "$package_version" ]; then
  echo "Version mismatch: manifest.json '$version', package.json '$package_version'" >&2
  exit 1
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
git archive "$ref" "${files[@]}" | tar -x -C "$work"

# The store assigns the extension ID itself and refuses a package whose manifest has a "key".
# The key stays in the repository so unpacked builds keep the store's ID.
node -e '
  const fs = require("fs");
  const file = process.argv[1];
  const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
  delete manifest.key;
  fs.writeFileSync(file, JSON.stringify(manifest, null, 2) + "\n");
' "$work/manifest.json"

missing=0
for page in "$work"/*.html; do
  for path in $(grep -ho 'src="[^"]*"\|href="[^"]*\.css"' "$page" | sed 's/.*="//;s/"$//' | grep -v '^https\?:'); do
    if [ ! -f "$work/$path" ]; then echo "Missing file referenced by $(basename "$page"): $path" >&2; missing=1; fi
  done
done
[ "$missing" -eq 0 ] || exit 1

mkdir -p "$out"
zip_path="$(cd "$out" && pwd)/meet-recorder-$version-webstore.zip"
rm -f "$zip_path"
(cd "$work" && zip -qr -X "$zip_path" .)
echo "$zip_path"
