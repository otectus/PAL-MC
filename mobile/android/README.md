# PMC Mobile for Android

**PMC Mobile** is the native Android companion for **PAL for Minecraft** (`PALForMC`), rebuilt from PAL Mobile and redesigned for Minecraft mod, modpack, and instance workflows.

It installs side-by-side alongside stock PAL Mobile without conflicts:

| Surface | Stock PAL Mobile | PMC Mobile |
| --- | --- | --- |
| Android `applicationId` | `dev.otectus.cere.mobile` | `dev.otectus.pmc.mobile` (`.debug` for debug/dev) |
| Pairing URI prefix | `cere-pair://v1/` | `pmc-pair://v1/` |
| WebSocket subprotocol | `cere.mobile.v1` | `pmc.mobile.v1` |
| Signing domains | `cere.mobile.*.v1` | `pmc.mobile.*.v1` |
| Default gateway port | `8443` | `8445` |
| mDNS service type | `_pal._tcp.local` | `_pmc._tcp.local` |
| UnifiedPush wake magic | `PALW` | `PMCW` |
| OAuth callback scheme | `dev.otectus.cere.mobile:/oauth-callback` | `dev.otectus.pmc.mobile:/oauth-callback` |

## Key Features

- **Dedicated `Minecraft` navigation tab (`Chats · Inbox · Minecraft · Work · Settings`)** powered by offline deterministic `minecraft.v1` broker RPCs (no AI model, network, or Gradle execution required):
  - **Target Identity (`mc.detect`)**: inspects loader, MC version, Java version, pack format, Mod IDs, subprojects, optional dependencies, and structural markers.
  - **Read-only `(dev, ino)`-pinned Linked Packs (`mc.links.list` + `owner.mc.links.*`)**: link CurseForge/Prism/modpack instances read-only from the phone, toggle per-link Cloud/Hosted provider policy, and remove links with cache invalidation.
  - **Cryptographic SHA-256 Build Parity (`mc.parity`)**: compares built mod JARs against installed pack JARs, says which build is installed, whether its class files contain what the source tree holds, dirty git working trees, stale `.sha256` sidecars, stray JARs, and `logs/latest.log` correlation.
  - **Effective Resource & Data Layer Resolver (`mc.resolveResource`)**: computes winning layers, merged tag values, JSON5 syntax notes, pack-format warnings, and programmatic runtime hooks.
  - **Evidence by reference (`mc.evidence.attach`)**: attaches a report, or chosen findings of it, to a conversation. The phone sends the report’s ID, never its text; the desktop keeps the result, labels it as evidence and applies the project’s sharing choice before a model sees it.
  - **Every other read-only check (`mc.catalog`, `mc.run`, `mc.page`, `mc.cancel`)**: the same catalog as the desktop, with its forms, reports and cancellation.
  - **Index & Modding Profile**: view worker/JAR index statistics, purge the JAR index (`owner.mc.invalidate`), and edit the global modding profile (`owner.mc.profile.save`).
- **Full PAL for Minecraft Theme System (`Settings → Themes & Appearance`)**:
  - All **10 desktop palettes** ported from `qml/Appearance.js`: **Deepslate** (default), **Original** (beveled `#C6C6C6` stone inventory cards, sharp `0dp` corners, dusk landscape header, pixel headings), **Stoneborn**, **Overworld**, **Nether**, **End**, **Copper**, **Parchment** (light), **Classic**, and **Minimal**.
  - All **6 accents** (`Automatic`, `Diamond`, `Copper`, `Emerald`, `Amethyst`, `Redstone`), **Saturation** slider (`0–100%`), and **Typography** modes (`Hybrid` with bundled Jersey 10 / Inter / JetBrains Mono, `Classic`, `Modern`).
- **Pruned to PAL for MC's supported desktop surfaces**:
  - `Work` tab offers **Files · Changes · Library · Runs · Shelf · Terminal · Desktop** (omitting unsupported `Research`, `Canvas`, `Notes`, `Accounts`, `Documents`, `Recordings`, `Live Voice`, and `Browser Companion`).
  - `Chats` marks Minecraft sessions with an **`MC`** badge and offers a direct jump to the `Minecraft` inspector from conversation headers.

## Build & Test

Requires Android SDK (`compileSdk`/`targetSdk` 37, Build Tools `36.0.0`, `minSdk` 30) and JDK 17.

```sh
cd mobile/android
./gradlew :core:protocol:test :core:data:testDebugUnitTest :app:testDebugUnitTest
./gradlew :app:assembleDebug :app:assembleDev
```

Outputs:
- Debug APK: `app/build/outputs/apk/debug/app-debug.apk`
- Optimized Dev APK (R8-minified, debug-signed): `app/build/outputs/apk/dev/app-dev.apk`

Wire contract verification (from repository root):

```sh
node tools/mobile-contract.ts --check
node --import ./tests/fixtures/memory-environment.ts --test tests/minecraft-mobile.test.ts
```
