# TTcut v1.4.0

[简体中文](https://github.com/WeiyePlayer/TTcut/blob/v1.4.0/docs/release-notes-v1.4.0.md) | **English**

## Changes

- **Fast processing mode (new, default)**: no manual table calibration. TableNet D2 finds the table and picks one view for the whole video, a dual-view MobileNetV4 model recognizes rallies at 6 fps, and the C5 policy builds the clips. Highlights filter by duration tier (short rally / rally / long rally); switch to standard mode in Settings to filter by bounce count. Windows uses ONNX DirectML / CPU; macOS uses Core ML.
- **Before / after rally time**: fast mode shifts clip boundaries by the configured tiers and by default keeps about 1.3 s after each rally; standard mode now defaults to 2 s after each rally. After changing the settings, Reset edits in custom cutting rebuilds the clips with the new tiers.
- **Android phone over USB** (Windows and macOS): connect a phone with a cable to pick and import videos, and optionally save exported videos to the phone's `Movies/TTcut`. No phone app is needed.
- **TTcut CLI and the Agent page**: agents can drive TTcut through the local CLI to analyze and cut in batches, review each point's score and export with the real scoreboard. The new Agent page installs the SKILL and hosts the review.
- **History versions and draft protection**: reanalyzing a video no longer overwrites a refined draft; History groups versions by video.
- **Cutting workspace**: separate playback and editing tools, shortcut hints and export options, better review and batch layouts in narrow windows, and a new app icon.
- **macOS hardware acceleration** (#140, thanks to lovetian0910): optional VideoToolbox decoding and encoding in Settings, off by default, with automatic software fallback.
- **Fixes**: grey Dolby Vision / HLG exports; exports fall back to a TTcut folder under Movies / Videos when the source folder is not writable; macOS HDR compatible previews no longer block analysis or export; video cards no longer shake during Windows batch cutting.
- Standard mode's BlurBall model, default sampling and rally recognition rules are unchanged.

## Packages

- **Windows x64 v1.4.0**: `TTcut-1.4.0-x64-Setup.exe`, including models, runtimes, native preview and video tools. The fixed self-signed `CN=weiye` certificate and timestamp remain; SmartScreen or Unknown Publisher warnings are possible.
- **macOS 15+ Apple Silicon v1.4.0**: `TTcut-1.4.0-arm64-Setup.dmg` (recommended) and `TTcut-1.4.0-arm64-Setup.zip`. Intel Macs are unsupported.
- macOS is ad-hoc signed, not notarized. If blocked on first launch, allow it in System Settings > Privacy & Security. In-app updates remain disabled; no `latest-mac.yml` is supplied.

## Verification boundaries

- Functional acceptance on both platforms was completed by the author on each host; see `docs/fast-mode-v3-c5-validation.md` and the related PRs.
- Algorithm-accuracy evaluation, actual Premiere import and installation / upgrades are not repeated here. macOS ad-hoc signature checks do not imply Apple notarization.
