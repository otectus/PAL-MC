@file:OptIn(androidx.compose.foundation.layout.ExperimentalLayoutApi::class)
package dev.otectus.pmc.mobile

import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ArrowDropDown
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import dev.otectus.pmc.mobile.protocol.AnalysisReport
import dev.otectus.pmc.mobile.protocol.LinkGrant
import dev.otectus.pmc.mobile.protocol.LinkSharing
import dev.otectus.pmc.mobile.protocol.MinecraftOperation
import dev.otectus.pmc.mobile.protocol.ReportOmission
import dev.otectus.pmc.mobile.protocol.ReportStep
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/** A field that opens a list of choices. */
@Composable
internal fun <T> ChoiceField(label: String, options: List<Pair<T, String>>, selected: T, enabled: Boolean = true, choose: (T) -> Unit) {
    var open by remember { mutableStateOf(false) }
    Column(Modifier.fillMaxWidth()) {
        if (label.isNotEmpty()) Text(label, style = MaterialTheme.typography.labelMedium, color = LocalPmcPalette.current.muted)
        Box {
            OutlinedButton({ open = true }, Modifier.fillMaxWidth(), enabled = enabled, shape = MaterialTheme.shapes.small) {
                Text(options.firstOrNull { it.first == selected }?.second ?: options.firstOrNull()?.second.orEmpty(), Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
                Icon(Icons.Default.ArrowDropDown, null)
            }
            DropdownMenu(open, { open = false }) { options.forEach { (value, text) -> DropdownMenuItem({ Text(text) }, { open = false; choose(value) }) } }
        }
    }
}

/** Where models may process a linked target, as three places. A phone's own access is separate, and the text says so. */
@Composable
internal fun SharingChoice(selected: LinkSharing, enabled: Boolean = true, choose: (LinkSharing) -> Unit) {
    ChoiceField(
        stringResource(R.string.mc_sharing_title),
        listOf(LinkSharing.LOCAL to stringResource(R.string.mc_sharing_local), LinkSharing.SERVER to stringResource(R.string.mc_sharing_server), LinkSharing.HOSTED to stringResource(R.string.mc_sharing_hosted)),
        selected, enabled, choose,
    )
    Text(
        stringResource(when (selected) { LinkSharing.LOCAL -> R.string.mc_sharing_local_note; LinkSharing.SERVER -> R.string.mc_sharing_server_note; LinkSharing.HOSTED -> R.string.mc_sharing_hosted_note }),
        style = MaterialTheme.typography.bodySmall, color = LocalPmcPalette.current.muted,
    )
}

/** Every deeper analysis the desktop offers: its form comes from the desktop, and so does everything it finds. */
@Composable
internal fun AnalysesCard(
    operations: List<MinecraftOperation>,
    links: List<LinkGrant>,
    selectedLinkId: String?,
    query: McQuery<AnalysisReport>,
    subject: (String, JsonObject) -> String,
    canAttach: Boolean,
    onRun: (String, JsonObject) -> Unit,
    onStop: () -> Unit,
    onAttach: (String, List<String>) -> Unit,
    loadPage: suspend (String, String, Int) -> JsonObject,
    pin: (suspend (String, String, Boolean) -> Unit)? = null,
) {
    val palette = LocalPmcPalette.current
    var chosen by rememberSaveable { mutableStateOf("") }
    val operation = operations.firstOrNull { it.name == chosen } ?: operations.firstOrNull() ?: return
    val inputs = remember(operation.input) { inputsOf(operation.input) }
    val values = remember(operation.name) { mutableStateMapOf<String, String>() }
    val args = argumentsOf(inputs, values, selectedLinkId); val missing = missingInputs(inputs, args)
    val current = query.current(subject(operation.name, args))
    PmcCard {
        Text(stringResource(R.string.mc_analyses_title), style = MaterialTheme.typography.titleMedium, modifier = Modifier.semantics { heading() })
        Column(verticalArrangement = Arrangement.spacedBy(PALLayout.small)) {
            ChoiceField(stringResource(R.string.mc_analysis), operations.map { it.name to "${it.group} · ${it.title}" }, operation.name) { chosen = it; query.clear() }
            Text(operation.description, style = MaterialTheme.typography.bodySmall, color = palette.muted)
            inputs.forEach { input ->
                val value = values[input.name].orEmpty()
                val label = if (input.required) input.title else stringResource(R.string.mc_input_optional, input.title)
                when (input.kind) {
                    McInput.Kind.CHOICE -> ChoiceField(label, (if (input.required) emptyList() else listOf("" to stringResource(R.string.mc_automatic))) + input.options.map { it to it.replace('_', ' ') }, value.ifEmpty { if (input.required) input.options.first() else "" }) { values[input.name] = it }
                    McInput.Kind.LINK -> ChoiceField(label, listOf(NO_LINK to stringResource(R.string.mc_not_used)) + links.filter { it.status == "available" }.map { it.id to it.name }, value.ifEmpty { if (input.name == "linkId") selectedLinkId ?: NO_LINK else NO_LINK }) { values[input.name] = it }
                    McInput.Kind.FLAG -> LabeledCheck(input.title, value == "true") { values[input.name] = it.toString() }
                    else -> OutlinedTextField(value, { values[input.name] = it.take(4000) }, Modifier.fillMaxWidth(), label = { Text(label) }, supportingText = input.description.takeIf(String::isNotEmpty)?.let { text -> { Text(text) } })
                }
            }
            Button({ if (query.busy) onStop() else onRun(operation.name, args) }, enabled = query.busy || missing.isEmpty(), shape = MaterialTheme.shapes.small) { Text(stringResource(if (query.busy) R.string.mc_stop else R.string.mc_run)) }
            if (query.busy) LinearProgressIndicator(Modifier.fillMaxWidth())
            query.error?.let { Text(it, Modifier.semantics { liveRegion = LiveRegionMode.Polite }, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error) }
            query.value?.let { report ->
                val picked = remember(report) { mutableStateMapOf<String, Boolean>() }
                if (!current && !query.busy) StaleNotice()
                AnalysisReportView(report, loadPage, pin, if (canAttach && current) picked else null)
                if (canAttach) OutlinedButton({ onAttach(operation.name, picked.keys.toList()) }, enabled = current, shape = MaterialTheme.shapes.small) { Text(if (picked.isEmpty()) stringResource(R.string.mc_attach_evidence) else stringResource(R.string.mc_attach_chosen, picked.size)) }
            }
        }
    }
}
@Composable
internal fun StaleNotice() = Text(stringResource(R.string.mc_answer_stale), Modifier.semantics { liveRegion = LiveRegionMode.Polite }, style = MaterialTheme.typography.bodySmall, color = LocalPmcPalette.current.amber)

@Composable
internal fun AnalysisReportView(original: AnalysisReport, loadPage: suspend (String, String, Int) -> JsonObject, pin: (suspend (String, String, Boolean) -> Unit)? = null, picked: MutableMap<String, Boolean>? = null) {
    val palette = LocalPmcPalette.current; val scope = rememberCoroutineScope()
    var report by remember(original) { mutableStateOf(original) }; var pinError by remember(original) { mutableStateOf<String?>(null) }
    var shown by remember(original) { mutableIntStateOf(5) }; var details by remember(original) { mutableStateOf(false) }; var intended by remember(original) { mutableStateOf(false) }
    val open = remember(report) { mutableStateMapOf<Int, Boolean>() }
    fun mark(fingerprint: String?, pinned: Boolean) {
        val id = report.reportId ?: return; if (pin == null || fingerprint == null) return
        scope.launch { ownerCall { pin(id, fingerprint, pinned) }.onSuccess { report = report.marked(fingerprint, pinned); pinError = null }.onFailure { pinError = it.message } }
    }
    Column(verticalArrangement = Arrangement.spacedBy(PALLayout.small)) {
        Text(report.verdict.replace('_', ' ').replaceFirstChar(Char::uppercase) + " · " + report.summary, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
        if (report.targets.isNotEmpty()) Text(report.targets.map { it.label }.distinct().joinToString(" · ") + report.checkedAt?.let { " · " + stringResource(R.string.mc_read_at, java.text.DateFormat.getTimeInstance(java.text.DateFormat.SHORT).format(java.util.Date(it))) }.orEmpty(), style = MaterialTheme.typography.labelSmall, color = palette.muted)
        if (report.confidence != "verified") Text(stringResource(if (report.confidence == "partial") R.string.mc_confidence_partial else R.string.mc_confidence_unknown), style = MaterialTheme.typography.bodySmall, color = palette.amber)
        report.ranked.take(shown).forEachIndexed { index, finding ->
            val ink = when (finding.severity) { "error" -> palette.danger; "warning" -> palette.amber; else -> palette.muted }
            Column {
                Text(stringResource(when (finding.severity) { "error" -> R.string.mc_finding_error; "warning" -> R.string.mc_finding_warning; else -> R.string.mc_finding_note }, finding.title), style = MaterialTheme.typography.bodyMedium, color = ink)
                finding.next?.let { Text(stringResource(R.string.mc_next, it), style = MaterialTheme.typography.bodySmall, color = palette.accentText) }
                TextButton({ open[index] = open[index] != true }) { Text(stringResource(if (open[index] == true) R.string.mc_hide_evidence else R.string.mc_show_evidence)) }
                if (open[index] == true) SelectionContainer { Column {
                    finding.detail?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
                    finding.evidence.forEach { span -> Text(span.place + span.excerpt?.let { "\n    $it" }.orEmpty(), style = MaterialTheme.typography.labelSmall, fontFamily = PmcMonoFont, color = palette.muted) }
                    Text("${finding.confidence} · ${finding.rule}", style = MaterialTheme.typography.labelSmall, color = palette.faint)
                } }
                finding.fingerprint?.takeIf { picked != null && open[index] == true }?.let { id -> LabeledCheck(stringResource(R.string.mc_attach_finding), picked?.containsKey(id) == true) { if (it) picked?.put(id, true) else picked?.remove(id) } }
                if (open[index] == true && pin != null && finding.fingerprint != null && report.reportId != null) TextButton({ mark(finding.fingerprint, true) }) { Text(stringResource(R.string.mc_mark_intended)) }
            }
        }
        if (report.findings.size > shown) TextButton({ shown += 20 }) { Text(stringResource(R.string.mc_more_findings, minOf(20, report.findings.size - shown))) }
        if (report.intended.isNotEmpty()) TextButton({ intended = !intended }) { Text(stringResource(if (intended) R.string.mc_hide_intended else R.string.mc_intended, report.intended.size)) }
        if (intended) report.intended.forEach { finding ->
            Text(finding.title, style = MaterialTheme.typography.bodySmall, color = palette.muted)
            if (pin != null) TextButton({ mark(finding.fingerprint, false) }) { Text(stringResource(R.string.mc_unmark_intended)) }
        }
        pinError?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error) }
        report.steps.forEach { StepFindings(it, loadPage) }
        report.next.forEach { Text("• $it", style = MaterialTheme.typography.bodySmall, color = palette.accentText) }
        if (report.tables.isNotEmpty() || report.limitations.isNotEmpty()) TextButton({ details = !details }) { Text(stringResource(if (details) R.string.mc_hide_details else R.string.mc_show_details)) }
        if (details) {
            report.tables.forEach { table ->
                Text("${table.title} (${table.total})", style = MaterialTheme.typography.labelLarge, fontWeight = FontWeight.SemiBold)
                SelectionContainer { Text((listOf(table.columns) + table.rows.take(40)).joinToString("\n") { it.joinToString("  |  ") }, Modifier.horizontalScroll(rememberScrollState()), softWrap = false, style = MaterialTheme.typography.labelSmall, fontFamily = PmcMonoFont) }
                if (table.total > minOf(40, table.rows.size)) Text(stringResource(R.string.mc_rows_left_out, table.total - minOf(40, table.rows.size)), style = MaterialTheme.typography.labelSmall, color = palette.muted)
            }
            if (report.limitations.isNotEmpty()) Text(stringResource(R.string.mc_not_covered) + "\n" + report.limitations.joinToString("\n") { "• $it" }, style = MaterialTheme.typography.bodySmall, color = palette.amber)
        }
        OmittedEntries(report.reportId, report.omissions, loadPage)
    }
}

/** One of the reports an answer rests on, with its findings on demand. */
@Composable
private fun StepFindings(step: ReportStep, loadPage: suspend (String, String, Int) -> JsonObject) {
    val scope = rememberCoroutineScope(); val palette = LocalPmcPalette.current
    var rows by remember(step.reportId) { mutableStateOf<List<String>?>(null) }; var error by remember(step.reportId) { mutableStateOf<String?>(null) }; var busy by remember(step.reportId) { mutableStateOf(false) }
    Text(stringResource(R.string.mc_step, step.title, step.verdict.replace('_', ' ')), style = MaterialTheme.typography.bodySmall, color = palette.muted)
    if (step.summary.isNotEmpty()) Text(step.summary, style = MaterialTheme.typography.labelSmall, color = palette.muted)
    // A step without a list of findings, such as a build comparison, says what it found in its summary.
    rows?.let { found -> Text(if (found.isEmpty()) stringResource(R.string.mc_step_empty) else found.joinToString("\n") { "• $it" }, style = MaterialTheme.typography.bodySmall) }
    error?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error) }
    if (rows == null && step.reportId.isNotEmpty()) TextButton({ scope.launch {
        busy = true; error = null
        ownerCall { loadPage(step.reportId, "findings", 0) }.onSuccess { page -> rows = (page["items"] as? JsonArray).orEmpty().map(::entryText) }.onFailure { error = it.message }
        busy = false
    } }, enabled = !busy) { Text(stringResource(R.string.mc_step_findings)) }
}

/** What a report left out, read page by page. */
@Composable
internal fun OmittedEntries(reportId: String?, omissions: List<ReportOmission>, loadPage: suspend (String, String, Int) -> JsonObject) {
    if (reportId == null || omissions.isEmpty()) return
    val scope = rememberCoroutineScope(); val palette = LocalPmcPalette.current
    val loaded = remember(reportId) { mutableStateMapOf<String, List<String>>() }; val offsets = remember(reportId) { mutableStateMapOf<String, Int>() }
    var busy by remember(reportId) { mutableStateOf(false) }; var error by remember(reportId) { mutableStateOf<String?>(null) }
    omissions.forEach { omission ->
        val next = offsets[omission.field] ?: omission.returned; val rows = loaded[omission.field].orEmpty()
        Text(stringResource(R.string.mc_omission, omission.field, omission.returned + rows.size, omission.total), style = MaterialTheme.typography.labelSmall, color = palette.muted)
        if (rows.isNotEmpty()) SelectionContainer { Text(rows.joinToString("\n"), style = MaterialTheme.typography.labelSmall, fontFamily = PmcMonoFont) }
        if (next < omission.total && !omission.field.contains('*') && !omission.field.contains('[')) TextButton({ scope.launch {
            busy = true; error = null
            ownerCall { loadPage(reportId, omission.field, next) }.onSuccess { page ->
                loaded[omission.field] = rows + (page["items"] as? JsonArray).orEmpty().map(::entryText)
                offsets[omission.field] = (page["nextOffset"] as? JsonPrimitive)?.contentOrNull?.toIntOrNull() ?: omission.total
            }.onFailure { error = it.message }
            busy = false
        } }, enabled = !busy) { Text(stringResource(R.string.mc_load_more)) }
    }
    error?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error) }
}
private fun entryText(item: JsonElement): String = when (item) {
    is JsonPrimitive -> item.contentOrNull.orEmpty()
    is JsonObject -> listOf("title", "fileName", "value", "key", "sourceName").firstNotNullOfOrNull { (item[it] as? JsonPrimitive)?.contentOrNull } ?: item.toString()
    else -> item.toString()
}
