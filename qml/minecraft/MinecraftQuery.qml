import QtQuick
import ".."

// One question to the broker and the answer that belongs to it. `subject` names everything the answer depends on, so
// an answer stops being current as soon as its target, link, choice or input changes, and an older request that is
// still running is cancelled and can never replace a newer answer.
QtObject {
    id: query
    property var client: null
    property string cwd: ""
    property string sessionId: ""
    /** Everything the next answer would depend on, as text. */
    property string subject: ""
    property var report: null
    property string error: ""
    property bool busy: false
    readonly property bool current: !!report && !error && !busy && answered === subject
    property string answered: ""
    property int generation: 0
    property string requestId: ""
    /** When the answer was made, and the one before it to exactly the same question: { report, at }. */
    property double checkedAt: 0
    property var previous: null
    property var asked: null
    signal finished(bool ok)

    /** `fresh` reads every file again instead of trusting what the index remembers of them. */
    function run(name, args, fresh) {
        if (!client) return
        cancel()
        const turn = ++generation, about = subject, question = JSON.stringify([name, args]), id = String(Date.now()) + "-" + turn + "-" + Math.random().toString(36).slice(2, 10)
        requestId = id; busy = true; error = ""
        client.call("mc.run", { name: name, args: args, cwd: cwd, requestId: id, fresh: fresh === true }, value => {
            if (turn !== query.generation) return
            query.busy = false; query.requestId = ""
            // The subject may have changed while this ran; such an answer is about something else now.
            if (about !== query.subject) { query.report = null; query.answered = ""; return }
            if (value && value.error) { query.report = null; query.answered = ""; query.error = String(value.error.message || value.error); query.finished(false); return }
            const at = value.checkedAt || Date.now()
            query.previous = query.asked && query.asked.question === question ? { report: query.asked.report, at: query.asked.at } : null
            query.asked = { question: question, report: value, at: at }
            query.report = value; query.checkedAt = at; query.answered = about; query.finished(true)
        })
    }
    /** Shows a report the broker made on its own, as the answer to what is asked here now. */
    function adopt(value) { cancel(); error = ""; previous = null; asked = null; report = value; checkedAt = value.checkedAt || Date.now(); answered = subject; finished(true) }
    /** Stops a running request and forgets it; an earlier answer stays until it is replaced. */
    function cancel() {
        if (requestId && client) client.call("mc.cancel", { requestId: requestId }, null)
        generation++; requestId = ""; busy = false
    }
    function clear() { cancel(); report = null; answered = ""; error = ""; checkedAt = 0 }
    /** Forgets earlier answers too, when the project they were about is left. */
    function forget() { clear(); previous = null; asked = null }
    onSubjectChanged: if (busy) cancel()
}
