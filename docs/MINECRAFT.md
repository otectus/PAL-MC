# Working on mods and packs

PAL for Minecraft reads mod projects, packs and instances on this computer and says what it found, with the file and line behind each statement. The checks need no AI model and no network. They run no project code and change nothing in a project, a game folder or a world. [Capabilities](CAPABILITIES.md) lists every check with its names.

**Contents:** [Start](#start) · [What a check reads](#what-a-check-reads) · [Links and sharing](#links-and-who-may-see-a-report) · [Questions](#questions) · [Is it installed?](#is-the-build-installed) · [Resources](#which-file-wins) · [Modules and ports](#modules-dependencies-and-ports) · [Content](#recipes-quests-configs-and-texts) · [Runs](#runs-that-failed) · [Spark](#spark-profiles) · [Gradle](#gradle-runs) · [Releases](#releases) · [Profile](#modding-profile) · [Phone](#phone) · [Command line](#command-line) · [Limits](#what-the-checks-cannot-show)

## Start

Open **Workbench → Minecraft** in a conversation whose folder is the mod project. **Target Identity** says what the folder is: loader, Minecraft version, Java version, modules. **Link Pack…** adds an instance to compare with. CurseForge, Prism and Modrinth instances, exported packs (`.mrpack`, CurseForge ZIP), plain mod folders, resource packs and data packs are recognized.

**Settings → Application → Minecraft tools** turns everything off. Turning it off also deletes the index. Recognition of projects on its own can be turned off separately; linked projects keep their tools.

Forge, NeoForge, Fabric and Quilt are understood, from Minecraft 1.16.5 to 26.x. A version PAL has no verified pack format for is said to be unknown instead of guessed.

## What a check reads

- Only the project, and the targets you linked or named. A symbolic link or special file inside them is not followed out of the folder, and archives are opened with limits on their size, entries and expansion.
- Files are hashed when they decide an answer. The index remembers JAR descriptors by device, inode, size and times, and never decides alone. **Read again** ignores it.
- Each report says how much it read. *Partly checked* means something was skipped, and the reasons are listed. An unreadable JAR in `mods/` makes a comparison partial.
- Secrets, account names, server addresses, home folders and chat lines are removed from logs and Git remotes before anything is shown to a model or a phone.
- Heavy work runs in a separate worker. **Cancel** ends it there, not only on the screen.

A kept report expires after two hours, or when 64 newer ones exist. Longer lists can be read page by page. A finding you know is fine can be marked **intended**; the mark holds until the statement or its evidence changes.

## Links and who may see a report

A link gives one project read access to one target. It is tied to the exact folder: a different folder at the same path does not inherit it, and PAL asks you to link again. Nothing is ever written through a link.

Each link says where reports from it may be processed:

| Choice | Who may read reports |
| --- | --- |
| This computer only | models running on this computer |
| Also your own server | models on a server you set up yourself too |
| Also hosted services | any model a conversation uses, including Codex, Claude and cloud APIs |

The dialog proposes the narrowest one that lets this conversation's model read it. If a target is reached in several ways, the strictest choice counts. A model that may not read a target gets a refusal with a reference; the reason itself is shown to you, not to the model.

**Attach to message** puts a reference to the report into the draft, not its text. Choose the findings to include. PAL checks the permission again every time the message is sent, retried or continued, so ending a link also ends what a later model receives.

**Unlink** ends access at once and removes what the index held about the target. If something cannot be deleted then, the pane says so and PAL tries again.

## Questions

Five questions combine the checks and end with one next step:

- **Is my fix actually installed?** from source, to build, to the installed file, to the newest log.
- **Does the port behave the same?** compares two editions and ranks what has no counterpart. It never states that two editions behave the same.
- **Why can't this quest be completed?**
- **What caused this crash or slowdown?**
- **What can I ship?** per edition, without publishing anything.

Each step opens as its own report. A question can be saved as a recipe in **Project workflows**: the recipe keeps the question, its inputs and its targets, and a run cannot go beyond them.

## Is the build installed?

**SHA-256 Build Parity** compares the newest JAR of each module with the JARs in the pack. It answers for the mod you chose and never for a sibling.

| Answer | Meaning |
| --- | --- |
| `exact_match`, `exact_match_renamed` | the same bytes, perhaps under another name |
| `older_build_installed` | an earlier build that is still in the project |
| `same_name_sha_mismatch`, `version_mismatch` | a different file |
| `not_installed`, `duplicate_mod_id` | none, or more than one |
| `unbuilt`, `mismatch_and_unbuilt_source` | nothing built, or edits newer than the build |
| `selection_required` | several mods or builds fit: choose one |

The report keeps apart what is easily confused: whether the build matches the source, whether the installed file matches the build, whether the mod loaded, and whether it was tested. A mention in a log is not a loaded mod. Whether a build matches the source is only certain with a recorded [Gradle run](#gradle-runs).

## Which file wins

**Effective Resource & Data Lookup** takes an ID such as `example:recipes/wand.json` and lists every layer that supplies it: vanilla, mods, embedded packs, resource packs, world data packs and your source files. A winner is named only when the order is known from the pack's own files; two mods that supply the same file are a tie. Tags and language files are merged the way the game does it. Source files are shown beside the installed answer. Code that can change the result at run time is listed, because a static answer cannot include it.

## Modules, dependencies and ports

- **Map modules and dependencies** lists the modules, where each value comes from (source, generated or packaged descriptor), and the state of every dependency, required and optional, in the project and in the pack.
- **Check optional mods, mixins and access rules** finds classes of an optional mod that load without it, mixins whose target or member does not exist, and access rules that match nothing. It reads the compiled JAR.
- **Compare two editions of a mod** matches registrations, packets, data, configuration and mixins of two modules or two projects. Renames can be given as pairs.

## Recipes, quests, configs and texts

**Review recipes, quests, configs and texts** covers data packs, KubeJS scripts, FTB Quests, rewards, progression, configuration files, key bindings and translations. Scripts are read, never run; what they compute stays open. **Trace an item, tag, recipe or quest** follows one name through all of them.

A proposed file can be checked before it exists: it is read in memory and nothing is written.

## Runs that failed

**Find why a run failed** reads `latest.log`, older logs, crash reports and native crash files of one launch. It ranks causes with the lines behind them, checks an unmet dependency against what is installed now, and leads from the stack trace to your source.

For a link you can choose **Read the log after each run and say what went wrong**. PAL then watches that instance's logs folder and reads the log once the game has ended. The result stays on this computer; nothing is attached or sent.

## Spark profiles

**Read or compare Spark profiles** reads `.sparkprofile` files, from Spark's own export. It shows time per thread and per mod, and compares two recordings per tick after naming every difference between them. The file holds the median, the 95th percentile and the maximum tick time, so those are what PAL shows. It cannot tell which hardware part was the limit.

## Gradle runs

**Plan a Gradle run** lists tasks, the Gradle and Java versions they need, and whether this computer has them, without starting Gradle.

A run executes the project's own build code, so you review every one, whatever other permissions are on:

- It works on a disposable copy. Version control, build output, run folders, worlds and files that may hold credentials are left out.
- It cannot see your home folder, your accounts or your environment. Your Gradle caches are readable, and what a run adds goes to PAL's own folder.
- The network is off unless you allow it for that run. Gradle itself must already be installed, or have a checksum in the wrapper and network permission. A distribution with a different checksum is not run. PAL never downloads Java.
- A game client is refused, because a run has no display. PAL never accepts the Minecraft EULA for you.
- Defaults are 20 minutes and 6 GB, with at most 60 minutes. At most two runs work at once.

The receipt records the inputs, the outcome, tests, compiler errors with file and line, and the hashes of the JARs. *Passed*, *failed*, *cancelled* and *unconfirmed* are different outcomes. Generated files, or a JAR for a folder of the conversation, come back only as a change you review. PAL keeps 20 receipts per project and up to 1 GB of their files; **Forget this project’s runs** removes them.

## Releases

**Review a release** resolves a commit range to exact commits, drafts notes per edition where each line names its commits, and checks each JAR against the project: version, mod IDs, game and loader ranges, dependencies, unfilled placeholders and hashes. It contacts nobody.

Publishing is on the desktop only:

1. Name the project's CurseForge, Modrinth and GitHub pages and add the keys. Keys are write-only and stay in the owner-only secrets file.
2. Read what is already published. PAL asks for consent first and shows which services it contacts.
3. Review exactly what each service would receive, then publish. A review expires after 15 minutes and is void when the JAR, the notes or the listing changed.

A request is sent once. If its answer is lost, the outcome is *unknown* until PAL has looked it up at the service, and it is not sent again on its own. One service failing leaves the others as they are. The adapters were tested against local stand-ins, not real listings.

## Modding profile

The profile applies to every project. The default version, loader and pack root, short names for mod IDs, your author names and the guard for installed mods have an effect. Label, notes, conventions, copy conventions and tool adapters are notes for you.

**Installed mods stay read-only.** While the guard is on, a file change that would replace, move or trash a JAR in an instance is refused unless its author is listed as yours. Worlds are always refused. A change inside a game folder gets its own review. Commands you approve to run on this computer are outside this protection: they run as you.

If the profile file cannot be read, PAL leaves it alone and says so. The version before the last save is kept.

## Phone

A phone with limited access can run the checks and attach reports in the projects it was given; it sees names, not locations. A phone with full access can also link, unlink, change sharing and edit the profile. Builds and publishing stay on the desktop. A desktop without the newer checks simply does not offer them. [PMC Mobile](../mobile/android/README.md)

## Command line

`pal-mc mc` asks the running PAL and prints JSON:

```sh
pal-mc mc list
pal-mc mc detect "/games/My Pack"
pal-mc mc run check-parity --packRoot "/games/My Pack" --project ~/mods/example
pal-mc mc help trace-content
```

It only reads: it has no commands to link, build, change or publish. `status` in the answer is `complete`, `partial`, `failed`, `timeout`, `cancelled` or `disabled`. The exit codes are 0 (complete or partial), 1, 2 for wrong arguments, 4 when Minecraft tools are off, 5 for a timeout and 130 when interrupted. `--timeout` sets the seconds, 200 unless given; a timeout or Ctrl+C also stops the check in PAL.

`node tools/minecraft-smoke-readonly.ts --mod MOD --pack PACK` does a short comparison without a running PAL, on a temporary state folder.

## What the checks cannot show

- Files are read, not run. Mixins, scripts, events and mod code can change the game in ways no static check sees. Reports say where that applies.
- A very large pack takes time and memory. The content review of a 613-mod instance took about 10 seconds the first time and about 530 MB, and its index 28 MB.
- KubeJS scripts are read as version 6 writes them, checked with made-up scripts only. Other versions may use forms that PAL does not recognize; it lists those as unread.
