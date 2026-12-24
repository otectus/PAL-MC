package dev.otectus.pmc.mobile.data

import dev.otectus.pmc.mobile.protocol.*
import kotlinx.serialization.Serializable
import kotlinx.serialization.Transient
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

@Serializable
data class LocalDraft(
    val sessionId: String,
    val text: String,
    val baseRevision: String,
    val remoteRevision: String = baseRevision,
    val dirty: Boolean,
    val conflict: Boolean = false,
    val remoteText: String? = null,
    val baseTextHash: String? = null,
    // The text of our own compare-and-set write may arrive via snapshot before its reply.
    val pendingTextHash: String? = null,
) {
    internal fun edited(value: String, session: Session): LocalDraft {
        if (value == text) return this
        if (pendingTextHash == null && session.draftIncluded && value == session.draft)
            return LocalDraft(sessionId, value, session.draftRevision, dirty = false)
        val baseline = baseTextHash ?: if (session.draftIncluded && session.draftRevision == baseRevision)
            draftHash(session.draft) else null
        return copy(text = value, dirty = true, baseTextHash = baseline)
    }
}

internal fun draftHash(text: String) = CanonicalJson.sha256(JsonPrimitive(text))

/** Identifies one local phone image and its reviewed remote attachment ID for accepted-send cleanup. */
@Serializable
data class SubmittedAttachmentRef(
    val localId: String,
    val remoteAttachmentId: String,
)

@Serializable
data class PendingCommand(
    val commandId: String,
    val method: String,
    @Transient val params: JsonObject = JsonObject(emptyMap()),
    val createdAt: Long,
    val status: String = "pending",
    val paramsDigest: String = "",
    val scopeVersion: String? = null,
    val sessionId: String? = null,
    val projectId: String? = null,
    /** The exact request an approval answer targets; other requests in the session stay answerable. */
    val approvalId: String? = null,
    val approvalDigest: String? = null,
    /** Short, non-sensitive label shown when the outcome needs review (a session title, a control name). */
    val label: String? = null,
    /** Durable non-sensitive evidence identifying the draft & images submitted by a sessions.send. */
    val deviceId: String? = null,
    val expectedDraftRevision: String? = null,
    val submittedTextHash: String? = null,
    /** Null means legacy record without attachment proof; emptyList() proves zero submitted images. */
    val submittedAttachments: List<SubmittedAttachmentRef>? = null,
)

data class SendSettlementResult(
    val state: MobileState,
    val blobsToDelete: Set<String>,
    val needsLegacyReview: Boolean,
)

/**
 * Local pagination boundary for one conversation's transcript history (T14 / PAL-013).
 * Distinguishes an unknown boundary from a known server cursor and confirmed exhaustion.
 */
sealed interface HistoryBoundary {
    data object Unknown : HistoryBoundary
    data class Cursor(val before: String) : HistoryBoundary
    data object Exhausted : HistoryBoundary
}

data class HistoryMergeResult(
    val messages: List<Message>,
    val boundaries: Map<String, HistoryBoundary>,
) {
    fun messagesBeforeMap(): Map<String, String> =
        boundaries.mapNotNull { (sessionId, boundary) ->
            (boundary as? HistoryBoundary.Cursor)?.let { sessionId to it.before }
        }.toMap()
}

data class ReconciledCache(
    val sessions: List<Session>,
    val messages: List<Message>,
    val approvals: List<Approval>,
    val drafts: Map<String, LocalDraft>,
    val boundaries: Map<String, HistoryBoundary> = emptyMap(),
) {
    fun messagesBeforeMap(): Map<String, String> =
        boundaries.mapNotNull { (sessionId, boundary) ->
            (boundary as? HistoryBoundary.Cursor)?.let { sessionId to it.before }
        }.toMap()
}

/**
 * Tracks catalog summary hydration per `(deviceId, authorityGeneration, snapshotGeneration, catalogGeneration)`
 * so missing IDs never consume repeated rounds and legacy offset paging continues cleanly across Load more (T15 / PAL-014).
 */
internal class CatalogHydrationTracker(
    val deviceId: String?,
    val authorityGeneration: Long,
    val snapshotGeneration: Long,
    val catalogGeneration: Long,
    initialSessionIds: List<String>?,
    alreadyLoaded: Set<String>,
    initialLegacyOffset: Int?,
) {
    val usesBatch: Boolean = initialSessionIds != null
    private val orderedIds: LinkedHashSet<String> = LinkedHashSet<String>().apply {
        initialSessionIds?.forEach { id -> if (id !in alreadyLoaded) add(id) }
    }
    private val authorizedTotalIds: Int? = initialSessionIds?.size
    private val resolvedMissing: HashSet<String> = HashSet()
    var legacyNextOffset: Int? = initialLegacyOffset
        private set
    var stalled: Boolean = false
        private set

    fun matches(deviceId: String?, authorityGeneration: Long, snapshotGeneration: Long): Boolean =
        this.deviceId == deviceId &&
            this.authorityGeneration == authorityGeneration &&
            this.snapshotGeneration == snapshotGeneration

    fun nextBatch(maxSize: Int = 50): List<String> = orderedIds.take(maxSize)

    data class BatchUpdate(
        val acceptedIds: Set<String>,
        val missingIds: Set<String>,
        val remaining: Int,
        val stalled: Boolean,
    )

    fun recordBatch(requested: List<String>, returnedIds: Set<String>, missingIds: Set<String>): BatchUpdate {
        val requestedSet = requested.toHashSet()
        val validReturned = returnedIds.filterTo(HashSet()) { it in requestedSet }
        val validMissing = missingIds.filterTo(HashSet()) { it in requestedSet }
        val progressed = validReturned.size + validMissing.size
        orderedIds.removeAll(validReturned)
        orderedIds.removeAll(validMissing)
        resolvedMissing.addAll(validMissing)
        stalled = progressed == 0 && requestedSet.isNotEmpty()
        return BatchUpdate(validReturned, validMissing, orderedIds.size, stalled)
    }

    data class LegacyPageUpdate(
        val nextOffset: Int?,
        val remaining: Int,
        val stalled: Boolean,
    )

    fun recordLegacyPage(requestedOffset: Int, nextOffset: Int?, loadedCount: Int, addedNewCount: Int): LegacyPageUpdate {
        val nonAdvancing = nextOffset != null && (nextOffset <= requestedOffset || addedNewCount == 0)
        if (nonAdvancing) {
            stalled = true
            return LegacyPageUpdate(legacyNextOffset, remainingLegacy(loadedCount), stalled = true)
        }
        stalled = false
        legacyNextOffset = nextOffset
        return LegacyPageUpdate(nextOffset, remainingLegacy(loadedCount), stalled = false)
    }

    fun remainingCount(loadedCount: Int = 0): Int =
        if (usesBatch) orderedIds.size else remainingLegacy(loadedCount)

    private fun remainingLegacy(loadedCount: Int): Int {
        if (legacyNextOffset == null) return 0
        val total = authorizedTotalIds ?: return 1
        return (total - loadedCount - resolvedMissing.size).coerceAtLeast(1)
    }
}

object CacheReconciler {
    private fun older(incoming: String, current: String) =
        (incoming.toBigIntegerOrNull() ?: java.math.BigInteger.ZERO) < (current.toBigIntegerOrNull() ?: java.math.BigInteger.ZERO)

    /** Converts a legacy `messagesBefore` map into explicit [HistoryBoundary] entries. */
    fun boundariesFrom(messagesBefore: Map<String, String>): Map<String, HistoryBoundary> =
        messagesBefore.mapValues { (_, cursor) -> HistoryBoundary.Cursor(cursor) }

    /**
     * Single unified merge decision for initial, older, and refresh history pages (T14 / PAL-013).
     * Carries the oldest boundary only when older contiguous rows survive and overlap the incoming page;
     * disjoint refreshes adopt the fresh boundary. Activity rows are preserved separately untouched.
     */
    fun mergeHistoryPage(
        currentMessages: List<Message>,
        currentBoundaries: Map<String, HistoryBoundary>,
        sessionId: String,
        incoming: List<Message>,
        incomingBefore: String?,
        requestedBefore: String? = null,
    ): HistoryMergeResult {
        val incomingBoundary: HistoryBoundary = if (incomingBefore != null) {
            HistoryBoundary.Cursor(incomingBefore)
        } else {
            HistoryBoundary.Exhausted
        }
        val otherRows = currentMessages.filter { it.sessionId != sessionId || !it.isConversationMessage() }
        val existingConv = currentMessages.filter { it.sessionId == sessionId && it.isConversationMessage() }
        val incomingConv = incoming.filter { it.sessionId == sessionId && it.isConversationMessage() }

        // Older page fetch: prepend/merge older rows and always advance boundary to the server's answer.
        if (requestedBefore != null) {
            val merged = mergeMessages(otherRows + existingConv, incomingConv)
            return HistoryMergeResult(merged, currentBoundaries + (sessionId to incomingBoundary))
        }

        // Initial or refresh page (requestedBefore == null).
        if (incomingConv.isEmpty()) {
            val merged = mergeMessages(otherRows + existingConv, emptyList())
            val nextBoundary = if (existingConv.isEmpty()) incomingBoundary else (currentBoundaries[sessionId] ?: incomingBoundary)
            return HistoryMergeResult(merged, currentBoundaries + (sessionId to nextBoundary))
        }

        val firstIncomingId = incomingConv.first().id
        val overlapIndex = existingConv.indexOfFirst { it.id == firstIncomingId }
        val incomingIds = incomingConv.mapTo(HashSet(), Message::id)
        val latestIncomingTime = incomingConv.last().time
        val pushed = existingConv.filter { it.time >= latestIncomingTime && it.id !in incomingIds }

        if (overlapIndex > 0) {
            // Contiguous older history exists before the newest page and overlaps it: keep older rows AND keep oldest boundary.
            val olderRows = existingConv.take(overlapIndex)
            val overlappingLive = existingConv.filter { it.id in incomingIds }
            val merged = mergeMessages(otherRows + olderRows + overlappingLive + pushed, incomingConv)
            val existingBoundary = currentBoundaries[sessionId]
            val keptBoundary = when (existingBoundary) {
                is HistoryBoundary.Cursor, HistoryBoundary.Exhausted -> existingBoundary
                null, HistoryBoundary.Unknown -> incomingBoundary
            }
            return HistoryMergeResult(merged, currentBoundaries + (sessionId to keptBoundary))
        }

        if (overlapIndex == 0) {
            val overlappingLive = existingConv.filter { it.id in incomingIds }
            val merged = mergeMessages(otherRows + overlappingLive + pushed, incomingConv)
            return HistoryMergeResult(merged, currentBoundaries + (sessionId to incomingBoundary))
        }

        // Disjoint refresh (overlapIndex < 0): older rows cannot be stitched across a gap; prefer fresh rows and fresh boundary.
        val overlappingLive = existingConv.filter { it.id in incomingIds }
        val merged = mergeMessages(otherRows + overlappingLive + pushed, incomingConv)
        return HistoryMergeResult(merged, currentBoundaries + (sessionId to incomingBoundary))
    }

    /** A slow snapshot or session fetch cannot roll back an acknowledged edit. */
    fun mergeSession(current: Session?, incoming: Session): Session {
        if (current == null) return incoming
        val latest = if (older(incoming.revision, current.revision)) current else incoming
        val draft = if (older(incoming.draftRevision, current.draftRevision) ||
            (incoming.draftRevision == current.draftRevision && !incoming.draftIncluded && current.draftIncluded)) current else incoming
        return latest.copy(draft = draft.draft, draftRevision = draft.draftRevision, draftIncluded = draft.draftIncluded,
            draftAttachmentCount = draft.draftAttachmentCount, draftAttachments = draft.draftAttachments)
    }

    fun mergeDraft(local: LocalDraft?, remote: Session, previous: Session? = null): LocalDraft {
        val revision = remote.draftRevision
        if (!remote.draftIncluded) {
            if (local?.dirty == true && local.baseTextHash == null && previous?.draftIncluded == true &&
                previous.draftRevision == local.baseRevision) return local.copy(baseTextHash = draftHash(previous.draft))
            return local ?: LocalDraft(remote.id, "", revision, dirty = false)
        }
        if (local != null && older(revision, local.remoteRevision)) return local
        if (local?.pendingTextHash != null && revision == local.baseRevision) return local
        if (local == null || !local.dirty || local.text == remote.draft)
            return LocalDraft(remote.id, remote.draft, revision, dirty = false)
        if (revision == local.baseRevision) return local
        val remoteHash = draftHash(remote.draft)
        // The previously hydrated session supplies the baseline for pre-upgrade drafts.
        val unchangedText = local.baseTextHash == remoteHash || previous != null && previous.draftIncluded &&
            previous.draftRevision == local.baseRevision && previous.draft == remote.draft
        val ownWrite = local.pendingTextHash == remoteHash &&
            local.baseRevision.toBigIntegerOrNull()?.inc() == revision.toBigIntegerOrNull()
        if (unchangedText || ownWrite) return acknowledgeDraft(local, remote.draft, revision)
        return local.copy(remoteRevision = revision, conflict = true, remoteText = remote.draft, pendingTextHash = null)
    }

    fun awaitingDraftWrite(local: LocalDraft, text: String) = local.copy(pendingTextHash = draftHash(text))

    /** Keep the accepted send's expected clear across a delayed snapshot or process restart. */
    fun afterAcceptedSend(local: LocalDraft, sentText: String, submittedRevision: String): LocalDraft =
        afterAcceptedSendByHash(local, draftHash(sentText), submittedRevision)

    fun afterAcceptedSendByHash(local: LocalDraft, submittedTextHash: String, submittedRevision: String): LocalDraft {
        if (local.conflict && local.baseRevision == submittedRevision && local.remoteText == "" &&
            submittedRevision.toBigIntegerOrNull()?.inc() == local.remoteRevision.toBigIntegerOrNull())
            return acknowledgeDraft(local, "", local.remoteRevision)
        if (local.remoteRevision != submittedRevision || local.conflict) return local
        val text = if (draftHash(local.text) == submittedTextHash) "" else local.text
        return awaitingDraftWrite(local.copy(text = text, dirty = text.isNotEmpty()), "")
    }

    /**
     * Atomically reconciles an accepted/queued/completed send with local drafts, local images and the
     * pending command list. Never clears newer typing, replaced images, or records across device/scope
     * boundaries, and flags legacy records lacking cleanup evidence for explicit user review.
     */
    fun settleAcceptedSend(
        current: MobileState,
        command: PendingCommand,
        currentScopeVersion: String?,
        nextPendingStatus: String? = null,
    ): SendSettlementResult {
        val nextPending = if (nextPendingStatus == null) {
            current.pendingCommands.filterNot { it.commandId == command.commandId }
        } else {
            current.pendingCommands.map { if (it.commandId == command.commandId) it.copy(status = nextPendingStatus) else it }
        }
        val sameDevice = command.deviceId == null || current.desktop?.deviceId == command.deviceId
        val sameScope = command.scopeVersion == null || currentScopeVersion == null || command.scopeVersion == currentScopeVersion
        if (!sameDevice || !sameScope) {
            return SendSettlementResult(current.copy(pendingCommands = nextPending), emptySet(), needsLegacyReview = false)
        }
        val sessionId = command.sessionId
        val expectedRevision = command.expectedDraftRevision
        val textHash = command.submittedTextHash
        val submittedImages = command.submittedAttachments
        if (sessionId == null || expectedRevision == null || textHash == null || submittedImages == null) {
            // Legacy record without durable evidence: retain local draft and images and prompt review.
            val hasWorkToReview = sessionId != null && (
                (current.drafts[sessionId]?.text?.isNotEmpty() == true) ||
                    current.attachments.any { it.sessionId == sessionId }
            )
            return SendSettlementResult(current.copy(pendingCommands = nextPending), emptySet(), needsLegacyReview = hasWorkToReview)
        }
        val session = current.sessions.firstOrNull { it.id == sessionId }
        val nextDrafts = if (session != null) {
            val draft = current.drafts[sessionId] ?: current.draft(session)
            current.drafts + (sessionId to afterAcceptedSendByHash(draft, textHash, expectedRevision))
        } else current.drafts
        val matchedIds = current.attachments
            .filter { attachment ->
                attachment.sessionId == sessionId &&
                    submittedImages.any { ref -> ref.localId == attachment.id && ref.remoteAttachmentId == attachment.remoteAttachmentId }
            }
            .mapTo(HashSet(), LocalAttachment::id)
        val remainingAttachments = current.attachments.filterNot { it.id in matchedIds }
        val stillReferenced = remainingAttachments.mapTo(HashSet(), LocalAttachment::id)
        val blobsToDelete = matchedIds - stillReferenced
        return SendSettlementResult(
            state = current.copy(pendingCommands = nextPending, drafts = nextDrafts, attachments = remainingAttachments),
            blobsToDelete = blobsToDelete,
            needsLegacyReview = false,
        )
    }
    /** A save acknowledgment applies to the text sent, not to edits made in flight. */
    fun acknowledgeDraft(current: LocalDraft, sentText: String, revision: String): LocalDraft {
        if ((current.remoteRevision.toBigIntegerOrNull() ?: java.math.BigInteger.ZERO) >
            (revision.toBigIntegerOrNull() ?: java.math.BigInteger.ZERO)) return current
        val dirty = current.text != sentText
        return LocalDraft(current.sessionId, current.text, revision, dirty = dirty,
            baseTextHash = if (dirty) draftHash(sentText) else null)
    }
    /** Keeps outcome IDs only for authorized resources and redacts in-memory request data across a scope revision. */
    fun retainAuthorizedCommands(commands: List<PendingCommand>, sessionIds: Set<String>, projectIds: Set<String>, scopeVersion: String?): List<PendingCommand> = commands
        .filter { command -> command.sessionId?.let { it in sessionIds } != false && command.projectId?.let { it in projectIds } != false }
        .map { command ->
            if (command.scopeVersion != null && command.scopeVersion != scopeVersion) {
                command.copy(params = JsonObject(emptyMap()), expectedDraftRevision = null, submittedTextHash = null, submittedAttachments = null)
            } else command
        }

    fun merge(current: MobileState, snapshot: SyncSnapshot, selectedSessionId: String?): ReconciledCache {
        val authorized = snapshot.sessionIds?.toSet() ?: snapshot.sessions.mapTo(mutableSetOf(), Session::id)
        val existing = current.sessions.associateBy(Session::id)
        val incoming = snapshot.sessions.map { mergeSession(existing[it.id], it) }.associateBy(Session::id)
        val sessions = (current.sessions.filter { it.id in authorized && it.id !in incoming } + incoming.values)
        val drafts = sessions.associate { remote ->
            val local = current.drafts[remote.id]
            remote.id to mergeDraft(local, remote, existing[remote.id])
        }
        val authorizedMessages = current.messages.filter { it.sessionId in authorized }
        val baseBoundaries = (current.historyBoundaries.ifEmpty { boundariesFrom(current.messagesBefore) })
            .filterKeys { it in authorized }
        val history = if (selectedSessionId != null && selectedSessionId in authorized) {
            mergeHistoryPage(
                currentMessages = authorizedMessages,
                currentBoundaries = baseBoundaries,
                sessionId = selectedSessionId,
                incoming = snapshot.messages,
                incomingBefore = snapshot.messagesBefore,
                requestedBefore = null,
            )
        } else {
            HistoryMergeResult(authorizedMessages, baseBoundaries)
        }
        return ReconciledCache(sessions, history.messages, snapshot.approvals, drafts, history.boundaries)
    }
}
