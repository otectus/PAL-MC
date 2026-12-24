package dev.otectus.pmc.mobile

import dev.otectus.pmc.mobile.protocol.Agent
import dev.otectus.pmc.mobile.protocol.ApprovalOption
import dev.otectus.pmc.mobile.protocol.ApprovalQuestion
import dev.otectus.pmc.mobile.protocol.Session
import dev.otectus.pmc.mobile.protocol.Message
import dev.otectus.pmc.mobile.data.SessionScrollPosition
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class InteractionStateTest {
    @Test fun restoredConversationPositionUsesStableMessageAnchor() {
        fun message(id: String) = Message(id, "session", role = "assistant", text = id, revision = "1")
        val position = SessionScrollPosition("session", anchorMessageId = "middle", itemIndex = 1, offset = 24, following = false)
        assertEquals(2, restoredScrollIndex(position, listOf(message("first"), message("middle")), hasOlder = true))
        assertEquals(3, restoredScrollIndex(position, listOf(message("older"), message("first"), message("middle")), hasOlder = true))
    }

    @Test fun missingScrollAnchorFallsBackToBoundedSavedIndex() {
        val position = SessionScrollPosition("session", anchorMessageId = "forgotten", itemIndex = 40, following = false)
        val messages = listOf(Message("current", "session", role = "assistant", text = "current", revision = "1"))
        assertEquals(1, restoredScrollIndex(position, messages, hasOlder = false))
        assertEquals(0, restoredScrollIndex(position.copy(following = true), messages, hasOlder = false))
    }

    @Test fun activeAgentsOverrideIdleSessionStatus() {
        val session = Session("s", "codex", "Work", status = "idle", agents = listOf(
            Agent("a", "Builder", status = "running"),
            Agent("b", "Done", status = "completed"),
        ))
        assertEquals(1, session.activeAgentCount())
        assertEquals(SessionLabel(plural = R.plurals.session_agents, count = 1), sessionLabel(session))
        assertEquals(SessionLabel(plural = R.plurals.session_inputs, count = 1), sessionLabel(session, 1))
    }

    @Test fun multiSelectKeepsOptionsAndOneOtherAnswer() {
        val question = ApprovalQuestion("q", "Targets?", options = listOf(ApprovalOption("A"), ApprovalOption("B")), multiSelect = true)
        val selected = selectQuestionOption(question, emptyList(), "A", true)
        assertEquals(listOf("A", "custom"), updateQuestionOther(question, selected, "custom"))
        assertEquals(listOf("A", "B"), selectQuestionOption(question, listOf("A"), "B", true))
        assertEquals("custom", questionOtherValue(question, listOf("A", "custom")))
    }

    @Test fun optionalQuestionAllowsEmptyButRequiredQuestionExplainsError() {
        assertNull(questionError(ApprovalQuestion("q", "Optional?", required = false), emptyList()))
        assertEquals(R.string.required_choice, questionError(ApprovalQuestion("q", "Required?"), emptyList()))
        assertEquals(R.string.required_choices, questionError(ApprovalQuestion("q", "Many?", multiSelect = true), emptyList()))
    }

    @Test fun approvalOriginNamesTheConversationItsAgentAndTheDelegatingParent() {
        val parent = Session(id = "parent", provider = "ollama", title = "Plan the release", status = "working")
        val child = Session(id = "child", provider = "codex", title = "Run the checks", status = "waiting", parentId = "parent",
            agents = listOf(dev.otectus.pmc.mobile.protocol.Agent(id = "ref-1", name = "Scout", status = "waiting")))
        val approval = dev.otectus.pmc.mobile.protocol.Approval(id = "a", sessionId = "child", parentSessionIds = listOf("parent"), kind = "provider",
            title = "Run npm test", choices = listOf("allow", "deny"), revision = "1", digest = "d", canAnswer = true, agentId = "ref-1")
        val state = dev.otectus.pmc.mobile.data.MobileState(sessions = listOf(parent, child))
        assertEquals(RequestOrigin("Run the checks", "Scout", "Plan the release"), requestOrigin(state, approval))
        assertEquals(RequestOrigin(null, null, null), requestOrigin(dev.otectus.pmc.mobile.data.MobileState(), approval.copy(agentId = null, parentSessionIds = emptyList())))
    }
}
