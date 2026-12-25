.pragma library
// What changed between two answers to the same question, and how places in them read.

function place(span) { return (span.target ? span.target + " › " : "") + span.path + (span.member ? "!/" + span.member : "") + (span.line ? ":" + span.line : "") }
function words(value) { return String(value || "").replace(/_/g, " ") }
function byKey(list, key) { const out = {}; for (const item of list || []) out[key(item)] = item; return out }
/** Lines about entries of two lists that are only in one of them, or that differ. */
function listed(before, after, key, value) {
    const old = byKey(before, key), now = byKey(after, key), out = []
    for (const name of Object.keys(now)) if (!(name in old)) out.push({ kind: "new", text: name + (value ? ": " + value(now[name]) : "") })
        else if (value && value(old[name]) !== value(now[name])) out.push({ kind: "changed", text: name + ": " + value(old[name]) + " → " + value(now[name]) })
    for (const name of Object.keys(old)) if (!(name in now)) out.push({ kind: "gone", text: name })
    return out
}
/** Both answers must be whole: a shortened one cannot show that something is gone. */
function changes(before, after) {
    if (!before || !after) return []
    const out = []
    if (before.verdict !== after.verdict) out.push({ kind: "changed", text: words(before.verdict) + " → " + words(after.verdict) })
    const all = report => (report.findings || []).concat(report.intended || [])
    const had = byKey(all(before), item => item.fingerprint || item.title), has = byKey(all(after), item => item.fingerprint || item.title)
    for (const id of Object.keys(has)) if (!(id in had)) out.push({ kind: "new", text: has[id].title })
    for (const id of Object.keys(had)) if (!(id in has)) out.push({ kind: "gone", text: had[id].title })
    for (const field of ["builtArtifacts", "installedArtifacts"]) out.push(...listed(before[field], after[field], file => file.fileName, file => String(file.sha256 || "").slice(0, 12)))
    for (const name of Object.keys(after.checks || {})) { const old = before.checks?.[name]?.result, now = after.checks[name].result; if (old && old !== now) out.push({ kind: "changed", text: words(name.replace(/([A-Z])/g, " $1").toLowerCase()) + ": " + old + " → " + now }) }
    if ("winner" in after) {
        const old = before.winner?.sourceName || "", now = after.winner?.sourceName || ""
        if (old !== now) out.push({ kind: "changed", text: (old || "?") + " → " + (now || "?") })
        out.push(...listed(before.layers, after.layers, layer => layer.sourceName, layer => String(layer.orderIndex ?? "?") + " " + (layer.state || "")))
    }
    if (!out.length && before.summary !== after.summary) out.push({ kind: "changed", text: after.summary })
    return out
}
