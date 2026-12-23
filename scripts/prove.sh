#!/usr/bin/env bash
# Check the Lean proofs in formal/ on Linux (the WSL lab): `bash scripts/prove.sh`.
# Needs elan (https://github.com/leanprover/elan), which reads the version from formal/lean-toolchain.
# Builds a copy, so no .lake directory is written through the slow Windows mount or into the tree.
set -euo pipefail
export PATH="$HOME/.elan/bin:$PATH"
copy=${FORMAL_BUILD_DIR:-$HOME/.cache/apim-formal}
mkdir -p "$copy"
cd "$(dirname "$0")/../formal"
# Sources that are gone here have to go there too, or a deleted proof would still be checked.
find "$copy" -name '*.lean' -not -path '*/.lake/*' -delete
tar --exclude=.lake -cf - . | tar -xf - -C "$copy"
cd "$copy"
if grep -rnE '\bsorry\b|^axiom ' --include='*.lean' --exclude-dir=.lake .; then
  echo "an unproved statement" >&2; exit 1
fi
lake build
