package dev.otectus.pmc.mobile.data

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TerminalClientTest {
    private fun json(text: String) = Json.parseToJsonElement(text).jsonObject

    @Test fun snapshotThenDeltaUpdatesOnlyChangedRows() {
        val screen = TerminalFrames.snapshot(json("""{"rows":3,"cols":20,"lines":[[[0,"$ ls",-1,-1,0]],[],[[2,"日本",33,-1,1]]],"cursor":[0,4,1],"alt":false,"revision":7}"""))
        assertEquals(3, screen.rows); assertEquals(7L, screen.revision); assertEquals("$ ls", TerminalScreen.plain(screen.lines[0]))
        assertTrue(screen.lines[2][0].bold); assertEquals("  日本", TerminalScreen.plain(screen.lines[2]))
        val next = TerminalFrames.apply(screen, json("""{"id":"t","base":7,"rev":8,"full":false,"rows":3,"cols":20,"cursor":[1,2,1],"alt":false,"changed":{"1":[[0,"ok",-1,-1,0]]}}""")) !!
        assertEquals(8L, next.revision); assertEquals("ok", TerminalScreen.plain(next.lines[1])); assertEquals("$ ls", TerminalScreen.plain(next.lines[0])); assertEquals(1, next.cursorRow)
    }

    @Test fun aMissedFrameMeansAttachAgainInsteadOfGuessing() {
        val screen = TerminalFrames.snapshot(json("""{"rows":2,"cols":10,"lines":[[],[]],"cursor":[0,0,1],"revision":3}"""))
        assertNull(TerminalFrames.apply(screen, json("""{"base":5,"rev":6,"full":false,"rows":2,"cols":10,"cursor":[0,0,1],"changed":{}}""")))
        assertNull(TerminalFrames.apply(null, json("""{"base":3,"rev":4,"full":false,"rows":2,"cols":10,"cursor":[0,0,1],"changed":{}}""")))
        // A resize arrives as a different row count: attach again for the whole screen.
        assertNull(TerminalFrames.apply(screen, json("""{"base":3,"rev":4,"full":false,"rows":5,"cols":10,"cursor":[0,0,1],"changed":{}}""")))
        // A full frame always replaces the screen.
        assertEquals(2, TerminalFrames.apply(screen, json("""{"base":1,"rev":9,"full":true,"rows":2,"cols":10,"cursor":[0,0,1],"lines":[[],[[0,"x",-1,-1,0]]]}"""))!!.lines.size)
    }

    @Test fun aLostAcknowledgementIsResolvedByStatusNeverByResendingBlindly() {
        assertEquals(InputRecovery.Accepted, InputRecovery.decide(json("""{"current":true,"lastSequence":4}"""), 4))
        assertEquals(InputRecovery.Resend, InputRecovery.decide(json("""{"current":true,"lastSequence":3}"""), 4))
        assertTrue(InputRecovery.decide(json("""{"current":false,"lastSequence":null}"""), 4) is InputRecovery.Abandon)
        assertTrue(InputRecovery.decide(json("""{"current":true}"""), 4) is InputRecovery.Abandon)
    }

    @Test fun leasesAndKeysHaveTheWireShapes() {
        val lease = TerminalLease.from(json("""{"leaseId":"l","epoch":2,"controllerRevision":"5","lastSequence":0}"""))!!
        assertEquals(2, lease.epoch); assertEquals("5", lease.controllerRevision)
        assertNull(TerminalLease.from(json("""{"epoch":2}""")))
        // Another shape is not a lease, and a run that is not one is left out of its line.
        assertNull(TerminalLease.from(json("""{"leaseId":{},"epoch":2}"""))); assertNull(TerminalLease.from(json("""{"leaseId":"l","epoch":[2]}""")))
        assertEquals(listOf("ok", ""), TerminalFrames.line(json("""{"line":[null,"x",{},[1,2],[0,"ok",-1,-1,0],[{},[],null,{},[]]]}""").getValue("line") as JsonArray).map { it.text })
        assertEquals(json("""{"key":"up","mods":4}"""), TerminalKeys.key("up", TerminalKeys.CTRL))
        assertEquals(json("""{"char":99,"mods":4}"""), TerminalKeys.char('c'.code, TerminalKeys.CTRL))
    }

    @Test fun negotiationKeepsTheDesktopsRoleAndOperations() {
        val negotiated = OwnerNegotiation.parse(json("""{"role":"owner","storedRole":"owner","operations":["terminal.create","workbench.roots"],"access":{"summary":"Host access"}}"""))!!
        assertEquals("owner", negotiated.role); assertTrue("terminal.create" in negotiated.operations)
        assertNull(OwnerNegotiation.parse(json("""{"role":"admin","operations":[]}""")))
        assertNull(OwnerNegotiation.parse(json("""{"role":"owner"}""")))
        assertTrue(OwnerNegotiation.FEATURE in OwnerNegotiation.CLIENT_FEATURES)
        assertTrue(OwnerNegotiation.MINECRAFT_FEATURE in OwnerNegotiation.CLIENT_FEATURES)
        assertTrue("provider.inference.v1" in OwnerNegotiation.CLIENT_FEATURES)
        assertTrue("provider.bridge.v1" in OwnerNegotiation.CLIENT_FEATURES)
    }

    @Test fun terminalInputControllerIsolatesLeasesSequencesAndRetiredDrains() {
        val controller = TerminalInputController(maxBatchSize = 64)
        val leaseA = TerminalLease("lease-a", epoch = 1, controllerRevision = "1", lastSequence = 3)
        val ownerA = controller.bind("term-a", leaseA, "device-1", attachGeneration = 1)!!
        assertTrue(controller.enqueue(ownerA, TerminalKeys.text("from-a-1")))
        assertTrue(controller.enqueue(ownerA, TerminalKeys.text("from-a-2")))
        assertTrue(controller.beginDrain(ownerA))
        val batchA = controller.nextBatch(ownerA)!!
        assertEquals("term-a", batchA.owner.terminalId)
        assertEquals(4L, batchA.sequence)
        assertEquals(2, batchA.events.size)

        // Queue another batch on A while first acknowledgement is held, then detach and acquire B.
        assertTrue(controller.enqueue(ownerA, TerminalKeys.text("unsent-a")))
        controller.clear()
        assertEquals(0, controller.pendingSize)
        assertNull(controller.nextBatch(ownerA))

        val leaseB = TerminalLease("lease-b", epoch = 1, controllerRevision = "1", lastSequence = 0)
        val ownerB = controller.bind("term-b", leaseB, "device-1", attachGeneration = 2)!!
        assertTrue(controller.enqueue(ownerB, TerminalKeys.text("from-b")))
        assertTrue(controller.beginDrain(ownerB))

        // Late acknowledgement, abandon and finishDrain from retired A coroutine must not touch B.
        assertEquals(false, controller.markAccepted(batchA))
        assertEquals(false, controller.abandon(ownerA))
        assertEquals(false, controller.clearPending(ownerA))
        controller.finishDrain(ownerA)
        assertEquals(0L, controller.lastSequence)
        assertTrue(controller.isDraining)

        // B drains only its own event starting from its own sequence (1).
        val batchB = controller.nextBatch(ownerB)!!
        assertEquals("term-b", batchB.owner.terminalId)
        assertEquals(1L, batchB.sequence)
        assertEquals(listOf(TerminalKeys.text("from-b")), batchB.events)
        assertTrue(controller.markAccepted(batchB))
        assertEquals(1L, controller.lastSequence)
        controller.finishDrain(ownerB)

        // Re-acquiring a new lease on the SAME terminal ID also retires the prior lease generation.
        val leaseB2 = TerminalLease("lease-b2", epoch = 2, controllerRevision = "2", lastSequence = 0)
        val ownerB2 = controller.bind("term-b", leaseB2, "device-1", attachGeneration = 2)!!
        assertEquals(false, controller.isCurrent(ownerB))
        assertEquals(false, controller.enqueue(ownerB, TerminalKeys.text("stale-paste")))
        assertTrue(controller.enqueue(ownerB2, TerminalKeys.text("fresh")))
        assertTrue(controller.beginDrain(ownerB2))
        assertEquals(1L, controller.nextBatch(ownerB2)!!.sequence)
    }

    @Test fun terminalHistorySnapshotMatchesOnlyItsOriginatingAttachment() {
        val snapA = TerminalHistorySnapshot("term-a", attachGeneration = 1, text = "scrollback-a\nscreen-a")
        assertTrue(snapA.matches("term-a", 1))
        assertEquals(false, snapA.matches("term-b", 1))
        assertEquals(false, snapA.matches("term-a", 2))
    }
}
