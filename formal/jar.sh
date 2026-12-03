# Sourced by check.sh and variants.sh. Leaves $jar set to a tla2tools.jar whose SHA-256 is the pinned one,
# fetching it first when the cache has none. Every run checks the digest, so a jar that is not the one
# the models were checked with stops the run. TLA2TOOLS names another jar, which is checked the same way.
#
# The pin is v1.7.4, the latest full release. The v1.8.0 pre-release is rebuilt in place every few days,
# so a digest pinned on it breaks a fresh machine, such as a CI runner, each time its asset changes.
# To move to a newer full release, check that the models and the variants still pass on it, then pin the
# digest of its jar (shasum -a 256 tla2tools.jar).
version=1.7.4
sha256=936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88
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
