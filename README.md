# PAL for Minecraft

PAL for Minecraft is a native Qt desktop client for Arch Linux and Hyprland. It brings Codex, Claude Code, AntiGravity, Ollama and API conversations into a shared workspace. Open **Workbench → Minecraft** to inspect a local project. Desktop integrations and provider access remain subject to the broker’s permission checks.

**Contents:** [What it does](#what-it-does) · [Install](#install) · [First steps](#first-steps) · [Conversations](#conversations) · [Workbench](#workbench) · [Research](#research-documents-and-recordings) · [Phone](#on-your-phone) · [Memory](#memory-and-web-search) · [Appearance](#appearance) · [Permissions](#permissions-and-privacy) · [Documentation](#documentation) · [Development](#development)

![Original workspace with player and PAL message bubbles and the Activity summary](screenshots/deepslate-original.png)

## What it does

- **Every assistant in one place.** Codex, Claude Code and AntiGravity through their own CLIs; Ollama on your computer or in its cloud; and OpenAI, Claude, Gemini, Azure OpenAI, DeepSeek, Mistral, Grok, Perplexity, OpenRouter, Hugging Face, LiteLLM, Forge, Eden AI or any OpenAI-compatible endpoint through named accounts. Hand work from one to another, or let one delegate to another. [Providers](docs/PROVIDERS.md)
- **Real work without a coding CLI.** The [Workbench](#workbench) gives Ollama and API conversations files, images, isolated Python, a terminal, research, recordings, notes and connected accounts. Changes to your files wait for your review, or stay within an edit permission you grant.
- **Answers where you are.** Approvals and questions appear beside the pet, in the panel, or on your phone, always naming the provider, conversation and project.
- **Memory you can inspect.** Conversations in a project can share what was decided. Every recalled fact shows its evidence and can be corrected or forgotten.
- **Desktop control, when you allow it.** Windows, workspaces, media, volume, timers, captures and saved scripts, each behind its own permission.
- **Appearance.** Choose a palette, background, reading width, and whether the robot moves or plays a sound when a response finishes.

Most things that send data elsewhere, act for you or listen on the network are off until you turn them on.

## Install

PAL is built from source. On Arch:

```sh
sudo pacman -S --needed base-devel cmake ninja qt6-base qt6-declarative layer-shell-qt nodejs npm
npm ci
npm run build
makepkg -si
```

`makepkg -si` installs `pal-mc`, its desktop entry and the `pal-mc-broker.service` user service. For an installation in your home folder instead, run `python3 tools/install-user.py` after building. It installs beneath `~/.local`; `--prefix build/user-install` stages it for inspection first.

**Requirements**

| | |
| --- | --- |
| Qt | 6.8 or newer |
| Node | 24.22 or newer, with SQLite 3.51.3 or newer and FTS5 for graph memory. CI uses 26.8.2 (`.node-version`); the test suite also passed on 26.13.1 |
| Desktop controls | `hyprland gtk3 xdg-utils wireplumber libnotify grim satty systemd` |
| Local speech | Python 3.12 or newer, `alsa-utils`, `sox`, and `pipewire-alsa` or PulseAudio's ALSA plugin |
| Codex, Claude Code | installed and signed in separately; at least Codex 0.158.0 and Claude Code 2.1.259 |

Optional packages add single features, and PAL says what is missing instead of failing: `bubblewrap` (Code Lab and commands), `ripgrep` (regular-expression search), `poppler` (PDF text), `tesseract` with language data (OCR), `python-numpy` and `python-matplotlib` (charts), `ffmpeg` (transcription, clips and conversion), `qt6-multimedia` with `qt6-multimedia-ffmpeg` (playback), and Chrome or Chromium (Canvas). [What each one is for](docs/WORKBENCH.md#optional-packages-arch)

The first build downloads checksum-pinned speech assets for the bundled Piper voice; playback is offline afterwards. [ElevenLabs, IndexTTS voice cloning and other voices](docs/tts.md) are optional.

**Upgrading PAL for MC.** Existing conversations and provider settings stay in their broker profile. The redesign adds local display preferences to `desktop-layout.ini` under `$PAL_MC_STATE_DIR` or the default `$XDG_STATE_HOME/pal-mc`. The upstream PAL profile is separate.

## First steps

```sh
pal-mc show            # open the full workspace
pal-mc toggle          # open or close the compact panel
pal-mc terminal codex  # register a terminal session and run the CLI
```

To run a development build, use `./tools/run.sh --show`. The desktop does not change compositor shortcuts.

1. Open **Settings → Connections**. Connect Ollama, check that your CLIs are found, or add an API account.
2. Choose **New session**, pick a provider and project folder, and start talking.
3. The desktop starts in **Original**. Open **Settings → Themes** to preview and switch palettes.

| Keys | |
| --- | --- |
| Enter, Shift+Enter | Send, new line (Ctrl+Enter sends too; change it in **Settings → Application**) |
| Ctrl+K | Command palette: conversations, settings, actions and text in transcripts |
| Ctrl+N | New session |
| Ctrl+B | Collapse or expand the workspace sidebar |
| F11 | Enter or leave fullscreen on Desktop |
| / | Show composer commands, including `/context` and `/outline` |
| Ctrl+Shift+W | Open or close the Workbench |
| Ctrl+, | Settings |
| @ | Reference a file, folder, collection or conversation (Ollama and API conversations) |

In Dolphin, **Start PAL Conversation Here** on a folder opens a new session there. [Using PAL](docs/GUIDE.md) describes the rest.

## Conversations

The conversation stays visible when you [collapse the sidebar](screenshots/deepslate-rail.png). Your messages appear on the right in dark green. PAL replies on the left in light gray. The circular portraits and nametags identify each speaker.

Open [Activity](screenshots/deepslate-activity.png) below the conversation to search the timeline, filter calls or inspect their output. The collapsed bar keeps the current status and event count visible.

- Replies stream as Markdown with tables, task lists and code. Attach images and files, quote, bookmark, or select text to have it read aloud.
- **More** (⋯) beside Send holds the rest: model, handoff, context, the clock, style, export, documents and transcription.
- **Branch** and **Handoff** start another conversation from an editable draft. Nothing is sent until you submit it.
- A Codex or Claude task that a conversation started reports back by itself when it finishes.
- A Codex or Claude Code task that a usage limit stops continues by itself once the limit resets. [Usage limits](docs/GUIDE.md#conversations-and-the-desktop)
- **Temporary** conversations keep their transcript in memory only.
- **Project workflows** hold a capsule of goals and decisions, sixteen reviewed recipes, and schedules. [Sessions and workflows](docs/GUIDE.md#sessions-workflows-and-companion-tools)
- Assistants are told the current date, time and zone, and how long ago earlier messages were. [Time awareness](docs/time-awareness.md)

## Workbench

![Chat and the Files pane side by side](screenshots/deepslate-split.png)

Saved Ollama and API conversations work with real files, images and analysis beside the chat. You choose what the model is offered, folder by folder, and which models may process what is in it.

The panes are **Files**, **Preview**, **Changes**, **Images**, **Runs**, **Terminal**, **Research**, **Canvas**, **Media**, **Notes**, **Shelf** and **Accounts**. No permission-skip switch approves a file change, image job, analysis run or export. The account adapters were tested against local stand-ins, not real accounts. [Workbench guide](docs/WORKBENCH.md)

## Research, documents and recordings

**Research** answers a question from the public web, your project's sources, or both. The report cites saved passages, and each finding says whether its passage supports it. **Documents** writes from a template or exports a reply, file, conversation or report as PDF, Word, a web page or Markdown. [How they work](docs/WORKBENCH.md#research-canvas-and-notes)

## On your phone

**PMC Mobile** (`dev.otectus.pmc.mobile`) is the Android companion rebuilt and redesigned for PAL for Minecraft. It runs side-by-side alongside stock PAL Mobile using its own gateway port (`8445`), pairing URI (`pmc-pair://v1/`), mDNS service (`_pmc._tcp.local`), and pinned TLS protocol (`pmc.mobile.v1`), with no account, relay, or Google Play service in between.

- **Five-tab layout (`Chats · Inbox · Minecraft · Work · Settings`)**: inspect Minecraft target identity, read-only `(dev, ino)`-pinned pack links, cryptographic SHA-256 build parity, and effective resource/data layer winners offline from the dedicated **Minecraft** tab, and attach fenced `<pal_mc_evidence>` directly to a conversation draft.
- **Full PAL for Minecraft themes**: all 10 desktop palettes (**Deepslate** default, beveled **Original** with dusk landscape, **Stoneborn**, **Overworld**, **Nether**, **End**, **Copper**, **Parchment**, **Classic**, **Minimal**), 6 accents, saturation scaling, and Hybrid/Classic/Modern typography using bundled Jersey 10, Inter, and JetBrains Mono fonts.
- Enable the desktop gateway in **Settings → PMC Mobile**, then scan the pairing QR (or paste `pmc-pair://v1/…`) and compare the six verification words on both screens.

[PMC Mobile Android guide](mobile/android/README.md) · [What each screen can do](docs/FEATURE-MATRIX.md)

## Memory and web search

Memory is off until you enable **Settings → Knowledge → Remember and recall conversations**. Conversations of the same project then share facts, decisions and earlier passages, whichever provider they use. Cloud extraction and sharing memory with cloud models are separate choices. A review model can suggest what to keep. **Graph memory remains experimental:** not all of its release criteria have passed. [Using memory](docs/memory/README.md) · [Operations](docs/memory/operations.md) · [Evaluation](docs/memory/evaluation.md)

Web search is off until you enable it, and works with DuckDuckGo, Brave, Mojeek, your own SearXNG, Perplexity or Google Custom Search. [Web search](docs/PROVIDERS.md#web-search)

## Appearance

[Settings → Themes](screenshots/deepslate-themes.png) opens a gallery with live previews, accent and saturation controls. New desktop profiles use [Original](screenshots/deepslate-original.png) with gray inventory panels, pressed stone selections, pixel lettering and the dusk landscape. Existing profiles keep their saved theme. [Deepslate](screenshots/deepslate-selected.png) and Classic remain separate dark palettes. **Reset theme** returns to Original with automatic accent and full saturation.

[Settings → Appearance](screenshots/deepslate-appearance.png) controls typography, reading width, spacing, backgrounds and mascot feedback. Original remembers its own typography, background mode and reading width. Switching themes preserves those choices. Hybrid uses Jersey 10 for headings, Inter for reading and JetBrains Mono for code. The font licenses ship in `assets/fonts/`. **Reset appearance** clears local display choices, including project image assignments. It leaves conversations and permissions alone.

Drag the sidebar edge to resize between 220 and 400 px. Double-click it or press Home on the focused divider to return to 264 px. Collapsing to the 60 px rail preserves that width. In the session list use the arrow keys to choose a row, Enter to open it and Right for actions. **Move up** and **Move down** switch the organizer to custom ordering. To continue a stopped CLI conversation, choose **Import terminal session**, select the provider and review the handoff.

In Chat, select the project path to browse workspace files. Use **Context** to review the next message and the outline to return to a loaded turn. Expand a code block for line numbers, wrapping and saving. The local renderer supports simple Unicode math and forward-only Mermaid flowcharts with `-->` connections. Other expressions and diagrams keep their source. The activity log groups consecutive entries and lets you draft a request to retry a failed step. Review it before sending.

The two bypass labels open their respective switches in **Settings → AI assistance**. A workflow diagram shows project tasks, recipe inputs or recorded verification outcomes. Preparing a recipe still requires review and creates a draft for you to send.

## Permissions and privacy

[Permission Center](screenshots/deepslate-permissions.png) · [Review a command during a turn](screenshots/deepslate-approval.png)

- Desktop AI categories start disabled. Grants are per project and expire; pause and revoke are always there.
- A CLI with full access can control the desktop through its shell. PAL's desktop permissions do not contain it.
- State lives in private files under `$XDG_STATE_HOME/pal`, keys in an owner-only file apart from the database and backups. Codex and Claude transcripts stay in their native locations.
- PAL opens no TCP listener by default. The phone gateway, browser companion, local announcements and wake-ups are separate choices.

[Permissions, privacy and persistence](docs/PERMISSIONS.md) · [Workspace telemetry](docs/workspace-telemetry.md), an opt-in that shares recent shell and file activity from folders you pick.

## Documentation

| Guide | |
| --- | --- |
| [Using PAL](docs/GUIDE.md) | Conversations, desktop controls, sessions, workflows, recovery |
| [Workbench](docs/WORKBENCH.md) | Files, changes, images, Code Lab, terminal, research, media, notes, accounts |
| [Providers](docs/PROVIDERS.md) | Accounts, hosted features, AntiGravity, Ollama, delegation, web search |
| [Memory](docs/memory/README.md) | Recall, review, forgetting; [operations](docs/memory/operations.md), [policy](docs/memory/policy.md), [architecture](docs/memory/architecture.md) |
| [Permissions](docs/PERMISSIONS.md) | Approvals, power sessions, where data lives, what listens |
| [Phone](docs/mobile/SETUP.md) | Pairing, access, away from home; [security](docs/mobile/SECURITY.md), [protocol](docs/mobile/PROTOCOL.md) |
| [Voice](docs/tts.md) · [Time](docs/time-awareness.md) · [Telemetry](docs/workspace-telemetry.md) | Single features |
| [Avatars](docs/AVATARS.md) | Appearances, themes, gestures, adding a character |
| [Feature matrix](docs/FEATURE-MATRIX.md) · [Conversation states](docs/CONVERSATION-STATES.md) | What desktop and phone each do |
| [Screenshots](screenshots/) · [Changelog](CHANGELOG.md) · [Validation record](VALIDATION.md) | Pictures, history, recorded checks |

## Development

```sh
npm run typecheck
tools/test-virtual-desktop.sh env -u TZ npm test
tools/test-virtual-desktop.sh ctest --test-dir build --output-on-failure
tools/test-virtual-desktop.sh build/pal-ui-check
captures=$(mktemp -d "$PWD/build/captures-XXXXXX")
tools/test-virtual-desktop.sh env PAL_SCREENSHOTS_DIR="$captures" build/pal-ui-check captureViews
```

The desktop runner isolates test profiles and fixture providers from your accounts. The screenshot check needs a new output directory. The time zone test expects an unset `TZ` in the test process. [Developing PAL](docs/DEVELOPMENT.md) covers the checks, isolated profiles, screenshots and provider compatibility.
