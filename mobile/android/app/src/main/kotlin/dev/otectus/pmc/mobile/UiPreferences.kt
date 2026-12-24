package dev.otectus.pmc.mobile

import android.content.Context

/** On-phone UI preferences isolated to PMC Mobile (`pmc-ui`). They change only this phone, never the desktop. */
internal object UiPreferences {
    private const val FILE = "pmc-ui"
    fun sendFromKeyboard(context: Context): Boolean =
        context.getSharedPreferences(FILE, Context.MODE_PRIVATE).getBoolean("sendFromKeyboard", false)

    fun setSendFromKeyboard(context: Context, enabled: Boolean) {
        context.getSharedPreferences(FILE, Context.MODE_PRIVATE).edit().putBoolean("sendFromKeyboard", enabled).apply()
    }
}

/** What a working conversation is doing, matching desktop Chat.qml activityStatus. */
internal fun activityLabel(activity: String?): String? = when (activity) {
    "recalling" -> "Recalling memory…"
    "thinking" -> "Thinking…"
    "speaking" -> "Writing a response…"
    "working" -> "Using tools…"
    "delegating" -> "Delegating work…"
    "waitingForAgents" -> "Waiting for subagents…"
    "compacting" -> "Compacting context…"
    "planning" -> "Planning…"
    else -> null
}
