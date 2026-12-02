# Sourced by check.sh and variants.sh. Leaves $jar set to a tla2tools.jar whose SHA-256 is the pinned one,
# fetching it first when the cache has none. Every run checks the digest, so a jar that is not the one
# the models were checked with stops the run. TLA2TOOLS names another jar, which is checked the same way.
#
# v1.8.0 is a pre-release on GitHub, and its maintainers have replaced the asset in place: the jar built
# on 2026-11-06 was gone by 2026-11-27, when the tag was re-published with a jar built that day, and that
# one was replaced again on 2026-12-01. A fresh machine, such as a CI runner, then fails here until the
# pin moves. To move to a newer jar, check that the models still pass, then pin the digest GitHub shows:
#   gh api repos/tlaplus/tlaplus/releases/tags/v1.8.0 --jq '.assets[] | select(.name == "tla2tools.jar") | .digest'
version=1.8.0
sha256=71c10e61d3ffe3b55549a9915142f5e2da106449d83119ee5418524ac719aae7
jar="${TLA2TOOLS:-$HOME/.cache/tla2tools/v$version/tla2tools.jar}"

digest() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  else
    shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

if [ ! -f "$jar" ]; then
  mkdir -p "$(dirname "$jar")"
  download=$(mktemp)
  curl -fsSL -o "$download" "https://github.com/tlaplus/tlaplus/releases/download/v$version/tla2tools.jar"
  if [ "$(digest "$download")" != "$sha256" ]; then
    echo "formal: the tla2tools.jar published for v$version has SHA-256 $(digest "$download"), not the pinned $sha256." >&2
    echo "formal: the release asset changed. See the note at the top of formal/jar.sh before pinning another." >&2
    rm -f "$download"
    exit 1
  fi
  mv "$download" "$jar"
fi

actual=$(digest "$jar")
if [ "$actual" != "$sha256" ]; then
  echo "formal: $jar has SHA-256 $actual, not the pinned $sha256." >&2
  echo "formal: delete it to download the pinned jar again, or see the note at the top of formal/jar.sh." >&2
  exit 1
fi
