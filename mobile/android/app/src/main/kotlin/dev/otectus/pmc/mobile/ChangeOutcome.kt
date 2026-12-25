package dev.otectus.pmc.mobile

import dev.otectus.pmc.mobile.data.CommandPendingException
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/**
 * What the desktop says became of a change set. A completed request only means the desktop answered; whether the files
 * changed is in the answer. Anything this app does not recognize counts as unknown, never as applied.
 */
internal sealed interface ChangeOutcome {
    /** What the desktop said about the operations that did not go through. */
    val detail: String
    data object Applied : ChangeOutcome { override val detail = "" }
    data class Partial(override val detail: String) : ChangeOutcome
    data class Failed(override val detail: String) : ChangeOutcome
    data class Unknown(override val detail: String) : ChangeOutcome
    /** Nothing was applied yet: the change waits for a review. */
    data class Proposed(override val detail: String = "") : ChangeOutcome

    companion object {
        /** Reads the answer of `workbench.changes.apply`, or the `applied` part of a proposal that applies at once. */
        fun of(answer: JsonElement?): ChangeOutcome {
            val result = answer as? JsonObject ?: return Unknown("")
            val outcomes = result.list("results").map { it.obj("outcome")?.str("state") to it.obj("outcome")?.str("message") }
            val detail = outcomes.filter { it.first != "committed" }.mapNotNull { it.second }.distinct().joinToString("\n")
            return when (result.str("status")) {
                // The aggregate and every operation have to agree.
                "applied" -> if (outcomes.isNotEmpty() && outcomes.all { it.first == "committed" }) Applied else Unknown(detail)
                "partial" -> Partial(detail)
                "failed", "declined", "expired", "revoked" -> Failed(detail)
                "pending" -> Proposed(detail)
                else -> Unknown(detail)
            }
        }
        fun ofProposal(answer: JsonElement?): ChangeOutcome {
            val proposal = answer as? JsonObject ?: return Unknown("")
            return proposal.obj("applied")?.let(::of) ?: if (proposal.str("status") == "pending") Proposed() else Unknown("")
        }
        fun ofFailure(failure: Throwable): ChangeOutcome =
            if (failure is CommandPendingException) Unknown(failure.message.orEmpty()) else Failed(failure.message ?: failure.javaClass.simpleName)
    }
}
/** An unknown save is settled by reading the file again: the text that was sent is there, or it is not. */
internal fun settle(outcome: ChangeOutcome, sent: String, onDesktop: String?): ChangeOutcome =
    if (outcome is ChangeOutcome.Unknown && onDesktop != null && onDesktop == sent) ChangeOutcome.Applied else outcome
