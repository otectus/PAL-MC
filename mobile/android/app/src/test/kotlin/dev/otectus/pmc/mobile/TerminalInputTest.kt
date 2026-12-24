package dev.otectus.pmc.mobile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class TerminalInputTest {
    @Test fun compositionIsDeferredThenCommittedExactlyOnce() {
        assertEquals(TerminalInputEdit("", 0, ""), terminalInputEdit("", "echo", compositionStart = 0))
        assertEquals(TerminalInputEdit("echo", 0, "echo"), terminalInputEdit("", "echo", compositionStart = null))
        assertEquals(TerminalInputEdit("echo", 0, ""), terminalInputEdit("echo", "echo", compositionStart = null))
    }

    @Test fun committedPrefixPrecedesActiveComposition() {
        assertEquals(TerminalInputEdit("echo ", 0, "echo "), terminalInputEdit("", "echo again", compositionStart = 5))
        assertEquals(TerminalInputEdit("echo again", 0, "again"), terminalInputEdit("echo ", "echo again", compositionStart = null))
    }

    @Test fun sendCanFlushPreeditBeforeEnterAndEditsReconcileFromBaseline() {
        assertEquals(TerminalInputEdit("echo UX20", 0, "echo UX20"), terminalInputEdit("", "echo UX20", compositionStart = null))
        assertEquals(TerminalInputEdit("echo UX21", 1, "1"), terminalInputEdit("echo UX20", "echo UX21", compositionStart = null))
    }

    @Test fun supplementaryCharacterReplacementUsesOneTerminalBackspace() {
        assertEquals(TerminalInputEdit("echo 😃", 1, "😃"), terminalInputEdit("echo 😀", "echo 😃", compositionStart = null))
        assertEquals(TerminalInputEdit("", 0, ""), terminalInputEdit("", "😀", compositionStart = 1))
    }

    @Test fun retentionResetsQueueHistoryAndLeaseAcrossTerminalSwitchAndRotation() {
        val retention = TerminalRetention()
        val leaseA = dev.otectus.pmc.mobile.data.TerminalLease("la", 1, "1", 5)
        val ownerA = retention.inputController.bind("term-a", leaseA, "dev-1", attachGeneration = 1)!!
        retention.history.value = dev.otectus.pmc.mobile.data.TerminalHistorySnapshot("term-a", 1, "A scrollback")
        assertTrue(retention.inputController.enqueue(ownerA, dev.otectus.pmc.mobile.data.TerminalKeys.text("ls")))
        assertTrue(retention.history.value!!.matches("term-a", 1))

        // Switch attachment generation: history snapshot for A no longer matches and old owner cannot enqueue.
        retention.attachGeneration = 2
        retention.inputController.clear()
        assertEquals(0, retention.inputController.pendingSize)
        assertEquals(false, retention.history.value!!.matches("term-b", 2))
        assertEquals(false, retention.inputController.enqueue(ownerA, dev.otectus.pmc.mobile.data.TerminalKeys.paste("late paste")))
    }
}
