.pragma library

// Words for a conversation paused at its provider's usage limit (broker/quota.ts). The broker sends UTC instants;
// they are shown in this computer's own time zone, in the clock format chosen in Settings › Application.

var names = { claude: "Claude Code", codex: "Codex" }
var days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]
var months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

function provider(id) {
    var value = String(id || "")
    return names[value] || (value ? value.charAt(0).toUpperCase() + value.slice(1) : "The provider")
}
// The waiting record of a session row, or null when it is not paused at a limit.
function wait(session) { return session && session.quotaWait && typeof session.quotaWait.dueAt === "number" ? session.quotaWait : null }

function clock(date, twelveHours, am, pm) {
    var hour = date.getHours(), minute = date.getMinutes(), mm = (minute < 10 ? "0" : "") + minute
    if (!twelveHours) return (hour < 10 ? "0" : "") + hour + ":" + mm
    return (hour % 12 || 12) + ":" + mm + " " + (hour < 12 ? (am || "AM") : (pm || "PM"))
}
function startOfDay(date) { return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime() }
// "at 3:00 PM", "tomorrow at 9:00 AM", "Monday at 9:00 AM" within a week, otherwise "Dec 1 at 9:00 AM".
function when(dueAt, now, twelveHours, am, pm) {
    var due = new Date(dueAt), today = new Date(now), time = clock(due, twelveHours, am, pm)
    var dayDiff = Math.round((startOfDay(due) - startOfDay(today)) / 86400000)
    if (dayDiff <= 0) return "at " + time
    if (dayDiff === 1) return "tomorrow at " + time
    if (dayDiff < 7) return days[due.getDay()] + " at " + time
    return months[due.getMonth()] + " " + due.getDate() + " at " + time
}
// "Claude Code usage limit reached · Resumes at 3:00 PM", with "(estimated)" when the provider gave no reset.
function line(session, now, twelveHours, am, pm) {
    var w = wait(session)
    if (!w) return ""
    var who = provider(w.provider)
    if (w.state === "resuming") return who + " usage limit reset · Continuing the task…"
    if (w.state === "checking") return who + " usage limit · Checking whether the continuation arrived…"
    return who + " usage limit reached · Resumes " + when(w.dueAt, now, twelveHours, am, pm) + (w.estimated ? " (estimated)" : "")
}
// The session list's short form: "usage limit · resumes 3:00 PM".
function status(session, now, twelveHours, am, pm) {
    var w = wait(session)
    if (!w) return ""
    if (w.state !== "waiting") return "resuming after usage limit"
    return "usage limit · resumes " + when(w.dueAt, now, twelveHours, am, pm).replace(/^at /, "") + (w.estimated ? " (estimated)" : "")
}
