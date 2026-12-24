package dev.otectus.pmc.mobile.data

import dev.otectus.pmc.mobile.protocol.Message
import dev.otectus.pmc.mobile.protocol.Session
import org.junit.Assert.*
import org.junit.Test

class CacheRetentionTest {
    private val day = 24 * 60 * 60 * 1000L
    private val now = 100 * day
    private fun message(id: String, session: String, ageDays: Long, text: String = "hello") = Message(id, session, role = "assistant", text = text, revision = "1", time = now - ageDays * day)
    private fun session(id: String, updated: Long) = Session(id, "ollama", id, status = "idle", updated = updated)

    @Test fun oldHistoryStaysReadableButIsNotWrittenToTheCache() {
        val state = MobileState(sessions = listOf(session("s", now)), messages = listOf(message("old", "s", 30), message("new", "s", 1)))
        val (live, _) = CacheRetention.liveBound(state.messages, emptyMap(), selectedSessionId = null)
        assertEquals(listOf("old", "new"), live.map(Message::id))
        assertEquals(listOf("new"), CacheRetention.persistable(state, now).messages.map(Message::id))
    }

    @Test fun theCacheKeepsRecentSessionsAndAnySessionWithLocalWork() {
        val sessions = (1..250).map { session("s$it", it.toLong()) }
        val draft = LocalDraft("s1", "unsent", "1", "1", true)
        val state = MobileState(sessions = sessions, drafts = mapOf("s1" to draft), selectedSessionId = "s2")
        val persisted = CacheRetention.persistable(state, now)
        assertEquals(202, persisted.sessions.size)
        assertTrue(persisted.sessions.any { it.id == "s1" } && persisted.sessions.any { it.id == "s2" } && persisted.sessions.any { it.id == "s250" })
        assertFalse(persisted.sessions.any { it.id == "s40" })
        assertEquals("unsent", persisted.drafts.getValue("s1").text)
        // The live list is never cut by count.
        assertEquals(250, state.sessions.size)
    }

    @Test fun overTheLiveBudgetOnlyClosedConversationsLoseTheirOldestMessagesAndKeepACursor() {
        val text = "x".repeat(1_000)
        val messages = listOf(message("a1", "a", 5, text), message("a2", "a", 4, text), message("b1", "b", 6, text), message("b2", "b", 1, text))
        val (kept, cursors) = CacheRetention.liveBound(messages, emptyMap(), selectedSessionId = "b", budget = 4_000)
        assertEquals(listOf("a2", "b1", "b2"), kept.map(Message::id))
        assertEquals("a2", cursors["a"])
        assertNull(cursors["b"])
    }

    @Test fun anUploadTheDesktopDiscardedIsNoLongerReady() {
        val upload = LocalAttachment("00000000-0000-0000-0000-000000000001", "s", "image", "image/webp", 1, "hash", 1, 1, false,
            remoteAttachmentId = "remote", remoteStatus = "ready", remoteExpiresAt = 1_000)
        assertTrue(upload.readyAt(999))
        assertFalse(upload.readyAt(1_000))
        val again = upload.withoutRemote()
        assertEquals("local", again.remoteStatus)
        assertNull(again.remoteAttachmentId)
        assertFalse(again.readyAt(0))
    }

    @Test fun liveBoundTrimDerivesReplacementCursorFromConversationalRowsOnly() {
        val text = "x".repeat(1_000)
        val messages = listOf(
            message("a1", "a", 5, text),
            Message("act-older", "a", role = "assistant", kind = "tool", text = "tool", revision = "1", time = now - 4 * day - 1000),
            message("a2", "a", 4, text),
            message("b1", "b", 6, text),
            message("b2", "b", 1, text),
        )
        val (kept, cursors) = CacheRetention.liveBound(messages, emptyMap(), selectedSessionId = "b", budget = 4_200)
        // Must pick conversational row a2, never activity row act-older!
        assertEquals("a2", cursors["a"])
        assertTrue(kept.any { it.id == "a2" })
    }

    @Test fun fitToPersistedBudgetMeasuresExactSerializedEncryptedBytesAndProtectsWork() {
        val emoji = "\uD83D\uDE80\u0022\\\n" // non-BMP UTF-8 + JSON escaping
        val bigCatalog = (1..25).map { session("s$it", now - it * 1000L) }
        val msgs = (1..40).map { i -> message("m$i", "s${(i % 25) + 1}", 1, emoji.repeat(80)) }
        val protectedDraft = LocalDraft("s1", "important unsent draft", "1", "1", dirty = true)
        val pendingCmd = PendingCommand("cmd-1", "sessions.send", createdAt = now, sessionId = "s2", submittedTextHash = "abc", expectedDraftRevision = "1", submittedAttachments = emptyList())
        // Two attachment records pointing to the SAME distinct blob ID must count that blob's encrypted size ONCE.
        val sharedAtt1 = LocalAttachment("00000000-0000-0000-0000-000000000010", "s1", "img.webp", "image/webp", 5_000, "h", 10, 10, false)
        val sharedAtt2 = sharedAtt1.copy(sessionId = "s2")
        val state = MobileState(
            sessions = bigCatalog,
            messages = msgs,
            drafts = mapOf("s1" to protectedDraft),
            pendingCommands = listOf(pendingCmd),
            attachments = listOf(sharedAtt1, sharedAtt2),
            selectedSessionId = "s1",
        )
        val blobSizes = mapOf(sharedAtt1.id to 5_029L)
        val fullMeasure = CacheRetention.fitToPersistedBudget(state, now, now, blobSizes, budget = CacheRetention.PERSISTED_BYTES)
        assertTrue(fullMeasure.fits)
        assertEquals(5_029L, fullMeasure.distinctBlobEncryptedBytes)
        assertEquals(SecureStore.encryptedSize(fullMeasure.encodedClear.size) + 5_029L, fullMeasure.totalEncryptedBytes)

        // Exact fit at fullMeasure.totalEncryptedBytes succeeds; 1 byte below trims unprotected history cleanly!
        val exactFit = CacheRetention.fitToPersistedBudget(state, now, now, blobSizes, budget = fullMeasure.totalEncryptedBytes)
        assertTrue(exactFit.fits)
        assertEquals(msgs.size, exactFit.persistedState.messages.size)

        val oneByteTight = CacheRetention.fitToPersistedBudget(state, now, now, blobSizes, budget = fullMeasure.totalEncryptedBytes - 1)
        assertTrue(oneByteTight.fits)
        assertTrue(oneByteTight.totalEncryptedBytes <= fullMeasure.totalEncryptedBytes - 1)
        assertTrue(oneByteTight.persistedState.messages.size < msgs.size)
        // Protected draft, pending command and attachment survive trimming!
        assertEquals("important unsent draft", oneByteTight.persistedState.drafts["s1"]?.text)
        assertEquals(listOf("cmd-1"), oneByteTight.persistedState.pendingCommands.map(PendingCommand::commandId))
        assertTrue(oneByteTight.persistedState.sessions.any { it.id == "s1" } && oneByteTight.persistedState.sessions.any { it.id == "s2" })

        // When protected work + blobs alone exceed the budget, fitToPersistedBudget visibly refuses (fits = false) without dropping protected work.
        val impossible = CacheRetention.fitToPersistedBudget(state, now, now, blobSizes, budget = 5_000L)
        assertFalse(impossible.fits)
        assertEquals("important unsent draft", impossible.persistedState.drafts["s1"]?.text)
        assertEquals(listOf("cmd-1"), impossible.persistedState.pendingCommands.map(PendingCommand::commandId))
    }

    @Test fun liveAccountingCacheAvoidsHistoryEncodingDuringRepeatedEditsAndMatchesFullRecompute() {
        var messageEncodes = 0
        var draftEncodes = 0
        val cache = CacheRetention.LiveAccountingCache(
            onMessageEncoded = { messageEncodes++ },
            onDraftEncoded = { draftEncodes++ },
        )
        val history = (1..200).map { i -> message("h$i", if (i <= 100) "a" else "b", 1, "Message $i with text") }
        val boundaries = mapOf<String, HistoryBoundary>("a" to HistoryBoundary.Cursor("h1"))

        // Warmup encodes each history message once.
        val (wMsgs, wBounds) = cache.liveBound(history, boundaries, selectedSessionId = "a")
        assertEquals(200, messageEncodes)
        assertSame(history, wMsgs)

        // Repeated draft edits and scroll updates with unchanged history cause ZERO history UTF-8 encodings!
        messageEncodes = 0
        var drafts = mapOf(
            "a" to LocalDraft("a", "initial", "1", "1", true),
            "b" to LocalDraft("b", "other draft", "1", "1", true),
        )
        cache.syncDrafts(drafts)
        draftEncodes = 0

        for (step in listOf("a", "ab", "a\uD83D\uDE80", "a\u00E9", "ab")) {
            val expectedDraftBytes = drafts.filterKeys { it != "a" }.values.sumOf { it.text.toByteArray().size.toLong() } + step.toByteArray().size.toLong()
            val actualDraftBytes = cache.totalDraftBytesIfEdited(drafts, "a", step)
            assertEquals("exact UTF-8 byte parity including multi-byte equal-length text", expectedDraftBytes, actualDraftBytes)
            drafts = drafts + ("a" to drafts.getValue("a").copy(text = step))
            // Simulate updateState calling liveBound with unchanged history list/selection/boundaries.
            cache.liveBound(wMsgs, wBounds, selectedSessionId = "a")
        }
        assertEquals("zero history UTF-8 encodings during repeated edits & scrolls", 0, messageEncodes)

        // Changing one message's revision invalidates ONLY that message's weight!
        val updatedHistory = wMsgs.map { if (it.id == "h1") it.copy(revision = "2", text = "Updated \uD83D\uDE80") else it }
        cache.liveBound(updatedHistory, wBounds, selectedSessionId = "a")
        assertEquals("only the changed message is re-encoded", 1, messageEncodes)

        // Reset (restore/rollback) clears cached state cleanly and recomputes accurately.
        cache.reset()
        messageEncodes = 0
        cache.liveBound(updatedHistory, wBounds, selectedSessionId = "a")
        assertEquals(200, messageEncodes)
    }
}
