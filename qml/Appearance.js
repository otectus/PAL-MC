// Workspace, sidebar, raised surface and accent. Reading surfaces stay opaque.
var defaultPreset = "Original"
var presets = {
    Original: ["#c6c6c6", "#c6c6c6", "#dedede", "#00434c"],
    Deepslate: ["#14171C", "#171A20", "#20242B", "#70C5CA"],
    Stoneborn: ["#1D1E20", "#222326", "#292A2D", "#C4C7C9"],
    Overworld: ["#101D1C", "#142321", "#1F2C28", "#96CB89"],
    Nether: ["#201417", "#25181C", "#322126", "#F89580"],
    End: ["#181521", "#201B2B", "#292435", "#C1A4F5"],
    Copper: ["#1D1816", "#231D1A", "#302721", "#E1AB7D"],
    Parchment: ["#F5EFDE", "#EBE3D0", "#FFFAEF", "#236265"],
    Classic: ["#181C25", "#1F2532", "#262D38", "#98D27F"],
    Minimal: ["#141414", "#171717", "#242424", "#C5C5C5"]
}
// The original PAL for Minecraft theme combines light inventory panels with
// dark fields, a translucent transcript and recessed stone buttons.
var original = {
    background: "#c6c6c6",
    sidebar: "#c6c6c6",
    surface: "#c6c6c6",
    raised: "#dedede",
    input: "#18191b",
    selected: "#303030",
    codeSurface: "#090a0e",
    approvalSurface: "#ffdf9b",
    questionSurface: "#c8e7ed",
    warningSurface: "#ffe7ae",
    dangerSurface: "#ffcece",
    questionBadge: "#d7f5ff",
    permissionBadge: "#ffefc7",
    overlayScrim: "#a6000000",
    line: "#686868",
    subtle: "#6a6a6a",
    userBubbleBorder: "#72747c",
    border: "#323232",
    borderHover: "#101010",
    borderStrong: "#101010",
    primaryBorder: "#244906",
    dangerBorder: "#861d18",
    warningBorder: "#764410",
    approvalBorder: "#72430b",
    activeBorder: "#064954",
    scrollThumb: "#4b4b4b",
    scrollThumbHover: "#303030",
    text: "#1a1a1a",
    muted: "#474747",
    accent: "#00434c",
    accentText: "#00434c",
    success: "#194606",
    danger: "#7c1010",
    amber: "#5c3400",
    warm: "#65284d",
    portraitSurface: "#999999",
    portraitTop: "#31404f",
    portraitBottom: "#111820",
    portraitBorder: "#101010",
    portraitAccent: "#2cdce5",
    portraitWarm: "#8ff8f6",
    portraitAttention: "#e0b665",
    portraitSpeech: "#8bffff",
    stageSurface: "#12172f",
    stageBorder: "#324855",
    stageSpotlight: "#1b2a33",
    stageSpotlightBorder: "#365461",
    badgeSurface: "#dedede",
    white: "#ffffff",
    hint: "#cecece",
    stone: "#686868",
    stoneHover: "#747474",
    stonePressed: "#515151",
    grass: "#397809",
    grassHover: "#438008",
    grassPressed: "#2e5c09",
    edge: "#8cdb32",
    shadow: "#595959",
    disabled: "#434343",
    sky: "#10162d",
    strip: "#d4090b16",
    transcript: "#f511121a",
    onDark: "#fafafa",
    cyan: "#49f6ff",
    gold: "#ffd442",
    negative: "#ffa5a5",
    positive: "#a7ed8d",
    selection: "#075298",
    hoverRow: "#414141",
    black: "#101010",
    petShadow: "#36070c13",
    recent: "#303030", tileEdge: "#101010", tileLight: "#ffffff", faint: "#474747",
    copper: "#714400", error: "#861d18", brightInk: "#ffffff"
}
var accents = {Automatic:"", Diamond:"#70C5CA", Copper:"#E1AB7D", Emerald:"#96CB89", Amethyst:"#C1A4F5", Redstone:"#F89580"}
function resolve(base, preset, accent, saturation) {
    const result = Object.assign({}, base)
    if (!Object.hasOwnProperty.call(presets, preset)) preset = defaultPreset
    const [surface,sidebar,raised,tint] = presets[preset]
    Object.assign(result, {surface,sidebar,raised,stone:raised,sky:surface,transcript:surface,strip:surface})
    const light = preset === "Parchment"
    if (light) Object.assign(result, {
        background:"#E0D9CA", input:"#FFFDF5", codeSurface:"#F0E8D5", text:"#26231D", onDark:"#26231D", white:"#26231D",
        muted:"#514B43", faint:"#5D574F", hint:"#514B43", selected:"#CBDDD5", recent:"#DADDD5",
        hoverRow:"#E0D9C9", stoneHover:"#E0D9C9", stonePressed:"#D0CBBD", disabled:"#E3DDCE", line:"#B9B1A0", subtle:"#B9B1A0",
        approvalSurface:"#F4E3C6", questionSurface:"#DCE9E4", dangerSurface:"#F6DEDB", warningSurface:"#F4E3C6",
        questionBadge:"#DCE9E4", permissionBadge:"#F4E3C6", badgeSurface:"#E6DECD", selection:"#ACCBC8",
        amber:"#714400", gold:"#714400", error:"#752725", danger:"#912C2A", borderStrong:"#494337", dangerBorder:"#912C2A", approvalBorder:"#714400", warningBorder:"#714400", scrollThumbHover:"#514B43", negative:"#912C2A", warm:"#723D22", copper:"#723D22",
        success:"#325829", positive:"#325829", border:"#726C61", borderHover:"#534F46", scrollThumb:"#726C61",
        tileLight:"#E1F2EE", tileEdge:"#507974"
    })
    const color = (light ? ({Diamond:"#18585B",Copper:"#743D1B",Emerald:"#2A5728",Amethyst:"#57367D",Redstone:"#8E3027"})[accent] : accents[accent]) || tint
    Object.assign(result,{accent:color,accentText:color,cyan:color,edge:color,activeBorder:color,primaryBorder:color})
    if (light || accent !== "Automatic" || preset !== "Deepslate")
        Object.assign(result,{grass:color,grassHover:light?"#244749":"#B7DBDA",grassPressed:light?"#182F31":"#94B6BA",brightInk:light?"#FFFAEF":"#101216"})
    if (preset === "Original") {
        Object.assign(result,original)
        if (accent !== "Automatic" && accents[accent]) {
            const ink = {Diamond:"#00434c",Copper:"#693415",Emerald:"#194606",Amethyst:"#512C71",Redstone:"#7c1010"}[accent]
            Object.assign(result,{accent:ink,accentText:ink,activeBorder:ink,primaryBorder:ink,
                grass:ink,grassPressed:ink,grassHover:ink,cyan:accents[accent],edge:accents[accent]})
        }
    }
    result.codeKeyword = preset === "Original" ? result.gold : result.warm
    if (saturation !== 100) {
        for (const name in result) {
            const hex = result[name]
            if (hex.length !== 7) continue
            const rgb = [1,3,5].map(i=>parseInt(hex.slice(i,i+2),16))
            const gray = .2126*rgb[0] + .7152*rgb[1] + .0722*rgb[2]
            result[name] = "#" + rgb.map(c=>Math.round(gray+(c-gray)*saturation/100).toString(16).padStart(2,"0")).join("")
        }
    }
    return result
}
