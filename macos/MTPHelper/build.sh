#!/bin/sh
# Builds the macOS MTP helper (arm64, macOS 15+).
#   LIBMTP_PREFIX / LIBUSB_PREFIX: where libmtp and libusb are installed. Shipping builds point both
#   at macos/Vendor/native, built by macos/scripts/build_native_dependencies.py with
#   patches/libmtp-1.1.23-ttcut-android.patch; upstream libmtp resets Android phones to
#   charge-only whenever a session closes. The patch's fast folder listing is linked weakly, so
#   an unpatched libmtp still works with per-file listing. stage-macos-runtime.py stages and signs it.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
out="${1:-$here/build}"
mkdir -p "$out"
mtp="${LIBMTP_PREFIX:-$(brew --prefix libmtp)}"
usb="${LIBUSB_PREFIX:-$(brew --prefix libusb)}"
clang -arch arm64 -mmacosx-version-min=15.0 -O2 -Wall -Wextra -Werror -std=c11 -D_DARWIN_C_SOURCE \
  -I"$mtp/include" -I"$usb/include/libusb-1.0" \
  "$here/ttcut-mtp-helper.c" \
  -L"$mtp/lib" -L"$usb/lib" -lmtp -lusb-1.0 -Wl,-rpath,"$mtp/lib" \
  -Wl,-U,_LIBMTP_TTcut_Get_Files_And_Folders_Fast \
  -o "$out/ttcut-mtp-helper"
echo "$out/ttcut-mtp-helper"
