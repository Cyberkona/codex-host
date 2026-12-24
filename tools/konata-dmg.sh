#!/bin/bash
# Personal installer for the signed bundle built by tools/konata-macos.sh.
set -euo pipefail
umask 077
unset CDPATH

fail() {
  printf '%s\n' "$*" >&2
  exit 1
}

[[ $# == 2 ]] || fail "Usage: $0 'CodexHost Konata.app' output.dmg"
[[ $1 == *.app && -d $1 && $2 == *.dmg ]] || fail "Expected an existing .app and a .dmg destination."
app=$(cd -P -- "$1" && pwd -P)
parent=$(cd -P -- "$(/usr/bin/dirname -- "$2")" && pwd -P)
out="$parent/${2##*/}"
[[ ! -e $out && ! -L $out ]] || fail "Destination already exists: $out"
[[ $parent != "$app" && $parent != "$app/"* ]] || fail "Choose an output directory outside the source bundle."

install="$HOME/Applications"
[[ $HOME == /* && -d $install && ! -L $install ]] || fail "Expected a personal Applications directory at $install."
personal=$(cd -P -- "$install" && pwd -P)
for path in "$personal" "$parent"; do
  case "$path/" in
    /Applications/*|/System/Volumes/Data/Applications/*) fail "Avoid the system Applications directory." ;;
  esac
done

plist="$app/Contents/Info.plist"
[[ $(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$plist") == local.konata.codexhost &&
   $(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$plist") == Konata ]] ||
  fail "Expected a local CodexHost Konata build."
/usr/bin/codesign --verify --deep --strict "$app"

work=$(/usr/bin/mktemp -d "$parent/.konata-dmg.XXXXXXXX")
trap '/bin/rm -rf "$work"' EXIT
# File Provider folders can add Finder metadata to bundles during staging.
stage=$(/usr/bin/mktemp -d "${TMPDIR:-/tmp}/konata-stage.XXXXXXXX")
trap '/bin/rm -rf "$stage" "$work"' EXIT
image="$work/konata.dmg"
/usr/bin/ditto --norsrc --noextattr --noqtn "$app" "$stage/CodexHost Konata.app"
/usr/bin/codesign --verify --deep --strict "$stage/CodexHost Konata.app"
/bin/ln -s "$install" "$stage/拖到这里安装（个人应用程序）"

/usr/bin/hdiutil create -volname 'CodexHost Konata' -srcfolder "$stage" \
  -fs HFS+ -format UDZO -imagekey zlib-level=9 "$image"
/usr/bin/hdiutil verify "$image"

# Publish the verified image on the same filesystem without replacing an existing file.
/bin/ln -h "$image" "$out"
printf '%s\n' "$out"
