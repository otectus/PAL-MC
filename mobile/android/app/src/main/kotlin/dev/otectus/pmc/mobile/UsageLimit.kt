package dev.otectus.pmc.mobile

import android.content.Context
import android.content.res.Resources
import android.text.format.DateFormat
import android.text.format.DateUtils
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import dev.otectus.pmc.mobile.protocol.QuotaWait
import java.util.Date

/** Who paused the task, in the words the desktop uses. */
internal fun usageLimitProvider(provider: String?) = when (provider) {
    "claude" -> "Claude Code"
    "codex" -> "Codex"
    null, "" -> "The provider"
    else -> provider.replaceFirstChar(Char::uppercase)
}

/** The resume time in this phone's zone and clock format: "3:00 PM" today, otherwise with its day. */
internal fun usageLimitTime(context: Context, at: Long): Pair<Boolean, String> =
    if (DateUtils.isToday(at)) true to DateFormat.getTimeFormat(context).format(Date(at))
    else false to DateUtils.formatDateTime(context, at, DateUtils.FORMAT_SHOW_WEEKDAY or DateUtils.FORMAT_ABBREV_WEEKDAY or DateUtils.FORMAT_SHOW_DATE or DateUtils.FORMAT_ABBREV_MONTH or DateUtils.FORMAT_SHOW_TIME)

/** "Claude Code usage limit reached · Resumes at 3:00 PM", with "(estimated)" when the provider named no reset. */
internal fun usageLimitLine(resources: Resources, context: Context, wait: QuotaWait): String {
    val who = usageLimitProvider(wait.provider)
    return when (wait.state) {
        "resuming" -> resources.getString(R.string.usage_limit_resuming, who)
        "checking" -> resources.getString(R.string.usage_limit_checking, who)
        else -> {
            val (today, time) = usageLimitTime(context, wait.dueAt)
            val line = resources.getString(if (today) R.string.usage_limit_resumes_today else R.string.usage_limit_resumes_later, who, time)
            if (wait.estimated) resources.getString(R.string.usage_limit_estimated, line) else line
        }
    }
}

/** The conversation list's short form. */
@Composable
internal fun usageLimitStatus(wait: QuotaWait): String {
    if (wait.state != "waiting") return stringResource(R.string.usage_limit_status_resuming)
    val status = stringResource(R.string.usage_limit_status, usageLimitTime(LocalContext.current, wait.dueAt).second)
    return if (wait.estimated) stringResource(R.string.usage_limit_estimated, status) else status
}

/**
 * Shown while the provider's usage limit pauses this task. It is not a request for the person: nothing needs an
 * answer. Cancel auto-resume uses Stop, which ends the automatic continuation on the desktop.
 */
@Composable
internal fun UsageLimitNotice(wait: QuotaWait, cancelling: Boolean, cancel: (() -> Unit)?) {
    val context = LocalContext.current
    val resources = LocalResources.current
    Surface(color = MaterialTheme.colorScheme.secondaryContainer, shape = MaterialTheme.shapes.medium,
        modifier = Modifier.fillMaxWidth().padding(horizontal = PALLayout.groupGap, vertical = PALLayout.tight)) {
        Column(Modifier.padding(PALLayout.groupGap).semantics { liveRegion = LiveRegionMode.Polite }) {
            Text(usageLimitLine(resources, context, wait), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSecondaryContainer)
            if (cancel != null && wait.state != "checking") {
                Text(stringResource(R.string.usage_limit_cancel_detail), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSecondaryContainer)
                TextButton(cancel, enabled = !cancelling) { Text(stringResource(R.string.usage_limit_cancel)) }
            }
        }
    }
}
