# Electron macOS build

The Mac application uses the existing Electron UI. Native analysis and media helpers are built with Swift Package Manager; there is no second SwiftUI application or Sparkle runtime.

BlurBall defaults to FP16 with CPU/Neural Engine, four asynchronous predictions and four prefetched windows, including both full and two-stage analysis. Postprocessing consumes predictions in frame order. TableNet D2 is FP32 CPU. Existing FP32 Core ML history stays readable. See [acceptance and measured limits](../docs/performance/macos-fp16-adoption-2026-09-05.md).

When upgrading existing local FP32 assets, regenerate and compile BlurBall before staging:

```sh
macos/.venv/bin/python macos/scripts/convert_models.py BlurBall
xcrun coremlcompiler compile macos/Resources/Models/BlurBall.mlpackage macos/Resources/Models/compiled
```

Fast processing mode first runs TableNet D2 (`TableNetD2.mlmodelc`, FP32 CPU) on twelve samples to choose, once per video, the centre 4:3 view or the aspect-fit full frame ([design](../docs/fast-mode-v3-c5.md)). It then scores 6 Hz frames with the matching FP16 CPU/Neural Engine conversion of the dual-view MobileNetV4-Conv-Medium Step 1250 EMA checkpoint (`resources/models/mobilenetv4_dual1250_selected.pt`): `MobileNetV4Dual4x3.mlmodelc` (340x255) or `MobileNetV4DualFull.mlmodelc` (448x252). Balanced Viterbi + C5 uses the decoder policy JSON staged under `Policies/`. Standard-mode automatic calibration uses the same D2 model and takes the median of mutually consistent frames.

```sh
for name in TableNetD2 MobileNetV4Dual4x3 MobileNetV4DualFull; do
  macos/.venv/bin/python macos/scripts/convert_models.py $name
  xcrun coremlcompiler compile macos/Resources/Models/$name.mlpackage macos/Resources/Models/compiled
done
```

Staging rejects a compiled BlurBall or rally model without FP16 computation, a TableNet D2 model that is not FP32, or a model bound to another checkpoint. Conversion uses separate tolerances (`atol=0.005`, `rtol=0.01` for BlurBall; probability max-abs `0.02` for the rally models; `1e-3` absolute plus relative for D2 outputs); it is a numerical screening check, not a guarantee of unchanged rally boundaries. `macos/scripts/verify_mobilenet_coreml.py --view center_4x3|full_frame` compares Core ML with ONNX CPU FP32 on real videos through the decoder. `macos/scripts/make_tablenet_d2_parity_fixture.py` freezes D2 raw outputs that the Swift decoder must reproduce within 1e-3 px. The native sampled reader reproduces the Python FFmpeg chain for both views byte for byte (`MobileNetSamplingTests`).

```sh
npm run build:native:mac
npm run start:mac
npm run package:mac
npm run make:mac
```

Run on an Apple Silicon Mac with Xcode command-line tools, the repository's existing Node dependencies, `macos/Vendor/native`, and the compiled BlurBall, TableNetD2 and dual rally models. `macos/scripts/bootstrap.py`, native dependency/model preparation scripts and their lock files remain the reproducible asset preparation route; Python is a development dependency only. `stage-macos-runtime.py` builds both helpers, stages only their media libraries/models, rewrites install names, checks arm64, signs helpers and writes an integrity manifest. Runtime binaries are separate from ASAR and Electron's own media libraries.

Forge packages the application. `make-macos.mjs` signs the assembled Electron app and invokes the existing electron-builder v26 with a separate Mac configuration and publishing disabled. Output is `out/TTcut-darwin-arm64/TTcut.app`, `TTcut-${version}-arm64-Setup.dmg`, and `TTcut-${version}-arm64-Setup.zip` under `out/make/macos/arm64/`. The release manifest excludes updater metadata because macOS in-app updates are disabled. `--skip-native` reuses a staged runtime; use only when native source/assets have not changed. `--app-only` omits DMG/ZIP generation.

```sh
npm run typecheck
npm run test:mac
npm run test:native:mac
macos/.venv/bin/python macos/scripts/convert_models.py all --verify-only
npm run verify:mac
npm run verify:mac:ui
python3 scripts/verify-macos-bundle.py out/TTcut-darwin-arm64/TTcut.app
python3 scripts/verify-macos-delivery.py
```

The Electron verifier generates synthetic media, uses the built application and real Core ML/media helpers, and writes isolated user data, screenshots and results under `output/electron-macos/run-*`. It also uses explicitly labeled controlled nonempty history for UI interactions. It does not imply real-match accuracy. An optional app path verifies a relocated bundle. The standard `--user-data-dir` switch isolates test data from the default `~/Library/Application Support/TTcut-Electron`; development uses its `development` subdirectory.

The UI verifier additionally uses the existing development-only file-dialog fixtures and real native services to cover batch manual recovery, cancellation/retry, background processing and explicit quit. `verify:mac:ui` runs after packaging, which prepares the `.vite` application entry. The packaged verifier tests the shipping preload API with browser networking offline; no runtime dependency is downloaded.

Windows-specific tests and tools retain Windows behavior. macOS execution cannot establish a green Windows-native release. Local signing is ad-hoc; production signing/notarization/updates remain deferred.

The removed pre-Electron implementation remains available in Git history and on `backup/swiftui-macos-20260904`; it is not built, staged or packaged by the current branch.

For an independent archive test, extract the ZIP outside the checkout and pass that app path to `verify-electron-macos.mjs`. `TTCUT_VERIFY_OUTPUT` places all fixtures and test data outside the checkout too. `TTCUT_VERIFY_OFFLINE_SANDBOX=1` adds a process-scoped OS sandbox denying outgoing internet (loopback remains available for debugging), verified by a rejected socket connection. macOS prohibits Chromium sandbox reinitialization inside this outer sandbox, so this diagnostic mode adds `--no-sandbox` only to the test invocation; the normal shipped application retains its default sandbox. Run both modes and report them separately. No host network setting is changed.
