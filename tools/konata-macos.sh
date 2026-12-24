#!/bin/bash
# Local, side-by-side build. Keep the upstream app and its data untouched.
set -euo pipefail
cd "$(dirname "$0")/.."
base="${1:-/Applications/codexhost.app}/Contents"
export PATH="$base/Resources/runtime:$PATH"
version=$(node -p 'require("./package.json").version')
native=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$base/Info.plist")
if [[ $native != "$version" || $(uname -m) != arm64 ]]; then
  echo "Need a matching macOS arm64 codexhost.app ($version) for the native shell." >&2
  exit 1
fi
mkdir -p build
js="$PWD/build/konata-js"
if [[ ${2:-} != --reuse-js ]]; then
  node scripts/release/build-shared-js.mjs --output "$js" --targets macos-arm64
fi
dest=$(mktemp -d "$PWD/build/konata.XXXXXXXX")/"CodexHost Konata.app"
mkdir -p "$dest/Contents/Resources" "$dest/Contents/MacOS"
cd "$dest/Contents"
cp "$base/Info.plist" "$base/PkgInfo" .
cp "$base/MacOS/codexhost" MacOS/
cp -R "$base/Helpers" .
cp -R "$base/Resources/runtime" "$base/Resources/codexhost.icns" Resources/
# Local builds are rebuilt from source and never install upstream updates.
mkdir -p Resources/libexec
cp "$base/Resources/libexec/codexhost-shim" Resources/libexec/
cd - >/dev/null
node --input-type=module - "$js" "$dest/Contents/Resources" "$version" <<'JS'
import { stageSharedJs } from "./scripts/release/shared-js.mjs";
import { releaseTarget } from "./scripts/release/targets.mjs";
await stageSharedJs({
  sharedJsRoot: process.argv[2], destinationRoot: process.argv[3],
  target: releaseTarget("macos-arm64"), distribution: "installer", version: process.argv[4]
});
JS
cd "$dest/Contents"
shell="Helpers/CodexHost.app"
for bundle in . "$shell/Contents"; do
  id="local.konata.codexhost"
  if [[ "$bundle" != . ]]; then id="$id.shell"; fi
  plutil -replace CFBundleIdentifier -string "$id" "$bundle/Info.plist"
  plutil -replace CFBundleName -string "CodexHost Konata" "$bundle/Info.plist"
  plutil -replace CFBundleDisplayName -string "CodexHost Konata" "$bundle/Info.plist"
done
# LaunchServices invokes this entry, while child CLI commands still use the real launcher.
plutil -replace CFBundleExecutable -string "Konata" Info.plist
/usr/bin/clang -Os -x c -o MacOS/Konata - <<'C'
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>
#include <libgen.h>
#include <mach-o/dyld.h>
int main(void) {
  char self[PATH_MAX], launcher[PATH_MAX], data[PATH_MAX];
  uint32_t n = sizeof self;
  const char *home = getenv("HOME");
  if (!home || *home != '/' || _NSGetExecutablePath(self, &n) != 0) return 1;
  if (snprintf(launcher, sizeof launcher, "%s/codexhost", dirname(self)) >= PATH_MAX ||
      snprintf(data, sizeof data, "%s/.codexhost-konata", home) >= PATH_MAX ||
      setenv("CODEXHOST_DATA_DIR", data, 1) != 0) return 1;
  unsetenv("CODEXHOST_DESKTOP_SHELL_PATH");
  unsetenv("CODEXHOST_RUNTIME_ENDPOINT");
  unsetenv("CODEXHOST_RUNTIME_TOKEN");
  execl(launcher, launcher, "app", (char *)0);
  perror("CodexHost Konata");
  return 1;
}
C
codesign --force -s - MacOS/codexhost
codesign --force -s - "$shell"
codesign --force -s - "$dest"
codesign --verify --deep --strict "$dest"
echo "$dest"
