# MIRU

> A local, real-time 3D AI companion you can talk to and be seen by.

MIRU is a macOS (Apple Silicon) desktop companion that combines **camera/screen vision**, a **local LLM
(Qwen4 via Splash)**, **local speech recognition (Qwen3-ASR)**, **local expressive speech synthesis
(Qwen3-TTS)**, and a **3D VRM avatar controlled by the model** in a low-latency streaming pipeline.
All inference runs on your Mac — camera frames, audio and conversations never leave the machine.

![MIRU main screen](docs/main.png)

![Chat interface](docs/chat.png)

> **Content & compliance notice**: MIRU is intended for **adults (18+)** only. Built-in characters are
> adults. The optional local uncensored model has no app-level content filter; users are responsible for
> complying with applicable laws and platform rules. The project is not affiliated with DeepSeek or any
> third-party character authors. See the full [content & compliance notice](docs/CONTENT_AND_COMPLIANCE.md)
> (Chinese).

## Highlights

- **3D avatar & motion**: Three.js + `@pixiv/three-vrm`, VRM 0.x/1.0, breathing/blinking/gaze/lip-sync,
  spring bones, semantic gestures, full-body moves, model-authored keyframe animations, orbit gizmo and zoom.
- **Virtual hands**: local MediaPipe hand tracking (Web Worker) drives skinned WebXR hands that push the avatar's
  head, torso, arms, skirt and hair. Hold the **left mouse button** on the stage to simulate a 3D palm touch.
- **Vision & ambient observation**: camera + screen share + a third "you and your virtual hand" view, contact
  sheets with frame numbers, change gating, playback, and a 1-second serial touch reply when no camera is on.
- **Voice pipeline**: Qwen3-ASR with hotword/echo protection; Qwen3-TTS with multiple voices, styles and voice
  cloning; sentence-level streaming playback; hands-free VAD with barge-in interruption.
- **Cloth & props**: material-aware cloth simulation (push, pinch and tear), prop library (STL/OBJ/GLB/glTF)
  and model-driven prop animations.
- **Memory & customization**: per-character persistent memory and context compaction, owner profile, editable
  persona, one-click VRM import with thumbnail and cloth-region analysis.
- **Native launcher**: SwiftUI console app source in `scripts/launcher/`, built to `MIRU.app` with
  `scripts/build-app.sh` (build artifacts are not committed).

Full documentation is currently in Chinese; see the [documentation index](README.md#文档索引).

## Download the macOS app (recommended)

Download `MIRU-<version>-macOS-arm64.zip` from **[GitHub Releases](https://github.com/Vinlic/MIRU/releases/latest)**, unzip it, and move `MIRU.app` to Applications.

1. The app is ad-hoc signed (not notarized by Apple). On first launch, right-click `MIRU.app` → Open, or run:
   ```bash
   xattr -dr com.apple.quarantine /Applications/MIRU.app
   ```
2. Click **一键启动** in the console. On first run it installs missing tools via Homebrew, creates the Python environment, downloads the speech models (~4 GB) and Qwen4 (~40 GB), starts the services and opens the browser page. No scripts need to be run manually.
3. The app bundles the backend, scripts and a prebuilt frontend. On first launch it unpacks its runtime into `~/MIRU` (user data stays in `~/MIRU/data`, models in `~/MIRU/models` and `~/models/`); upgrading the app refreshes runtime files while keeping data.

Requires an Apple Silicon Mac, macOS 14+, and [Homebrew](https://brew.sh) to auto-install missing CLI tools.

## Requirements

- macOS on Apple Silicon (MLX is required); 64 GB unified memory recommended.
- `splash`, `ffmpeg`, Node.js 20+, Python 3.12 (`uv` optional).
- Model weights (~40 GB) are downloaded by the deploy script and are not stored in this repository.
- Only macOS on Apple Silicon is verified. A checklist of candidate configurations for Linux / Windows, NVIDIA / AMD GPUs and CPU-only setups (**all unverified; verified-setup PRs welcome**) is available in [docs/PLATFORMS.md](docs/PLATFORMS.md) (Chinese).

## Quick start

```bash
scripts/deploy.sh    # install deps, download/verify models, build frontend, start services
scripts/start.sh     # daily start
scripts/stop.sh      # stop
```

Open <http://127.0.0.1:8788>. Defaults: Splash `8090`, backend + production web `8788`, Vite dev `5180`.

```bash
scripts/start.sh dev     # dev mode: Vite on http://127.0.0.1:5180
scripts/status.sh        # service status
```

## Avatar models

- Four VRoid sample VRMs are bundled: Shino, Victoria and Vivi are **CC0**; Vita uses VRoid's official `AvatarSample_A` sample model (VRoid sample model terms, not CC0 — see [CREDITS](frontend/public/models/CREDITS.md)).
- Import any VRM 0.x/1.0 model via **Import VRM model** in the character picker UI.
- **DeepSeek-chan / 大肥鱼 (`deepseek-chan.vrm`) is NOT bundled** — it is a community fan model licensed under
  **CC BY-NC-SA 4.0 (non-commercial)**.
  - Source & download: <https://github.com/tegnike/deepseek-chan-vrm>
  - Direct file: <https://github.com/tegnike/deepseek-chan-vrm/raw/main/DeepSeek-chan.vrm>
  - Step-by-step import guide (Chinese): [docs/VRM_MODELS.md](docs/VRM_MODELS.md).

## Testing

```bash
cd frontend && npm run build && cd ..
.venv/bin/python -m unittest discover -s backend/tests -v
```

## License & credits

- Source code is licensed under the **[MIT License](LICENSE)**.
- Bundled models, fonts, tracking/face-detection components and dependencies keep their own licenses:
  see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md), [licenses/](licenses/) and
  [frontend/public/models/CREDITS.md](frontend/public/models/CREDITS.md).
- Optional fan model DeepSeek-chan is CC BY-NC-SA 4.0 by its original authors; attribution is listed in
  `docs/VRM_MODELS.md`.

## Contributing & security

See [CONTRIBUTING.md](CONTRIBUTING.md), [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) and [SECURITY.md](SECURITY.md).
