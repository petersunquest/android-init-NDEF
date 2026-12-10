#!/usr/bin/env bash
echo 'REFUSED: retired; embed only the published POS PWA ZIP via the shell release process' >&2
exit 1

# Sync live Embedded POS OTA zip into POS native shells (bootstrap bundle).
# Source of truth: https://pos.beamio.ca/update.json + matching BeamioPOS-{ver}.zip
#
# Usage: ./scripts/syncEmbeddedPosPwaZipToNativeShells.sh
# Optional: VERSION=0.1.1 (skip live update.json)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
PUBLIC_BASE="${PUBLIC_POS_BASE_URL:-https://pos.beamio.ca}"
UPDATE_URL="${PUBLIC_POS_UPDATE_JSON_URL:-${PUBLIC_BASE}/update.json}"

# Build-time overrides may only point at the production POS host unless explicitly allowed.
check_pos_host() {
	case "$1" in
	https://pos.beamio.ca | https://pos.beamio.ca/*) ;;
	*)
		if [[ "${POS_SYNC_ALLOW_NON_PROD:-}" != "1" ]]; then
			echo "refuse: $2=$1 is not https://pos.beamio.ca (set POS_SYNC_ALLOW_NON_PROD=1 to override)" >&2
			exit 2
		fi
		;;
	esac
}
check_pos_host "$PUBLIC_BASE" PUBLIC_POS_BASE_URL
check_pos_host "$UPDATE_URL" PUBLIC_POS_UPDATE_JSON_URL

IOS_DIR="$REPO_ROOT/src/iOS/softPOS/softPOS"
ANDROID_ASSETS="$REPO_ROOT/src/android/softPOS/app/src/main/assets"

if [[ -n "${VERSION:-}" ]]; then
	VER="$VERSION"
	ZIP_NAME="BeamioPOS-${VER}.zip"
else
	echo "==> Fetch $UPDATE_URL"
	LIVE_JSON="$(curl -fsS "$UPDATE_URL")"
	VER="$(node -e "const j=JSON.parse(process.argv[1]); if(!j.ver) process.exit(2); process.stdout.write(String(j.ver))" "$LIVE_JSON")"
	ZIP_NAME="$(node -e "const j=JSON.parse(process.argv[1]); if(!j.filename) process.exit(2); process.stdout.write(String(j.filename))" "$LIVE_JSON")"
fi

ZIP_URL="${PUBLIC_BASE}/${ZIP_NAME}"
TMP_ZIP="$(mktemp -t BeamioPOS-XXXXXX.zip)"
cleanup() { rm -f "$TMP_ZIP"; }
trap cleanup EXIT

echo "==> Download $ZIP_URL"
curl -fsSL -o "$TMP_ZIP" "$ZIP_URL"
if ! unzip -Z1 "$TMP_ZIP" 2>/dev/null | grep -qx 'index.html'; then
	if ! unzip -l "$TMP_ZIP" | awk '{print $NF}' | grep -qx 'index.html'; then
		echo "Zip missing index.html" >&2
		exit 1
	fi
fi
if ! unzip -Z1 "$TMP_ZIP" 2>/dev/null | grep -qx 'update.json'; then
	if ! unzip -l "$TMP_ZIP" | awk '{print $NF}' | grep -qx 'update.json'; then
		echo "Zip missing update.json" >&2
		exit 1
	fi
fi

INNER_VER="$(unzip -p "$TMP_ZIP" update.json | node -e "let s='';process.stdin.on('data',d=>s+=d);process.stdin.on('end',()=>{const j=JSON.parse(s);process.stdout.write(j.ver||'')})")"
if [[ -n "$INNER_VER" && "$INNER_VER" != "$VER" ]]; then
	echo "WARN: update.json inside zip ver=${INNER_VER} != manifest ver=${VER}" >&2
fi

mkdir -p "$IOS_DIR" "$ANDROID_ASSETS"
cp "$TMP_ZIP" "$IOS_DIR/BeamioPOS.zip"
cp "$TMP_ZIP" "$ANDROID_ASSETS/BeamioPOS.zip"

echo "==> Synced Embedded bootstrap BeamioPOS.zip ver=${VER}"
echo "    iOS:      $IOS_DIR/BeamioPOS.zip"
echo "    Android:  $ANDROID_ASSETS/BeamioPOS.zip"
echo "==> Next: bump native POS app version + archive/upload (App Store / Play)."
