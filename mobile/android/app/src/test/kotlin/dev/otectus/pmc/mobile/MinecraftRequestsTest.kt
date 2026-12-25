package dev.otectus.pmc.mobile

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.yield
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MinecraftRequestsTest {
    @Test fun answersThatArriveInReverseOrderKeepTheNewestQuestion() = runBlocking {
        val query = McQuery<String>(); val first = CompletableDeferred<String>(); val second = CompletableDeferred<String>(); val cancelled = mutableListOf<String>(); val ids = mutableListOf<String>()
        var subject = "one"
        launch(Dispatchers.Unconfined) { query.run({ subject }, { cancelled += it }) { ids += it; first.await() } }
        subject = "two"
        launch(Dispatchers.Unconfined) { query.run({ subject }, { cancelled += it }) { ids += it; second.await() } }
        second.complete("answer two"); yield()
        first.complete("answer one"); yield()
        assertEquals("answer two", query.value); assertTrue(query.current("two")); assertFalse(query.busy)
        assertEquals("the replaced request is stopped on the desktop", listOf(ids[0]), cancelled)
    }
    @Test fun anAnswerAboutAnotherTargetIsDroppedAndAChangedInputMakesTheShownOneStale() = runBlocking {
        val query = McQuery<String>(); val slow = CompletableDeferred<String>(); var subject = "pack A"
        val job = launch(Dispatchers.Unconfined) { query.run({ subject }, {}) { slow.await() } }
        subject = "pack B"; slow.complete("A"); job.join()
        assertNull(query.value)
        query.run({ subject }, {}) { "B" }
        assertTrue(query.current("pack B")); assertFalse(query.current("pack B, other permission"))
        assertEquals("B", query.value)
    }
    @Test fun aFailureLeavesNothingToAttachAndLeavingTheScreenStopsTheDesktop() = runBlocking {
        val query = McQuery<String>(); val cancelled = mutableListOf<String>()
        query.run({ "x" }, {}) { "good" }
        query.run({ "x" }, { cancelled += it }) { error("no longer there") }
        assertNull(query.value); assertEquals("no longer there", query.error); assertFalse(query.current("x")); assertEquals(1, cancelled.size)
        val job = launch(Dispatchers.Unconfined) { query.run({ "x" }, { cancelled += it }) { CompletableDeferred<String>().await() } }
        assertTrue(query.busy); job.cancel(); job.join()
        assertFalse(query.busy); assertEquals(2, cancelled.size)
    }

    private val schema = Json.parseToJsonElement("""{"type":"object","required":["resourceId","mode","linkId"],"properties":{
        "linkId":{"type":"string"},"baselineLinkId":{"type":"string"},"resourceId":{"type":"string","description":"Which file"},"mode":{"type":"string","enum":["fast","full"]},
        "strict":{"type":"boolean"},"mods":{"type":"array","items":{"type":"string"}},"limit":{"type":"integer"},"verbose":{"type":"boolean"}}}""") as JsonObject
    @Test fun formsComeFromTheDesktopsOwnSchema() {
        val inputs = inputsOf(schema)
        assertEquals(listOf("linkId", "baselineLinkId", "resourceId", "mode", "strict", "mods", "limit"), inputs.map { it.name })
        assertEquals("Baseline link id", inputs[1].title)
        val empty = argumentsOf(inputs, emptyMap(), "L1")
        assertEquals("""{"linkId":"L1","mode":"fast"}""", empty.toString())
        assertEquals(listOf("resourceId"), missingInputs(inputs, empty).map { it.name })
        assertEquals("""{"baselineLinkId":"L2","resourceId":"a:b","mode":"full","strict":true,"mods":["x","y"],"limit":5}""",
            argumentsOf(inputs, mapOf("linkId" to NO_LINK, "baselineLinkId" to "L2", "resourceId" to " a:b ", "mode" to "full", "strict" to "true", "mods" to "x, y\n", "limit" to "5"), "L1").toString())
    }
    @Test fun aProfileFormSendsOnlyWhatWasEdited() {
        val before = mapOf("label" to "Mine", "notes" to "Keep", "defaultMcVersion" to "")
        assertEquals(emptyMap<String, String>() to emptyList<String>(), profileChanges(before, before))
        assertEquals(mapOf("defaultMcVersion" to "1.21.1") to listOf("notes"), profileChanges(before, before + mapOf("notes" to " ", "defaultMcVersion" to "1.21.1 ")))
    }

    private fun answer(text: String) = Json.parseToJsonElement(text)
    @Test fun onlyAConfirmedChangeCountsAsSaved() {
        fun result(status: String, vararg states: String) = answer("""{"changeSetId":"c","status":"$status","results":[${states.joinToString(",") { """{"index":0,"outcome":{"state":"$it","message":"$it happened"}}""" }}]}""")
        assertEquals(ChangeOutcome.Applied, ChangeOutcome.of(result("applied", "committed")))
        assertEquals(ChangeOutcome.Partial("failed happened"), ChangeOutcome.of(result("partial", "committed", "failed")))
        assertEquals(ChangeOutcome.Failed("failed happened"), ChangeOutcome.of(result("failed", "failed")))
        assertTrue(ChangeOutcome.of(result("unknown", "unknown")) is ChangeOutcome.Unknown)
        assertTrue("an aggregate its operations contradict is not trusted", ChangeOutcome.of(result("applied", "committed", "unknown")) is ChangeOutcome.Unknown)
        assertTrue(ChangeOutcome.of(null) is ChangeOutcome.Unknown); assertTrue(ChangeOutcome.of(answer("{}")) is ChangeOutcome.Unknown)
        assertEquals(ChangeOutcome.Applied, ChangeOutcome.ofProposal(answer("""{"review":{"status":"pending"},"applied":{"status":"applied","results":[{"outcome":{"state":"committed"}}]}}""")))
        assertTrue(ChangeOutcome.ofProposal(answer("""{"status":"pending"}""")) is ChangeOutcome.Proposed)
        assertTrue(ChangeOutcome.ofFailure(IllegalStateException("stale")) is ChangeOutcome.Failed)
    }
    @Test fun anUnknownSaveIsSettledByWhatTheFileHolds() {
        val unknown = ChangeOutcome.Unknown("")
        assertEquals(ChangeOutcome.Applied, settle(unknown, "new", "new"))
        assertEquals(unknown, settle(unknown, "new", "old")); assertEquals(unknown, settle(unknown, "new", null))
        assertEquals(ChangeOutcome.Failed("x"), settle(ChangeOutcome.Failed("x"), "new", "new"))
    }
}
