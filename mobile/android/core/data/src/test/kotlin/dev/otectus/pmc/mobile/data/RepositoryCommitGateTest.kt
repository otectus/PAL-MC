package dev.otectus.pmc.mobile.data

import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.sync.Mutex
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RepositoryCommitGateTest {
    private enum class Transition { REVOKE, FORGET, PAIRING, NEW_SCOPE, NEW_EPOCH }

    @Test fun completedResponseQueuedForStateMutexCannotWriteAfterAuthorityTransition() = runBlocking {
        for (transition in Transition.entries) {
            val mutex = Mutex()
            val gate = RepositoryCommitGate(mutex)
            var connection = 7L
            var state = MobileState(cacheEpoch = "epoch-1")
            var authorized = true
            val origin = gate.capture(state.desktop?.desktopId, connection, state.cacheEpoch)
            val releaseMutex = kotlinx.coroutines.CompletableDeferred<Unit>()
            val holder = launch(start = CoroutineStart.UNDISPATCHED) {
                gate.serialized { releaseMutex.await() }
            }
            val stateWrites = AtomicInteger()
            val cacheWrites = AtomicInteger()

            // UNDISTPATCHED runs through the completed response continuation until withLock suspends.
            // This remote commit is now ahead of the transition in the mutex wait queue.
            val staleCommit = async(start = CoroutineStart.UNDISPATCHED) {
                gate.commit(origin, {
                    authorized && origin.holds(state, connection)
                }) {
                    stateWrites.incrementAndGet()
                    state = state.copy(sessionsNotLoaded = 99)
                    cacheWrites.incrementAndGet()
                    true
                }
            }

            when (transition) {
                Transition.REVOKE, Transition.FORGET, Transition.PAIRING -> gate.invalidate()
                Transition.NEW_SCOPE, Transition.NEW_EPOCH -> check(gate.advance(origin) != null)
            }
            val authorityTransition = async(start = CoroutineStart.UNDISPATCHED) {
                gate.serialized {
                    when (transition) {
                        Transition.REVOKE, Transition.FORGET, Transition.PAIRING -> {
                            authorized = false
                            connection = HeldUpserts.NONE
                            state = MobileState(restoreReady = true)
                        }
                        Transition.NEW_SCOPE -> authorized = false
                        Transition.NEW_EPOCH -> state = state.copy(cacheEpoch = "epoch-2")
                    }
                }
            }

            releaseMutex.complete(Unit)
            assertNull("$transition must reject the old response", staleCommit.await())
            authorityTransition.await()
            holder.join()
            assertEquals("$transition made a stale state write", 0, stateWrites.get())
            assertEquals("$transition rewrote stale data to the cache", 0, cacheWrites.get())
            assertEquals("$transition must not publish old hydration counters", 0, state.sessionsNotLoaded)
        }
    }

    @Test fun currentAuthorizedResponseCommitsStateAndCacheExactlyOnce() = runBlocking {
        val gate = RepositoryCommitGate(Mutex())
        val state = MobileState(cacheEpoch = "epoch")
        val origin = gate.capture(null, 3, state.cacheEpoch)
        val stateWrites = AtomicInteger()
        val cacheWrites = AtomicInteger()
        val result = gate.commit(origin, { origin.holds(state, 3) }) {
            stateWrites.incrementAndGet()
            cacheWrites.incrementAndGet()
            "saved"
        }
        assertEquals("saved", result)
        assertEquals(1, stateWrites.get())
        assertEquals(1, cacheWrites.get())
    }

    @Test fun routineSnapshotDoesNotInvalidateSameAuthorityReadButStillOrdersStateCommits() = runBlocking {
        val gate = RepositoryCommitGate(Mutex())
        val state = MobileState(cacheEpoch = "epoch")
        val catalogRead = gate.capture(null, 3, state.cacheEpoch)

        // sync.open publishing its ordinary snapshot is not a revocation, socket replacement,
        // scope change or erasure. PALRepository.read may therefore return a catalog result.
        val snapshot = gate.advance(catalogRead)
        assertTrue("snapshot must publish", snapshot != null)
        assertTrue("same desktop read remains authorized", gate.authorityCurrent(catalogRead))
        assertTrue(catalogRead.holds(state, 3))

        // The identical fence cannot write state after that snapshot: hydration and summaries
        // retain their stricter serialization fence.
        var committed = false
        assertNull(gate.commit(catalogRead, { gate.authorityCurrent(catalogRead) }) { committed = true })
        assertFalse(committed)

        gate.invalidate()
        assertFalse("a real authority transition still invalidates the catalog", gate.authorityCurrent(catalogRead))
    }

    @Test fun catalogReadMustRecheckItsRequestedSessionAgainstTheNewSnapshotScope() {
        val authorizedBefore = setOf("kept", "removed")
        val authorizedAfter = setOf("kept")
        fun stillAuthorized(requested: String?, scope: Set<String>, visible: Set<String>) =
            requested == null || (requested in scope && requested in visible)

        assertTrue(stillAuthorized("removed", authorizedBefore, authorizedBefore))
        // Same socket and cache epoch are insufficient after sync.open removes this session.
        assertFalse(stillAuthorized("removed", authorizedAfter, authorizedAfter))
        assertTrue(stillAuthorized("kept", authorizedAfter, authorizedAfter))
        assertTrue(stillAuthorized(null, authorizedAfter, authorizedAfter))
    }

    @Test fun aReadIsAskedForAgainWhenOnlyARoutineSnapshotCameMeanwhile() = runBlocking {
        val gate = RepositoryCommitGate(Mutex()); val state = MobileState(cacheEpoch = "epoch-1"); var asked = 0
        suspend fun read(attempts: Int = 3, meanwhile: suspend (Int) -> Unit) = gate.settled(attempts, { gate.capture(null, 7, state.cacheEpoch) }, { gate.authorityCurrent(it) && it.holds(state, 7) }) { asked++; meanwhile(asked); "answer $asked" }
        suspend fun snapshot() = check(gate.advance(gate.capture(null, 7, state.cacheEpoch)) != null)
        assertEquals("answer 1", read {}); assertEquals(1, asked)
        // The answer shown is the one asked for after the snapshot, never the one from before it.
        asked = 0; assertEquals("answer 2", read { if (it == 1) snapshot() })
        asked = 0; assertTrue(runCatching { read { snapshot() } }.exceptionOrNull() is StaleResultException); assertEquals(3, asked)
        asked = 0; assertTrue(runCatching { read(1) { snapshot() } }.exceptionOrNull() is StaleResultException); assertEquals(1, asked)
    }

    @Test fun aReadAcrossAChangeOfAuthorityConnectionOrTranscriptIsNeverAskedForAgain() = runBlocking {
        val changes = listOf<(RepositoryCommitGate, (MobileState, Long) -> Unit) -> Unit>(
            { gate, _ -> gate.invalidate() },
            { _, set -> set(MobileState(cacheEpoch = "epoch-2"), 7) },
            { _, set -> set(MobileState(cacheEpoch = "epoch-1"), 8) },
            { _, set -> set(MobileState(cacheEpoch = "epoch-1"), HeldUpserts.NONE) })
        for (change in changes) {
            val gate = RepositoryCommitGate(Mutex()); var state = MobileState(cacheEpoch = "epoch-1"); var connection = 7L; var asked = 0
            val failure = runCatching { gate.settled(3, { gate.capture(null, connection, state.cacheEpoch) }, { gate.authorityCurrent(it) && it.holds(state, connection) }) { asked++; change(gate) { next, socket -> state = next; connection = socket }; "late" } }.exceptionOrNull()
            assertTrue(failure is StaleResultException); assertEquals(1, asked)
        }
    }

    @Test fun aReadThatFailsIsNotAskedForAgain() = runBlocking {
        val gate = RepositoryCommitGate(Mutex()); var asked = 0
        val failure = runCatching { gate.settled<String>(3, { gate.capture(null, 7, null) }, { true }) { asked++; error("refused") } }.exceptionOrNull()
        assertEquals("refused", failure?.message); assertEquals(1, asked)
    }

    @Test fun searchGenerationIsolationPreventsSupersededLoadMoreFromErasingNewerSearch() {
        var currentGen = 1L
        var currentSearch: SessionSearch? = SessionSearch(query = "alpha", total = 100, ids = listOf("a1", "a2"), generation = 1L)
        val staleGen = currentSearch!!.generation
        val staleQuery = currentSearch!!.query

        currentGen = 2L
        currentSearch = SessionSearch(query = "beta", total = 42, nextOffset = 20, generation = 2L)
        fun applyLoadMore(gen: Long, query: String, nextOffset: Int?): SessionSearch? {
            val active = currentSearch
            return if (gen != currentGen || active == null || active.generation != gen || active.query != query) active
            else active.copy(nextOffset = nextOffset)
        }
        currentSearch = applyLoadMore(staleGen, staleQuery, nextOffset = null)
        assertEquals("beta", currentSearch?.query)
        assertEquals(20, currentSearch?.nextOffset)

        // A -> B -> A race: gen 3 has the same query text as gen 1, so gen 1 is still discarded!
        currentGen = 3L
        currentSearch = SessionSearch(query = "alpha", total = 80, nextOffset = 50, generation = 3L)
        currentSearch = applyLoadMore(staleGen, staleQuery, nextOffset = null)
        assertEquals(3L, currentSearch?.generation)
        assertEquals(50, currentSearch?.nextOffset)
    }
}
