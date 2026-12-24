package dev.otectus.pmc.mobile.data

import dev.otectus.pmc.mobile.protocol.Message
import dev.otectus.pmc.mobile.protocol.Session
import dev.otectus.pmc.mobile.protocol.WireCodec
import dev.otectus.pmc.mobile.protocol.isConversationMessage

/**
 * Two separate budgets. The encrypted cache written to storage keeps the 200 most
 * recently updated sessions (plus any with local work), messages from the last seven
 * days, and at most 20 MiB counting final encrypted metadata plus each distinct
 * referenced encrypted blob once (T16 / PAL-017). What the app shows is never cut by
 * age or session count: history loaded from the desktop stays readable, and only a much
 * larger memory budget drops the oldest messages of conversations that are not open.
 */
object CacheRetention {
    const val PERSISTED_SESSIONS = 200
    const val PERSISTED_BYTES = 20L * 1024 * 1024
    const val PERSISTED_AGE_MS = 7L * 24 * 60 * 60 * 1000
    const val LIVE_MESSAGE_BYTES = 48L * 1024 * 1024
    private const val MESSAGE_OVERHEAD = 256L

    private fun Message.bytes() = text.toByteArray().size + MESSAGE_OVERHEAD

    /** Result of exact commit-time encrypted capacity enforcement (T16 / PAL-017). */
    data class PersistedFitResult(
        val fits: Boolean,
        val persistedState: MobileState,
        val cached: CachedState,
        val encodedClear: ByteArray,
        val totalEncryptedBytes: Long,
        val metadataEncryptedBytes: Long,
        val distinctBlobEncryptedBytes: Long,
    )

    internal fun toCachedState(state: MobileState, verifiedAt: Long?): CachedState = CachedState(
        desktop = state.desktop,
        stagedPairing = state.stagedPairing,
        cursor = state.cursor,
        sessions = state.sessions,
        messages = state.messages,
        approvals = state.approvals,
        projects = state.projects,
        providers = state.providers,
        permissions = state.permissions,
        settings = state.settings,
        lastVerifiedAt = verifiedAt,
        drafts = state.drafts.values.toList(),
        pendingCommands = state.pendingCommands,
        selectedSessionId = state.selectedSessionId,
        attachments = state.attachments,
        cacheEpoch = state.cacheEpoch,
        scrollPositions = state.scrollPositions,
        erasures = state.erasures,
        desktopBuild = state.desktopBuild,
        wake = state.wake,
    )

    private fun protectedSessionIds(state: MobileState): Set<String> = (
        state.drafts.filterValues { it.dirty || it.conflict }.keys +
            state.attachments.map { it.sessionId } +
            state.pendingCommands.mapNotNull(PendingCommand::sessionId) +
            listOfNotNull(state.selectedSessionId)
        ).toSet()

    /** The subset of [state] eligible for the encrypted cache before exact commit-time byte sizing. */
    fun persistable(state: MobileState, now: Long): MobileState {
        val cutoff = now - PERSISTED_AGE_MS
        val protected = protectedSessionIds(state)
        val keepIds = (protected + state.sessions.sortedByDescending { it.updated }.take(PERSISTED_SESSIONS).map { it.id }).toSet()
        val distinctBlobBytes = state.attachments.distinctBy(LocalAttachment::id).sumOf { SecureStore.encryptedSize(it.size) }
        val draftBytes = state.drafts.filterKeys { it in keepIds }.values.sumOf { it.text.toByteArray().size.toLong() }
        var remaining = (PERSISTED_BYTES - distinctBlobBytes - draftBytes - 512 * 1024).coerceAtLeast(0)
        val retained = ArrayList<Message>()
        state.messages.asReversed().forEach { message ->
            val bytes = message.bytes()
            if (message.sessionId in keepIds && (message.time == 0L || message.time >= cutoff) && bytes <= remaining) { retained += message; remaining -= bytes }
        }
        return state.copy(
            sessions = state.sessions.filter { it.id in keepIds },
            messages = retained.asReversed(),
            drafts = state.drafts.filterKeys { it in keepIds },
            scrollPositions = state.scrollPositions.filterKeys { it in keepIds },
        )
    }

    /**
     * Enforces [budget] against actual serialized [CachedState] + AES-GCM framing + each distinct
     * referenced encrypted blob once (T16 / PAL-017). Trims oldest unprotected history first, then
     * optional unprotected session summaries, preserving all protected drafts, pending commands,
     * attachments, pairing and recovery references. Uses bounded bulk shrinking so eviction never
     * reserializes once per removed item.
     */
    fun fitToPersistedBudget(
        state: MobileState,
        now: Long,
        verifiedAt: Long?,
        blobSizes: Map<String, Long> = emptyMap(),
        budget: Long = PERSISTED_BYTES,
        encoder: (CachedState) -> ByteArray = { WireCodec.json.encodeToString(CachedState.serializer(), it).toByteArray() },
    ): PersistedFitResult {
        val cutoff = now - PERSISTED_AGE_MS
        val protected = protectedSessionIds(state)
        val distinctAttachments = state.attachments.distinctBy(LocalAttachment::id)
        val blobBytes = distinctAttachments.sumOf { attachment ->
            blobSizes[attachment.id] ?: SecureStore.encryptedSize(attachment.size)
        }
        val keepIds = (protected + state.sessions.sortedByDescending { it.updated }.take(PERSISTED_SESSIONS).map { it.id }).toSet()
        val initialSessions = state.sessions.filter { it.id in keepIds }
        val initialMessages = state.messages.filter { it.sessionId in keepIds && (it.time == 0L || it.time >= cutoff) }
        val initialDrafts = state.drafts.filterKeys { it in keepIds }
        val initialScrolls = state.scrollPositions.filterKeys { it in keepIds }

        fun evaluate(
            sessions: List<Session>,
            messages: List<Message>,
            drafts: Map<String, LocalDraft>,
            scrolls: Map<String, SessionScrollPosition>,
        ): PersistedFitResult {
            val candidate = state.copy(sessions = sessions, messages = messages, drafts = drafts, scrollPositions = scrolls)
            val cached = toCachedState(candidate, verifiedAt)
            val clear = encoder(cached)
            val metaEnc = SecureStore.encryptedSize(clear.size)
            val total = metaEnc + blobBytes
            return PersistedFitResult(
                fits = total <= budget,
                persistedState = candidate,
                cached = cached,
                encodedClear = clear,
                totalEncryptedBytes = total,
                metadataEncryptedBytes = metaEnc,
                distinctBlobEncryptedBytes = blobBytes,
            )
        }

        // Fast path: check initial candidate once.
        val first = evaluate(initialSessions, initialMessages, initialDrafts, initialScrolls)
        if (first.fits) return first
        if (blobBytes > budget) {
            return first.copy(fits = false)
        }

        // Stage 1: trim oldest messages first (unprotected sessions before selected/protected) via bounded binary search.
        val sortedToDrop = initialMessages.indices.sortedWith(
            compareBy<Int> { initialMessages[it].sessionId in protected }
                .thenBy { initialMessages[it].time }
                .thenBy { it }
        )
        fun withDroppedMessages(dropCount: Int): List<Message> {
            if (dropCount <= 0) return initialMessages
            if (dropCount >= initialMessages.size) return emptyList()
            val dropped = HashSet<Int>(dropCount * 2)
            for (i in 0 until dropCount) dropped += sortedToDrop[i]
            return initialMessages.filterIndexed { idx, _ -> idx !in dropped }
        }

        val noMessages = evaluate(initialSessions, emptyList(), initialDrafts, initialScrolls)
        if (noMessages.fits) {
            // Binary search the minimal number of oldest messages to drop (at most ~log2(N) bounded checks, capped at 12).
            var lo = 1
            var hi = initialMessages.size
            var best = noMessages
            var steps = 0
            while (lo <= hi && steps++ < 12) {
                val mid = (lo + hi) ushr 1
                val probe = evaluate(initialSessions, withDroppedMessages(mid), initialDrafts, initialScrolls)
                if (probe.fits) {
                    best = probe
                    hi = mid - 1
                } else {
                    lo = mid + 1
                }
            }
            return best
        }

        // Stage 2: trim optional (unprotected) session summaries oldest-updated first; keep all protected sessions, drafts & pending commands.
        val protectedSessions = initialSessions.filter { it.id in protected }
        val optionalSessions = initialSessions.filter { it.id !in protected }.sortedByDescending { it.updated }
        fun withOptionalCount(keepOptional: Int): PersistedFitResult {
            val keptSessions = protectedSessions + optionalSessions.take(keepOptional)
            val keptIds = keptSessions.mapTo(HashSet(), Session::id)
            return evaluate(
                sessions = keptSessions,
                messages = emptyList(),
                drafts = initialDrafts.filterKeys { it in keptIds || it in protected },
                scrolls = initialScrolls.filterKeys { it in keptIds },
            )
        }

        val protectedOnly = withOptionalCount(0)
        if (!protectedOnly.fits) {
            // Protected content alone exceeds the 20 MiB bound: visibly refuse without silently dropping protected work.
            return protectedOnly
        }
        var lo = 0
        var hi = optionalSessions.size
        var best = protectedOnly
        var steps = 0
        while (lo <= hi && steps++ < 12) {
            val mid = (lo + hi + 1) ushr 1
            val probe = withOptionalCount(mid)
            if (probe.fits) {
                best = probe
                lo = mid
            } else {
                hi = mid - 1
            }
        }
        return best
    }

    /**
     * Keeps the open conversation whole and, if the total grows past the live budget,
     * drops the oldest messages of other conversations. A trimmed conversation keeps a
     * cursor derived from its oldest surviving conversational row (T14 / PAL-013) in one pass (T21 / PAL-016).
     */
    fun liveBound(
        messages: List<Message>,
        messagesBefore: Map<String, String>,
        selectedSessionId: String?,
        budget: Long = LIVE_MESSAGE_BYTES,
    ): Pair<List<Message>, Map<String, String>> =
        liveBoundWithBoundaries(messages, CacheReconciler.boundariesFrom(messagesBefore), selectedSessionId, budget)
            .let { (kept, boundaries) ->
                kept to boundaries.mapNotNull { (k, v) -> (v as? HistoryBoundary.Cursor)?.let { k to it.before } }.toMap()
            }

    fun liveBoundWithBoundaries(
        messages: List<Message>,
        boundaries: Map<String, HistoryBoundary>,
        selectedSessionId: String?,
        budget: Long = LIVE_MESSAGE_BYTES,
        weightOf: (Message) -> Long = { it.bytes() },
    ): Pair<List<Message>, Map<String, HistoryBoundary>> {
        var total = 0L
        for (message in messages) total += weightOf(message)
        if (total <= budget) return messages to boundaries

        val dropped = HashSet<String>()
        val trimmedSessions = HashSet<String>()
        // Oldest first across the conversations that are not open.
        for (message in messages.filter { it.sessionId != selectedSessionId }.sortedBy(Message::time)) {
            if (total <= budget) break
            dropped += message.id
            trimmedSessions += message.sessionId
            total -= weightOf(message)
        }
        val kept = ArrayList<Message>(messages.size - dropped.size)
        // Compute oldest surviving conversational row per trimmed session in ONE pass (T14 + T21).
        val oldestConvBySession = HashMap<String, Message>(trimmedSessions.size)
        for (message in messages) {
            if (message.id in dropped) continue
            kept += message
            if (message.sessionId in trimmedSessions && message.isConversationMessage()) {
                val prev = oldestConvBySession[message.sessionId]
                if (prev == null || message.time < prev.time) {
                    oldestConvBySession[message.sessionId] = message
                }
            }
        }
        val nextBoundaries = boundaries.toMutableMap()
        for (sessionId in trimmedSessions) {
            val oldest = oldestConvBySession[sessionId]
            if (oldest != null) nextBoundaries[sessionId] = HistoryBoundary.Cursor(oldest.id)
            else nextBoundaries.remove(sessionId)
        }
        return kept to nextBoundaries
    }

    /**
     * In-memory incremental accounting for live drafts and message weights (T21 / PAL-016).
     * Owned under repository `stateMutex`; reset on restore, reset, replacement or write rollback.
     */
    internal class LiveAccountingCache(
        private val onMessageEncoded: (() -> Unit)? = null,
        private val onDraftEncoded: (() -> Unit)? = null,
    ) {
        private data class MessageWeight(val revision: String, val text: String, val bytes: Long)
        private data class DraftWeight(val text: String, val bytes: Int)

        private val draftWeights = HashMap<String, DraftWeight>()
        private val messageWeights = HashMap<String, MessageWeight>()
        private var totalDraftBytes: Long = 0L

        private var lastMessagesRef: List<Message>? = null
        private var lastBoundariesRef: Map<String, HistoryBoundary>? = null
        private var lastSelectedSessionId: String? = null
        private var lastResult: Pair<List<Message>, Map<String, HistoryBoundary>>? = null

        fun reset() {
            draftWeights.clear()
            messageWeights.clear()
            totalDraftBytes = 0L
            lastMessagesRef = null
            lastBoundariesRef = null
            lastSelectedSessionId = null
            lastResult = null
        }

        private fun encodeDraft(text: String): Int {
            onDraftEncoded?.invoke()
            return text.toByteArray().size
        }

        private fun encodeMessage(message: Message): Long {
            val cached = messageWeights[message.id]
            if (cached != null && cached.revision == message.revision && (cached.text === message.text || cached.text == message.text)) {
                return cached.bytes
            }
            onMessageEncoded?.invoke()
            val weight = message.text.toByteArray().size.toLong() + MESSAGE_OVERHEAD
            messageWeights[message.id] = MessageWeight(message.revision, message.text, weight)
            return weight
        }

        /** Synchronizes cached draft weights for any changed or removed entries and returns total draft UTF-8 bytes. */
        fun syncDrafts(drafts: Map<String, LocalDraft>): Long {
            if (draftWeights.size > drafts.size) {
                val it = draftWeights.entries.iterator()
                while (it.hasNext()) {
                    val entry = it.next()
                    if (entry.key !in drafts) {
                        totalDraftBytes -= entry.value.bytes
                        it.remove()
                    }
                }
            }
            for ((id, draft) in drafts) {
                val cached = draftWeights[id]
                if (cached == null || (cached.text !== draft.text && cached.text != draft.text)) {
                    val bytes = encodeDraft(draft.text)
                    if (cached != null) totalDraftBytes -= cached.bytes
                    totalDraftBytes += bytes
                    draftWeights[id] = DraftWeight(draft.text, bytes)
                }
            }
            return totalDraftBytes
        }

        /** Computes total draft UTF-8 bytes if [sessionId]'s draft is replaced with [newText], encoding ONLY [newText]. */
        fun totalDraftBytesIfEdited(currentDrafts: Map<String, LocalDraft>, sessionId: String, newText: String): Long {
            syncDrafts(currentDrafts)
            val oldBytes = draftWeights[sessionId]?.bytes ?: 0
            val newBytes = encodeDraft(newText)
            return totalDraftBytes - oldBytes + newBytes
        }

        /** Skips history accounting completely when message list identity, selection and boundaries are unchanged. */
        fun liveBound(
            messages: List<Message>,
            boundaries: Map<String, HistoryBoundary>,
            selectedSessionId: String?,
            budget: Long = LIVE_MESSAGE_BYTES,
        ): Pair<List<Message>, Map<String, HistoryBoundary>> {
            val prev = lastResult
            if (prev != null &&
                messages === lastMessagesRef &&
                boundaries === lastBoundariesRef &&
                selectedSessionId == lastSelectedSessionId
            ) {
                return prev
            }
            val result = liveBoundWithBoundaries(messages, boundaries, selectedSessionId, budget, ::encodeMessage)
            // Prune weight entries for messages that are no longer retained in live memory.
            if (messageWeights.size > result.first.size + 64) {
                val liveIds = result.first.mapTo(HashSet(result.first.size), Message::id)
                messageWeights.keys.retainAll(liveIds)
            }
            lastMessagesRef = result.first
            lastBoundariesRef = result.second
            lastSelectedSessionId = selectedSessionId
            lastResult = result
            return result
        }
    }
}
