.pragma library

// The one map of Settings: groups, categories and the settings inside them. The Settings rail and
// chips, its search, the command palette and deep links all read it. Each setting names the
// objectName of the control it opens; tests/settings-catalog.test.ts checks every target exists.
// A category's `chip` is a shorter label for the narrow strip; its full label stays its name.

var groups = [
    {id: "assistant", label: "Assistant"},
    {id: "system", label: "System"}
]

var categories = [
    {id: "personality", group: "assistant", label: "Personality", icon: "edit",
        blurb: "Your assistant’s name and conversation style. Shape their tone and attitude.",
        keywords: "tone style manner prompt attitude identity name",
        settings: [
            {label: "Assistant name", target: "assistantName", keywords: "rename identity call nickname"},
            {label: "Personality text", target: "personalityText", keywords: "prompt instructions tone style edit"},
            {label: "Use neutral voice", target: "personalityReset", keywords: "reset clear blank default no persona"},
            {label: "Saved styles", target: "behaviorPresetPicker", keywords: "presets profiles named personality load save library"},
            {label: "Preview personality instructions", target: "personalityPreviewToggle", keywords: "prompt preview exact instructions block"},
            {label: "Style details and checkpoints", target: "behaviorPresetDetails", keywords: "traits tone formality warmth humor directness posture tool limits formatting checks emoji checkpoint restore"},
            {label: "Export or import styles", target: "packageExport", keywords: "package share portable json import export"}
        ]},
    {id: "connections", group: "assistant", label: "Connections", icon: "model",
        blurb: "The available models and keys: your Ollama server, the coding CLIs and direct API access.",
        keywords: "ollama codex claude antigravity cli api keys openai anthropic google gemini models server host",
        settings: [
            {label: "Ollama server", target: "ollamaHost", keywords: "url host connect local"},
            {label: "Default Ollama model", target: "ollamaDefaultModel", keywords: "chat refresh"},
            {label: "Manage local models", target: "manageLocalModels", keywords: "download pull delete load unload vram gpu ollama models disk"},
            {label: "Command-line providers", target: "cliProviders", keywords: "codex claude code antigravity agy installed version status"},
            {label: "OpenAI API key", target: "apiKey_openai", keywords: "gpt"},
            {label: "Claude API key", target: "apiKey_anthropic", keywords: "anthropic"},
            {label: "Google AI API key", target: "apiKey_google", keywords: "gemini"},
            {label: "Compatible endpoint", target: "compatibleBaseUrl", keywords: "openai compatible lm studio llama.cpp vllm localai gateway base url custom server chat completions"},
            {label: "Image backends", target: "imageConnections", keywords: "images generate edit openai gpt-image gemini comfyui workflow budget picture"},
            {label: "Vision helper", target: "visionProvider", keywords: "vision describe image ocr look see helper"},
            {label: "Code Lab", target: "codeLabEnabled", keywords: "python analysis charts csv sandbox bubblewrap run code"},
            {label: "Low-memory mode", target: "lowMemory", keywords: "gpu vram memory serialize image"}
        ]},
    {id: "knowledge", group: "assistant", label: "Knowledge", icon: "memory",
        blurb: "What your companion can look up and remember across your projects.",
        keywords: "web search memory recall remember embeddings extraction graph searxng duckduckgo brave mojeek documents collections notes vault",
        settings: [
            {label: "Web search", target: "webSearchEnabled", keywords: "internet online lookup sources"},
            {label: "Search provider", target: "webSearchProvider", keywords: "duckduckgo brave mojeek searxng"},
            {label: "Remember and recall conversations", target: "memoryEnabled", keywords: "memory recall shared"},
            {label: "Embedding provider", target: "memoryEmbeddingProvider", keywords: "gemini google api ollama memory"},
            {label: "Embedding model", target: "embeddingModel", keywords: "nomic embed ollama gemini google api"},
            {label: "Extraction provider", target: "memoryExtractionProvider", keywords: "gemini google claude anthropic api memory"},
            {label: "Graph extraction model", target: "extractionModel", keywords: "glm cloud extraction"},
            {label: "Structured evaluation (Jev)", target: "jevModel", keywords: "jev typesafe evaluation model check output probability"},
            {label: "Share recalled memory with cloud models", target: "cloudMemoryEnabled", keywords: "codex claude cloud privacy"},
            {label: "Show memory citations in replies", target: "showMemoryCitations", keywords: "evidence markers references"},
            {label: "Manage project memory", target: "manageMemories", keywords: "facts notes forget correct inspector graph"},
            {label: "Document collections", target: "manageCollections", keywords: "documents files folders markdown index grounding sources rag library"}
        ]},
    {id: "assistance", group: "assistant", label: "AI assistance", icon: "shield",
        blurb: "What your companion may do on your desktop, and when permission is required.",
        keywords: "permissions bypass approvals desktop control categories grants power profile pause delegation",
        settings: [
            {label: "Skip CLI permission prompts", target: "bypassCliPermissions", keywords: "bypass approvals cli"},
            {label: "Skip computer permission prompts", target: "bypassComputerPermissions", keywords: "bypass approvals desktop"},
            {label: "Permission Center and power sessions", target: "openPermissionCenter", keywords: "power lease temporary access"},
            {label: "Desktop assistance profile", target: "assistanceProfile", keywords: "manual scoped broad control"},
            {label: "Desktop categories", target: "assistanceCategories", keywords: "apps files windows audio media capture timers scripts providers"},
            {label: "Report delegated results automatically", target: "delegationUpdates", keywords: "delegation update codex claude provider orchestration subagent finished report back follow-up chain automatic turn"},
            {label: "Pause AI actions", target: "pauseActions", keywords: "stop resume tools"},
            {label: "Standing grants", target: "grantHour", keywords: "one hour project grant revoke broad"},
            {label: "Tool servers (MCP)", target: "addToolServer", keywords: "mcp model context protocol extensions integrations plugins github tools servers"},
            {label: "Service manifests", target: "manifestAdd", keywords: "provider adapter add-on extension service search speech embedding storage manifest json"},
            {label: "Custom tools", target: "addCustomTool", keywords: "http rest api request webhook command program template custom tool"}
        ]},
    {id: "scripts", group: "assistant", label: "Saved scripts", chip: "Scripts", icon: "terminal",
        blurb: "Commands you trust PAL to run. Each one is reviewed in Desktop before it runs.",
        keywords: "commands executable shell run working folder",
        settings: [
            {label: "Add a saved script", target: "addScript", keywords: "new command executable"}
        ]},
    {id: "skills", group: "assistant", label: "Skills", icon: "skills",
        blurb: "Reusable instructions and files a model loads when a task fits, reviewed once per version.",
        keywords: "skill package SKILL.md instructions recipe import repository zip",
        settings: [
            {label: "Import a skill folder", target: "importSkillFolder", keywords: "add new package"},
            {label: "Import from a repository", target: "skillRepository", keywords: "git github url"}
        ]},
    {id: "setups", group: "assistant", label: "Working setups", chip: "Setups", icon: "setups",
        blurb: "Named combinations of model, Workbench families, style, instructions, collections and skills, applied to a conversation after you see what changes.",
        keywords: "setup preset template profile developer research assets documents companion specialist specialists helper agent",
        settings: [
            {label: "Apply a setup", target: "setupsList", keywords: "use conversation start"},
            {label: "Specialists", target: "specialistsSettings", keywords: "specialist specialists focused helper helpers agent concurrency document editor"},
            {label: "Import setups", target: "importSetups", keywords: "file share export"}
        ]},
    {id: "usage", group: "assistant", label: "Usage & budgets", chip: "Usage", icon: "context",
        blurb: "What every conversation used, from this desktop and your phones, and the monthly limit PAL keeps for paid requests.",
        keywords: "tokens cost spending billing price budget limit ledger api usage",
        settings: [
            {label: "Usage totals", target: "usageTotals", keywords: "tokens requests images reported estimated"},
            {label: "Monthly limit", target: "usageMonthlyLimit", keywords: "budget stop cap spending"},
            {label: "Prices", target: "usagePrices", keywords: "per million tokens cost currency"}
        ]},
    {id: "mobile", group: "system", label: "PMC Mobile", icon: "chat",
        blurb: "Take PAL for MC along on your Android phone, paired over a network you choose.",
        keywords: "android phone pmc mobile remote pairing qr wireguard tailscale lan devices gateway this computer full access limited access observer",
        settings: [
            {label: "Disable remote access now", target: "disableRemote", keywords: "off stop disconnect revoke gateway"},
            {label: "Pair a phone", target: "pairingResponse", keywords: "qr pairing response verify"},
            {label: "Find this PC on the local network", target: "remoteDiscovery", keywords: "mdns discovery announce lan"}
        ]},
    {id: "telemetry", group: "system", label: "Workspace telemetry", chip: "Telemetry", icon: "context",
        blurb: "Share recent shell and file activity only from the workspaces you pick.",
        keywords: "shell hooks files activity fish bash zsh pal-run workspaces edits",
        settings: [
            {label: "Enable workspace telemetry", target: "telemetryEnabled", keywords: "activity listener watcher"},
            {label: "Add a workspace", target: "telemetryAddWorkspace", keywords: "folder project root"},
            {label: "Ignore patterns", target: "telemetryIgnores", keywords: "exclude paths"},
            {label: "Include command text", target: "telemetryCommands", keywords: "commands redact secrets"},
            {label: "Include stderr from pal-run", target: "telemetryOutput", keywords: "errors output"}
        ]},
    {id: "themes", group: "system", label: "Themes", icon: "star",
        blurb: "Choose a theme for this device. Changes apply immediately.",
        keywords: "style colors palette",
        settings: [
            {label:"Theme", target:"themePreset", keywords:"original old legacy inventory gray grey classic default deepslate stoneborn overworld nether end copper parchment minimal"},
            {label:"Accent", target:"themeAccent", keywords:"colors diamond emerald amethyst redstone copper"},
            {label:"Saturation", target:"themeSaturation", keywords:"colors intensity"},
            {label:"Reset theme", target:"themeReset", keywords:"defaults"}
        ]},
    {id: "appearance", group: "system", label: "Appearance", icon: "image",
        blurb: "Preview changes in this workspace. Preferences are saved on this device.",
        keywords: "design style layout fonts colors",
        settings: [
            {label:"Typography", target:"typePreset", keywords:"classic modern hybrid font density text size reading width message spacing"},
            {label:"Background", target:"backgroundStyle", keywords:"atmosphere texture landscape panorama custom project mascot motion sounds"},
            {label:"Reset appearance", target:"appearanceReset", keywords:"defaults"}
        ]},
    {id: "application", group: "system", label: "Application", icon: "settings",
        blurb: "PAL for Minecraft’s shortcut, interface scale, Minecraft tools, sending, usage limits, clock, backups and health.",
        keywords: "hyprland shortcut keybinding send key enter composer usage limit quota resume time date clock timezone backup restore recovery health diagnostics quit exit minecraft modpack quiet motion scale autostart",
        settings: [
            {label: "Minecraft tools", target: "minecraftEnabled", keywords: "minecraft forge neoforge fabric modpack parity resources hide disable"},
            {label: "Interface size", target: "interfaceScale", keywords: "zoom scale text panel"},
            {label: "Start PAL for Minecraft at login", target: "autostart", keywords: "startup boot autostart"},
            {label: "Quiet mode", target: "quietMode", keywords: "silence pause notifications animations"},
            {label: "Reduce motion", target: "reducedMotion", keywords: "accessibility still animations"},
            {label: "Copy Hyprland shortcut", target: "copyShortcut", keywords: "keybinding super toggle"},
            {label: "Send messages with", target: "sendKey", keywords: "enter ctrl control keyboard composer newline new line send button submit"},
            {label: "Automatically resume after provider usage limits", target: "autoResume", keywords: "usage limit quota rate limit five hour weekly reset resume continue claude code codex antigravity paused cancel auto-resume"},
            {label: "Time awareness", target: "timeEnabled", keywords: "current date time clock today now assistant model knows"},
            {label: "Time zone", target: "timeZoneMode", keywords: "timezone zone iana utc offset travel phone device fixed"},
            {label: "Time since earlier messages", target: "timeConversation", keywords: "elapsed duration gap ago timing conversation"},
            {label: "Time display", target: "timeDisplay", keywords: "12-hour 24-hour am pm clock format"},
            {label: "Open the clock", target: "openClock", keywords: "current date and time now clock view"},
            {label: "Backup and restore", target: "openBackup", keywords: "recovery export import profile"},
            {label: "Health and recovery", target: "openHealth", keywords: "diagnostics inspect logs report repair responsiveness slow latency measure timing"},
            {label: "Quit and keep sessions running", target: "quitKeepSessions", keywords: "exit close"},
            {label: "Stop sessions and quit", target: "stopAndQuit", keywords: "exit"}
        ]}
]

// Where Settings opens first, and where it reopens in this process: both PAL windows share it.
var defaultCategory = "application"
var lastCategory = defaultCategory
function remember(id) { if (category(id)) lastCategory = id }

function category(id) {
    for (var index = 0; index < categories.length; index++) if (categories[index].id === id) return categories[index]
    return null
}
function group(id) {
    for (var index = 0; index < groups.length; index++) if (groups[index].id === id) return groups[index]
    return null
}
// Categories offered right now; `hidden` lists ids that are unavailable.
function visibleCategories(hidden) {
    return categories.filter(function (entry) { return !hidden || hidden.indexOf(entry.id) < 0 })
}
// The category whose page holds a control, by the control's objectName.
function categoryOf(target) {
    for (var index = 0; index < categories.length; index++)
        if (categories[index].settings.some(function (setting) { return setting.target === target })) return categories[index].id
    return ""
}

// Exact words beat partial words ("Rem" must not prefer "Remember").
// Exact category names still lead their settings.
function containsWords(text, words) {
    var tokens = text.toLowerCase().split(/[^a-z0-9]+/).filter(function (token) { return token.length > 0 })
    return words.every(function (word) {
        return tokens.some(function (token) { return token.indexOf(word) === 0 })
    })
}
function rank(label, text, words) {
    var phrase = words.join(" ")
    label = label.toLowerCase()
    if (!containsWords(text, words)) return 0
    if (label === phrase) return 100
    var labelWords = label.split(/[^a-z0-9]+/)
    if (words.every(function (word) { return labelWords.indexOf(word) >= 0 })) return 94
    var exactWords = text.split(/[^a-z0-9]+/)
    if (words.every(function (word) { return exactWords.indexOf(word) >= 0 })) return 92
    if (label.indexOf(phrase) === 0) return 90
    if (label.indexOf(phrase) >= 0) return 80
    if (words.every(function (word) { return label.indexOf(word) >= 0 })) return 70
    return 40
}
// Matches for every word of the query, best first: {category, setting (null for a category), score}.
function search(query, hidden) {
    var words = String(query || "").toLowerCase().split(/\s+/).filter(function (word) { return word.length > 0 })
    if (!words.length) return []
    var results = []
    visibleCategories(hidden).forEach(function (entry) {
        var own = rank(entry.label, (entry.label + " " + entry.keywords).toLowerCase(), words)
        if (own) results.push({category: entry, setting: null, score: own === 100 ? 95 : own >= 70 ? 50 : 20, order: results.length})
        entry.settings.forEach(function (setting) {
            var score = rank(setting.label, (setting.label + " " + setting.keywords).toLowerCase(), words)
            if (score) results.push({category: entry, setting: setting, score: score, order: results.length})
        })
    })
    results.sort(function (a, b) { return b.score - a.score || a.order - b.order })
    return results.slice(0, 40)
}
