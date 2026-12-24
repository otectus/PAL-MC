package dev.otectus.pmc.mobile.data

import dev.otectus.pmc.mobile.protocol.*
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.*
import org.junit.Test

class ReconciliationTest {
    @Test fun stagedReplacementSurvivesProcessDeathWithCacheAndBothKeyPairs() {
        fun desktop(device: String, mode: ActionAuthentication, suffix: String) = PairedDesktop(
            desktopId = "desktop", desktopName = "Desktop", deviceId = device, deviceName = "Phone",
            certificate = "certificate-$suffix", spki = "spki", endpoints = listOf("wss://desktop/mobile/v1"),
            connectionAlias = "pmc.connection.$suffix", actionAlias = "pmc.action.$suffix", pairedAt = 1,
            actionAuthentication = mode, identityKey = "identity",
        )
        val old = desktop("old-device", ActionAuthentication.BIOMETRIC, "old")
        val replacement = desktop("new-device", ActionAuthentication.TRUSTED_DEVICE, "new")
        val completed = CompletedPairing(replacement, "pmc-pair://v1/response", "six word sas value here now", old.deviceId)
        val session = session("s", "desktop", "2")
        val draft = LocalDraft("s", "phone draft", "2", "2", true)
        val attachment = LocalAttachment("00000000-0000-0000-0000-000000000001", "s", "image", "image/webp", 1, "hash", 1, 1, false, remoteStatus = "ready")
        val cached = CachedState(desktop = old, stagedPairing = completed, sessions = listOf(session), drafts = listOf(draft), attachments = listOf(attachment))

        val restored = WireCodec.json.decodeFromString(CachedState.serializer(), WireCodec.json.encodeToString(CachedState.serializer(), cached))
        assertEquals(old, restored.desktop)
        assertEquals(completed, restored.stagedPairing)
        assertEquals("phone draft", restored.drafts.single().text)
        assertEquals(attachment.id, restored.attachments.single().id)
        val aliases = setOf(old.connectionAlias, old.actionAlias, replacement.connectionAlias, replacement.actionAlias, "pmc.action.orphan")
        val kept = listOfNotNull(restored.desktop, restored.stagedPairing?.desktop).flatMap { listOf(it.connectionAlias, it.actionAlias) }.toSet()
        assertEquals(setOf("pmc.action.orphan"), PairingAliasPolicy.aliasesToPrune(aliases, restoreReady = true, kept = kept))
    }

    @Test fun replacementPreservesCacheOnlyAfterUncertainWorkIsSettled() {
        val command = PendingCommand("command", "sessions.send", JsonObject(emptyMap()), 1)
        assertTrue(ReplacementPolicy.blocker(MobileState(pendingCommands = listOf(command)))!!.contains("pending command"))
        val uploading = LocalAttachment("00000000-0000-0000-0000-000000000001", "s", "image", "image/webp", 1, "hash", 1, 1, false, remoteStatus = "uploading")
        assertTrue(ReplacementPolicy.blocker(MobileState(attachments = listOf(uploading)))!!.contains("image upload"))
        assertNull(ReplacementPolicy.blocker(MobileState(attachments = listOf(uploading.copy(remoteStatus = "local"), uploading.copy(id = "00000000-0000-0000-0000-000000000002", remoteStatus = "ready")))))
    }

    @Test fun privateCacheRoundTripKeepsScrollAnchorAndRequiresLegacyAttachmentsToBeReviewed() {
        val cached = CachedState(scrollPositions = mapOf("s" to SessionScrollPosition("s", "message", 4, 31, false)))
        val restored = WireCodec.json.decodeFromString(CachedState.serializer(), WireCodec.json.encodeToString(CachedState.serializer(), cached))
        assertEquals("message", restored.scrollPositions.getValue("s").anchorMessageId)
        assertEquals(31, restored.scrollPositions.getValue("s").offset)
        val legacy = """{"id":"00000000-0000-0000-0000-000000000001","sessionId":"s","displayName":"old","mime":"image/jpeg","size":1,"sha256":"hash","width":1,"height":1,"transformed":false}"""
        assertNull(WireCodec.json.decodeFromString(LocalAttachment.serializer(), legacy).reviewedAt)
    }

    private fun session(id: String, draft: String, revision: String) = Session(id, "ollama", id, status = "idle", draft = draft, draftRevision = revision)
    private fun snapshot(vararg sessions: Session, messages: List<Message> = emptyList()) = SyncSnapshot("cursor", sessions.toList(), messages = messages)

    @Test fun snapshotStartedBeforeAutosaveCannotRollBackTheRevisionUsedToSend() {
        val saved = session("a", "send this", "4").copy(revision = "8")
        val state = MobileState(sessions = listOf(saved), drafts = mapOf("a" to LocalDraft("a", "send this", "4", "4", false)))
        val delayed = session("a", "old", "3").copy(revision = "9")
        val merged = CacheReconciler.merge(state, snapshot(delayed), "a")
        assertEquals("4", merged.sessions.single().draftRevision)
        assertEquals("send this", merged.sessions.single().draft)
        assertEquals("4", merged.drafts.getValue("a").remoteRevision)
        assertEquals("send this", merged.drafts.getValue("a").text)
    }

    @Test fun lateHydrationAndSummaryDoNotEraseCurrentDraftOrBusyStatus() {
        val current = session("a", "new", "5").copy(revision = "12", status = "working")
        val stale = session("a", "old", "4").copy(revision = "11")
        assertEquals(current, CacheReconciler.mergeSession(current, stale))
        val summary = current.copy(draft = "", draftIncluded = false)
        assertEquals(current, CacheReconciler.mergeSession(current, summary))
    }

    @Test fun messagePushedAfterSnapshotReadIsNotLostWhenSnapshotIsApplied() {
        val a = session("a", "", "0")
        val user = Message("user", "a", role = "user", text = "prompt", revision = "1", time = 1)
        val pushed = Message("answer", "a", role = "assistant", text = "live reply", revision = "1", time = 2)
        val state = MobileState(sessions = listOf(a), messages = listOf(user, pushed))
        assertEquals(listOf(user, pushed), CacheReconciler.merge(state, snapshot(a, messages = listOf(user)), "a").messages)
    }

    @Test fun saveAcknowledgmentPreservesTypingThatArrivedDuringRequest() {
        val latest = LocalDraft("a", "hello world", "1", "1", true)
        val ack = CacheReconciler.acknowledgeDraft(latest, "hello", "2")
        assertEquals("hello world", ack.text)
        assertEquals("2", ack.baseRevision)
        assertTrue(ack.dirty)
        assertFalse(CacheReconciler.acknowledgeDraft(ack, "hello world", "3").dirty)
    }

    @Test fun oldAcknowledgmentCannotEraseNewerDesktopConflict() {
        val latest = LocalDraft("a", "phone", "1", "4", true, true, "desktop")
        assertEquals(latest, CacheReconciler.acknowledgeDraft(latest, "phone", "2"))
    }

    @Test fun ordinaryRefreshPreservesActivityOlderPagesAndNewerStreamingRevision() {
        val a = session("a", "", "0")
        val older = Message("older", "a", role = "user", text = "older", revision = "1", time = 1)
        val tool = Message("tool", "a", role = "tool", kind = "tool", text = "output", revision = "1", time = 2)
        val live = Message("live", "a", role = "assistant", text = "full reply", revision = "4", time = 3)
        val state = MobileState(sessions = listOf(a), messages = listOf(older, tool, live))
        val fresh = snapshot(a, messages = listOf(live.copy(text = "partial", revision = "3"))).copy(messagesBefore = "live")
        val merged = CacheReconciler.merge(state, fresh, "a")
        assertEquals(listOf("older", "tool", "live"), merged.messages.map { it.id })
        assertEquals("full reply", merged.messages.last().text)
    }

    @Test fun divergentLocalDraftSurvivesAuthoritativeSnapshotAndConflicts() {
        val state = MobileState(sessions = listOf(session("a", "server old", "1")), drafts = mapOf("a" to LocalDraft("a", "phone edit", "1", "1", true)))
        val merged = CacheReconciler.merge(state, snapshot(session("a", "desktop edit", "2")), "a")
        assertEquals("phone edit", merged.drafts.getValue("a").text)
        assertTrue(merged.drafts.getValue("a").conflict)
        assertEquals("desktop edit", merged.drafts.getValue("a").remoteText)
    }

    @Test fun snapshotPurgesUnauthorizedDataButRetainsOtherAuthorizedHistory() {
        val a = session("a", "", "0"); val b = session("b", "", "0")
        val state = MobileState(sessions = listOf(a, b, session("gone", "", "0")),
            messages = listOf(Message("a1", "a", role="user", text="cached", revision="1"), Message("old", "gone", role="user", text="secret", revision="1")),
            drafts = mapOf("gone" to LocalDraft("gone", "secret", "0", dirty=true)))
        val fresh = Message("b1", "b", role="assistant", text="fresh", revision="1")
        val merged = CacheReconciler.merge(state, snapshot(a, b, messages=listOf(fresh)), "b")
        assertEquals(setOf("a1", "b1"), merged.messages.map { it.id }.toSet())
        assertFalse(merged.drafts.containsKey("gone"))
    }

    @Test fun matchingRemoteDraftSettlesDirtyLocalDraft() {
        val state = MobileState(drafts = mapOf("a" to LocalDraft("a", "same", "1", "1", true)))
        val merged = CacheReconciler.merge(state, snapshot(session("a", "same", "2")), "a")
        assertFalse(merged.drafts.getValue("a").dirty)
        assertEquals("2", merged.drafts.getValue("a").baseRevision)
    }

    @Test fun snapshotOfOurOwnAutosaveKeepsSubsequentTypingEvenAfterRestart() {
        val start = session("a", "", "7")
        val first = CacheReconciler.mergeDraft(null, start).edited("Hello", start)
        val writing = CacheReconciler.awaitingDraftWrite(first, "Hello").edited("Hello there", start)
        val restored = WireCodec.json.decodeFromString<LocalDraft>(WireCodec.json.encodeToString(LocalDraft.serializer(), writing))
        val echo = CacheReconciler.mergeDraft(restored, session("a", "Hello", "8"))
        assertEquals("Hello there", echo.text)
        assertEquals("8", echo.baseRevision)
        assertTrue(echo.dirty)
        assertFalse(echo.conflict)
        assertEquals(echo, CacheReconciler.acknowledgeDraft(echo, "Hello", "8"))
        assertFalse(CacheReconciler.mergeDraft(echo, session("a", "Hello there", "9")).dirty)
    }

    @Test fun deletingBackToOriginalWhileSaveIsInFlightSurvivesAnOlderSnapshot() {
        val start = session("a", "", "1")
        val first = CacheReconciler.mergeDraft(null, start).edited("x", start)
        val deleted = CacheReconciler.awaitingDraftWrite(first, "x").edited("", start)
        val beforeReply = CacheReconciler.mergeDraft(deleted, start)
        val afterReply = CacheReconciler.mergeDraft(beforeReply, session("a", "x", "2"))
        assertEquals("", afterReply.text)
        assertTrue(afterReply.dirty)
        assertFalse(afterReply.conflict)
    }

    @Test fun attachmentOnlyRevisionKeepsDirtyTextAndTheNewDesktopAttachments() {
        val start = session("a", "Shared", "4")
        val phone = CacheReconciler.mergeDraft(null, start).edited("Rewritten on phone", start)
        val state = MobileState(sessions = listOf(start), drafts = mapOf("a" to phone))
        val updated = start.copy(draftRevision = "5", draftAttachmentCount = 1,
            draftAttachments = listOf(DraftAttachment("id", "notes.txt", "text", "text/plain", 2, "hash")))
        val merged = CacheReconciler.merge(state, snapshot(updated), "a")
        val draft = merged.drafts.getValue("a")
        assertEquals(updated.draftAttachments, merged.sessions.single().draftAttachments)
        assertTrue(draft.dirty)
        assertFalse(draft.conflict)
        assertEquals("5", draft.remoteRevision)
        assertEquals("Rewritten on phone", draft.text)
    }

    @Test fun realDesktopEditWithCommonPrefixStillRequiresAChoice() {
        val start = session("a", "Plan", "4")
        val written = CacheReconciler.awaitingDraftWrite(
            CacheReconciler.mergeDraft(null, start).edited("Plan A", start), "Plan A")
        val typing = written.edited("Plan ABC", start)
        val conflict = CacheReconciler.mergeDraft(typing, session("a", "Plan AB", "5"))
        assertTrue(conflict.conflict)
        assertEquals("Plan AB", conflict.remoteText)
        assertEquals("Plan ABC", conflict.text)
        // Even the same pending text cannot identify an echo several revisions later.
        assertTrue(CacheReconciler.mergeDraft(typing, session("a", "Plan A", "7")).conflict)
    }

    @Test fun legacyDirtyDraftKeepsItsBaselineThroughAnUnhydratedSummary() {
        val oldCache = """{"sessionId":"a","text":"phone","baseRevision":"3","dirty":true}"""
        val legacy = WireCodec.json.decodeFromString<LocalDraft>(oldCache)
        val previous = session("a", "desktop", "3")
        val summary = session("a", "", "4").copy(draftIncluded = false)
        val retained = CacheReconciler.mergeDraft(legacy, summary, previous)
        val hydrated = CacheReconciler.mergeDraft(retained, session("a", "desktop", "4"), summary)
        assertEquals("phone", hydrated.text)
        assertEquals("4", hydrated.remoteRevision)
        assertFalse(hydrated.conflict)
        assertTrue(hydrated.dirty)
    }

    @Test fun delayedDesktopClearAfterSendDoesNotRestoreSentTextOrConflictWithNextMessage() {
        val before = session("a", "Message one", "6")
        val cleared = CacheReconciler.afterAcceptedSend(CacheReconciler.mergeDraft(null, before), "Message one", "6")
        assertEquals("", CacheReconciler.mergeDraft(cleared, before).text)
        val typing = cleared.edited("Message two", before)
        val next = CacheReconciler.mergeDraft(typing, session("a", "", "7"))
        assertEquals("Message two", next.text)
        assertTrue(next.dirty)
        assertFalse(next.conflict)
        assertEquals(next, CacheReconciler.afterAcceptedSend(next, "Message one", "6"))
        assertTrue(CacheReconciler.mergeDraft(typing, session("a", "Desktop message", "8")).conflict)
        val typedBeforeReceipt = CacheReconciler.mergeDraft(null, before).edited("Message two", before)
        val clearBeforeReceipt = CacheReconciler.mergeDraft(typedBeforeReceipt, session("a", "", "7"))
        assertEquals(next, CacheReconciler.afterAcceptedSend(clearBeforeReceipt, "Message one", "6"))
    }

    @Test fun pagedSummaryKeepsAuthorizedSessionAndNeverOverwritesLocalDraft() {
        val first = session("first", "summary", "9").copy(draft = "", draftIncluded = false)
        val older = session("older", "server", "2")
        val state = MobileState(sessions = listOf(older, session("gone", "", "0")), drafts = mapOf(
            "first" to LocalDraft("first", "phone edit", "3", "3", true),
            "older" to LocalDraft("older", "cached", "2", "2", false),
            "gone" to LocalDraft("gone", "private", "0", "0", true),
        ))
        val snapshot = SyncSnapshot("cursor", sessions = listOf(first), sessionIds = listOf("first", "older"), nextSessionOffset = 50)
        val merged = CacheReconciler.merge(state, snapshot, null)
        assertEquals(setOf("first", "older"), merged.sessions.map { it.id }.toSet())
        assertEquals("phone edit", merged.drafts.getValue("first").text)
        assertFalse(merged.drafts.containsKey("gone"))
    }

    @Test fun authoritativeScopePrunesDirectAndIndirectPendingCommands() {
        fun command(id: String, params: JsonObject, sessionId: String? = null, projectId: String? = null) = PendingCommand(id, "test.$id", params, 1L, paramsDigest = "digest-$id", scopeVersion = "4", sessionId = sessionId, projectId = projectId)
        val kept = command("kept", buildJsonObject { put("sessionId", "allowed"); put("projectId", "project-a") }, "allowed", "project-a")
        val removedSession = command("session", buildJsonObject { put("sourceSessionId", "removed") }, "removed", "project-a")
        val removedProject = command("project", buildJsonObject { put("confirmProjectId", "project-b") }, "allowed", "project-b")
        val indirectApproval = command("approval", buildJsonObject { put("approvalId", "opaque"); put("answers", buildJsonObject { put("secret", "private answer") }) }, "removed", "project-a")
        val unscoped = command("unscoped", buildJsonObject { put("value", "safe") })

        assertEquals(
            listOf("kept", "unscoped"),
            CacheReconciler.retainAuthorizedCommands(listOf(kept, removedSession, removedProject, indirectApproval, unscoped), setOf("allowed"), setOf("project-a"), "4").map { it.commandId },
        )
    }

    @Test fun pendingCommandPersistenceOmitsSensitiveParameters() {
        val command = PendingCommand("id", "approvals.answer", buildJsonObject { put("answers", buildJsonObject { put("secret", "private answer") }) }, 1L, paramsDigest = "digest", scopeVersion = "3", sessionId = "session")
        val encoded = WireCodec.json.encodeToString(PendingCommand.serializer(), command)
        assertFalse(encoded.contains("private answer"))
        assertFalse(encoded.contains("answers"))
        assertEquals(JsonObject(emptyMap()), WireCodec.json.decodeFromString(PendingCommand.serializer(), encoded).params)
    }

    @Test fun sendCleanupEvidenceRoundTripsAcrossProcessDeathWithoutPersistingRawPrompt() {
        val desktop = PairedDesktop("desk", "Desktop", "dev-1", "Phone", "cert", "spki", listOf("wss://desk/mobile/v1"), "conn", "act", 1)
        val image1 = LocalAttachment("img-1", "s1", "a.png", "image/png", 100, "h1", 10, 10, false, remoteAttachmentId = "rem-1", remoteStatus = "ready", reviewedAt = 1L)
        val image2 = LocalAttachment("img-2", "s1", "b.png", "image/png", 100, "h2", 10, 10, false, remoteAttachmentId = "rem-2", remoteStatus = "ready", reviewedAt = 1L)
        val sendCommand = PendingCommand(
            commandId = "cmd-1",
            method = "sessions.send",
            params = buildJsonObject { put("text", "secret prompt text"); put("expectedDraftRevision", "4") },
            createdAt = 10L,
            status = "pending",
            scopeVersion = "scope-1",
            sessionId = "s1",
            deviceId = "dev-1",
            expectedDraftRevision = "4",
            submittedTextHash = draftHash("secret prompt text"),
            submittedAttachments = listOf(SubmittedAttachmentRef("img-1", "rem-1")),
        )
        val encoded = WireCodec.json.encodeToString(PendingCommand.serializer(), sendCommand)
        assertFalse(encoded.contains("secret prompt text"))
        val restored = WireCodec.json.decodeFromString(PendingCommand.serializer(), encoded)
        assertEquals(JsonObject(emptyMap()), restored.params)
        assertEquals("4", restored.expectedDraftRevision)
        assertEquals(draftHash("secret prompt text"), restored.submittedTextHash)
        assertEquals(listOf(SubmittedAttachmentRef("img-1", "rem-1")), restored.submittedAttachments)

        val before = MobileState(
            desktop = desktop,
            sessions = listOf(session("s1", "secret prompt text", "4")),
            drafts = mapOf("s1" to LocalDraft("s1", "secret prompt text", "4", "4", dirty = true)),
            attachments = listOf(image1, image2),
            pendingCommands = listOf(restored),
        )
        val settled = CacheReconciler.settleAcceptedSend(before, restored, currentScopeVersion = "scope-1", nextPendingStatus = null)
        assertFalse(settled.needsLegacyReview)
        assertTrue(settled.state.pendingCommands.isEmpty())
        assertEquals("", settled.state.drafts.getValue("s1").text)
        assertEquals(listOf("img-2"), settled.state.attachments.map(LocalAttachment::id))
        assertEquals(setOf("img-1"), settled.blobsToDelete)

        // Repeated reply is idempotent.
        val repeated = CacheReconciler.settleAcceptedSend(settled.state, restored, currentScopeVersion = "scope-1", nextPendingStatus = null)
        assertTrue(repeated.blobsToDelete.isEmpty())
        assertEquals(listOf("img-2"), repeated.state.attachments.map(LocalAttachment::id))

        // Changed text and replaced remote attachment survive post-acceptance cleanup.
        val editedState = before.copy(
            drafts = mapOf("s1" to LocalDraft("s1", "newer edited draft", "4", "4", dirty = true)),
            attachments = listOf(image1.copy(remoteAttachmentId = "rem-replaced"), image2),
        )
        val editedSettled = CacheReconciler.settleAcceptedSend(editedState, restored, currentScopeVersion = "scope-1", nextPendingStatus = null)
        assertEquals("newer edited draft", editedSettled.state.drafts.getValue("s1").text)
        assertEquals(listOf("img-1", "img-2"), editedSettled.state.attachments.map(LocalAttachment::id))
        assertTrue(editedSettled.blobsToDelete.isEmpty())

        // Narrower scope prevents applying old cleanup evidence across grants.
        val narrowScope = CacheReconciler.settleAcceptedSend(before, restored, currentScopeVersion = "scope-2", nextPendingStatus = null)
        assertEquals("secret prompt text", narrowScope.state.drafts.getValue("s1").text)
        assertEquals(2, narrowScope.state.attachments.size)
        assertTrue(narrowScope.blobsToDelete.isEmpty())

        // Legacy pending command without evidence decodes with nulls, retains local work and flags review.
        val legacyJson = """{"commandId":"legacy-1","method":"sessions.send","createdAt":5,"status":"pending","scopeVersion":"scope-1","sessionId":"s1"}"""
        val legacy = WireCodec.json.decodeFromString(PendingCommand.serializer(), legacyJson)
        assertNull(legacy.expectedDraftRevision)
        assertNull(legacy.submittedTextHash)
        assertNull(legacy.submittedAttachments)
        val legacySettled = CacheReconciler.settleAcceptedSend(before.copy(pendingCommands = listOf(legacy)), legacy, currentScopeVersion = "scope-1", nextPendingStatus = null)
        assertTrue(legacySettled.needsLegacyReview)
        assertEquals("secret prompt text", legacySettled.state.drafts.getValue("s1").text)
        assertEquals(2, legacySettled.state.attachments.size)
        assertTrue(legacySettled.blobsToDelete.isEmpty())

        // Empty list proves zero submitted images and clears matching text without legacy review.
        val textOnly = restored.copy(submittedAttachments = emptyList())
        val textOnlySettled = CacheReconciler.settleAcceptedSend(before, textOnly, currentScopeVersion = "scope-1", nextPendingStatus = "accepted")
        assertFalse(textOnlySettled.needsLegacyReview)
        assertEquals("accepted", textOnlySettled.state.pendingCommands.single().status)
        assertEquals("", textOnlySettled.state.drafts.getValue("s1").text)
        assertEquals(2, textOnlySettled.state.attachments.size)
    }

    @Test fun historyMergeKeepsOldestBoundaryAcrossRefreshExhaustionAndDisjointPages() {
        // 250 chronological messages split into 3 pages: newest (151..250), middle (51..150), oldest (1..50).
        val all = (1..250).map { i -> Message("m-$i", "s1", role = "assistant", text = "Line $i", revision = "1", time = i.toLong() * 1000) }
        val pageNewest = all.subList(150, 250) // cursor -> "m-151"
        val pageMiddle = all.subList(50, 150)  // cursor -> "m-51"
        val pageOldest = all.subList(0, 50)    // cursor -> null (exhausted)
        val activityRow = Message("act-1", "s1", role = "assistant", kind = "tool", text = "Tool run", revision = "1", time = 500)

        // 1) Initial load of newest page + activity row stays separate.
        val r1 = CacheReconciler.mergeHistoryPage(listOf(activityRow), emptyMap(), "s1", pageNewest, "m-151", requestedBefore = null)
        assertEquals(HistoryBoundary.Cursor("m-151"), r1.boundaries["s1"])
        assertEquals("m-151", r1.messagesBeforeMap()["s1"])
        assertTrue(r1.messages.any { it.id == "act-1" })

        // 2) Load older page 2 (m-51..m-150) -> cursor advances to m-51.
        val r2 = CacheReconciler.mergeHistoryPage(r1.messages, r1.boundaries, "s1", pageMiddle, "m-51", requestedBefore = "m-151")
        assertEquals(HistoryBoundary.Cursor("m-51"), r2.boundaries["s1"])
        assertEquals(200, r2.messages.count { it.isConversationMessage() })

        // 3) Status refresh arrives with newest page (and a newly pushed message m-251) -> MUST NOT rewind cursor back to m-151!
        val pushed = Message("m-251", "s1", role = "assistant", text = "New push", revision = "1", time = 251_000)
        val snap = SyncSnapshot(
            cursor = "cur-1",
            sessions = listOf(session("s1", "", "0")),
            messages = pageNewest,
            messagesBefore = "m-151",
            cacheEpoch = "e1",
        )
        val currentBeforeRefresh = MobileState(
            sessions = listOf(session("s1", "", "0")),
            messages = r2.messages + pushed,
            historyBoundaries = r2.boundaries,
            messagesBefore = r2.messagesBeforeMap(),
            cacheEpoch = "e1",
        )
        val refreshed = CacheReconciler.merge(currentBeforeRefresh, snap, selectedSessionId = "s1")
        assertEquals(HistoryBoundary.Cursor("m-51"), refreshed.boundaries["s1"])
        assertEquals("m-51", refreshed.messagesBeforeMap()["s1"])
        assertEquals(201, refreshed.messages.count { it.isConversationMessage() })
        assertTrue(refreshed.messages.any { it.id == "m-251" })

        // 4) Load oldest page 3 (m-1..m-50, before = null) -> boundary becomes Exhausted.
        val r3 = CacheReconciler.mergeHistoryPage(refreshed.messages, refreshed.boundaries, "s1", pageOldest, null, requestedBefore = "m-51")
        assertEquals(HistoryBoundary.Exhausted, r3.boundaries["s1"])
        assertNull(r3.messagesBeforeMap()["s1"])
        assertEquals(251, r3.messages.count { it.isConversationMessage() })

        // 5) Another status refresh with overlapping newest page preserves Exhausted (does NOT resurrect Earlier button!).
        val refreshedExhausted = CacheReconciler.merge(
            currentBeforeRefresh.copy(messages = r3.messages, historyBoundaries = r3.boundaries, messagesBefore = r3.messagesBeforeMap()),
            snap,
            selectedSessionId = "s1",
        )
        assertEquals(HistoryBoundary.Exhausted, refreshedExhausted.boundaries["s1"])
        assertNull(refreshedExhausted.messagesBeforeMap()["s1"])

        // 6) Disjoint refresh (newest page does not overlap existing rows) replaces with fresh rows & fresh cursor.
        val disjointPage = (300..350).map { i -> Message("m-$i", "s1", role = "assistant", text = "Far $i", revision = "1", time = i.toLong() * 1000) }
        val disjoint = CacheReconciler.mergeHistoryPage(r3.messages, r3.boundaries, "s1", disjointPage, "m-300", requestedBefore = null)
        assertEquals(HistoryBoundary.Cursor("m-300"), disjoint.boundaries["s1"])
        assertEquals(51, disjoint.messages.count { it.isConversationMessage() })

        // 7) Snapshot omitting s1 removes s1's cursor & boundary.
        val prunedSnap = SyncSnapshot(cursor = "cur-2", sessions = listOf(session("s2", "", "0")), sessionIds = listOf("s2"))
        val pruned = CacheReconciler.merge(currentBeforeRefresh, prunedSnap, selectedSessionId = null)
        assertFalse(pruned.boundaries.containsKey("s1"))
        assertFalse(pruned.messagesBeforeMap().containsKey("s1"))
    }

    @Test fun catalogHydrationTrackerAdvancesPastMissingIdsAndPreservesLegacyOffset() {
        // 50 missing IDs before 1 real item: single batch resolves all 50 missing IDs without re-requesting them!
        val missing50 = (1..50).map { "gone-$it" }
        val allIds = missing50 + "real-51"
        val tracker = CatalogHydrationTracker("dev-1", 1L, 1L, 1L, allIds, alreadyLoaded = emptySet(), initialLegacyOffset = null)

        val batch1 = tracker.nextBatch(50)
        assertEquals(missing50, batch1)
        // Server returns all 50 as missing PLUS an unrequested ID that must be ignored!
        val u1 = tracker.recordBatch(batch1, returnedIds = setOf("unrequested-999"), missingIds = missing50.toSet() + "unrequested-missing")
        assertFalse(u1.stalled)
        assertEquals(emptySet<String>(), u1.acceptedIds)
        assertEquals(50, u1.missingIds.size)
        assertEquals(1, u1.remaining)

        val batch2 = tracker.nextBatch(50)
        assertEquals(listOf("real-51"), batch2)
        val u2 = tracker.recordBatch(batch2, returnedIds = setOf("real-51"), missingIds = emptySet())
        assertFalse(u2.stalled)
        assertEquals(0, u2.remaining)
        assertTrue(tracker.nextBatch(50).isEmpty())

        // No-progress response stalls explicitly without looping forever.
        val stalledTracker = CatalogHydrationTracker("dev-1", 1L, 2L, 2L, listOf("x1", "x2"), emptySet(), null)
        val stalledUpdate = stalledTracker.recordBatch(stalledTracker.nextBatch(50), emptySet(), emptySet())
        assertTrue(stalledUpdate.stalled)
        assertEquals(2, stalledUpdate.remaining)

        // Legacy offset paging across 2,100 rows retains continuation offset across Load more and stops repeating offset.
        val legacy = CatalogHydrationTracker("dev-1", 1L, 3L, 3L, initialSessionIds = null, alreadyLoaded = emptySet(), initialLegacyOffset = 50)
        assertFalse(legacy.usesBatch)
        var offset = 50
        repeat(41) {
            val next = if (offset + 50 < 2100) offset + 50 else null
            val res = legacy.recordLegacyPage(offset, next, loadedCount = offset + 50, addedNewCount = 50)
            assertFalse(res.stalled)
            assertEquals(next, legacy.legacyNextOffset)
            offset += 50
        }
        assertNull(legacy.legacyNextOffset)
        assertEquals(0, legacy.remainingCount(2100))

        // Repeating/non-advancing legacy offset stalls explicitly.
        val legacyRepeat = CatalogHydrationTracker("dev-1", 1L, 4L, 4L, null, emptySet(), 100)
        val repeatRes = legacyRepeat.recordLegacyPage(requestedOffset = 100, nextOffset = 100, loadedCount = 100, addedNewCount = 0)
        assertTrue(repeatRes.stalled)
        assertEquals(100, legacyRepeat.legacyNextOffset)
    }
}
