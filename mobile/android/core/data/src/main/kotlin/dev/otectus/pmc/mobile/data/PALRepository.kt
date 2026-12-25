package dev.otectus.pmc.mobile.data

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Build
import android.util.Log
import dev.otectus.pmc.mobile.protocol.*
import dev.otectus.pmc.mobile.protocol.Request as WireRequest
import dev.otectus.pmc.mobile.protocol.Response as WireResponse
import java.security.Signature
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import kotlin.random.Random
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.*
import okhttp3.*
import okio.ByteString
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.MessageDigest

sealed interface ConnectionState {
    data object Unpaired : ConnectionState
    data class Offline(val reason: String, val lastVerifiedAt: Long?, val kind: OfflineKind = OfflineKind.Unreachable) : ConnectionState
    /** [repair] is true only when a new or replacement pairing is the fix. */
    data class Blocked(val reason: String, val repair: Boolean = false) : ConnectionState
    data object Connecting : ConnectionState
    data object Authenticating : ConnectionState
    /**
     * [features]: behaviour beyond [operations] the desktop negotiated in welcome (protocol 1.1);
     * [build] and [protocol]: the authenticated desktop build and protocol version, null when not sent.
     */
    data class Online(val desktopName: String, val operations: Set<String>, val expiresAt: Long, val features: Set<String> = emptySet(),
        val build: BuildIdentity? = null, val brokerBuild: String? = null, val protocol: ProtocolVersion? = null,
        /** Current broker grant generation; upload handles must not cross a grant change. */
        val scopeVersion: String? = null,
        /**
         * The role this connection negotiated with client.features (owner.policy.v1): "owner" gives this phone the
         * desktop's own authority; "limited" and "observer" keep granted access. An older desktop leaves "limited".
         */
        val role: String = "limited", val access: JsonObject? = null) : ConnectionState
}

data class MobileState(
    val restoreReady: Boolean = false,
    val desktop: PairedDesktop? = null,
    val stagedPairing: CompletedPairing? = null,
    val connection: ConnectionState = ConnectionState.Unpaired,
    val sessions: List<Session> = emptyList(), val messages: List<Message> = emptyList(),
    val approvals: List<Approval> = emptyList(), val projects: List<Project> = emptyList(),
    val providers: JsonObject = JsonObject(emptyMap()), val permissions: JsonObject = JsonObject(emptyMap()),
    val settings: JsonObject = JsonObject(emptyMap()), val cursor: String? = null, val lastError: String? = null,
    val drafts: Map<String, LocalDraft> = emptyMap(), val pendingCommands: List<PendingCommand> = emptyList(),
    val selectedSessionId: String? = null,
    val attachments: List<LocalAttachment> = emptyList(),
    val monitoring: Boolean = false,
    val cacheEpoch: String? = null,
    val messagesBefore: Map<String, String> = emptyMap(),
    val historyBoundaries: Map<String, HistoryBoundary> = emptyMap(),
    val scrollPositions: Map<String, SessionScrollPosition> = emptyMap(),
    /** Where each conversation's Activity continues (activity.page); absent when it is all loaded. */
    val activityBefore: Map<String, String> = emptyMap(),
    /** In-scope conversations the snapshot named that this phone has not loaded yet. */
    val sessionsNotLoaded: Int = 0,
    /** Set when catalog pagination stopped due to no progress or repeating offset. */
    val catalogLoadStalled: Boolean = false,
    /** The desktop search being shown, with every match it named. */
    val search: SessionSearch? = null,
    val erasures: List<ErasureReceipt> = emptyList(),
    /** MOB-008: the desktop build this phone last signed in to; while offline it is the last one seen. */
    val desktopBuild: DesktopBuildSeen? = null,
    /** Optional wake-ups through a push app the person chose; null while they are off. */
    val wake: WakeState? = null,
    /** Set when a legacy send command without durable cleanup proof was confirmed after restart. */
    val legacySendCleanupReview: Boolean = false,
    /** Set when protected offline data alone exceeds the 20 MiB encrypted storage limit. */
    val cacheCapacityExceeded: Boolean = false,
) {
    fun supports(operation: String) = (connection as? ConnectionState.Online)?.operations?.contains(operation) == true
    fun has(feature: String) = (connection as? ConnectionState.Online)?.features?.contains(feature) == true
    /** This connection carries the desktop owner's authority (a phone given full access, on a desktop that supports it). */
    val owner: Boolean get() = (connection as? ConnectionState.Online)?.role == OwnerNegotiation.OWNER
    /** The assistant's name as the desktop shows it. */
    val assistantName: String get() = (settings["assistantName"] as? JsonPrimitive)?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }?.take(40) ?: "PAL"
    /** The desktop's citation setting: memory citations are hidden unless it shows them. */
    val showMemoryCitations: Boolean get() = (settings["showMemoryCitations"] as? JsonPrimitive)?.booleanOrNull == true
    fun draft(session: Session) = drafts[session.id] ?: LocalDraft(session.id, session.draft, session.draftRevision, session.draftRevision, false)
    /**
     * W10: whether this phone can show [session]'s desktop draft attachments, and so edit or send that
     * draft with them: the desktop lists every attachment it counts.
     */
    fun showsDesktopAttachments(session: Session) = has("drafts.desktopAttachments") && session.draftIncluded && session.draftAttachmentCount == session.draftAttachments.size
    /** A draft without desktop attachments, or one whose desktop attachments this phone shows. */
    fun draftEditable(session: Session) = session.draftAttachmentCount == 0 || (session.draftAttachmentCount ?: 0) > 0 && showsDesktopAttachments(session)
}

/** W10: what a desktop draft attachment contains, for review on the phone. */
sealed interface DesktopAttachmentPreview {
    data class Image(val preview: ApprovalPreview) : DesktopAttachmentPreview
    data class Text(val text: String, val truncated: Boolean) : DesktopAttachmentPreview
}

class PreparedAction internal constructor(
    val method: String,
    val params: JsonObject,
    val commandId: String,
    val challengeId: String,
    val signature: Signature,
    val requiresUserAuthentication: Boolean,
    internal val transcript: ByteArray,
    internal val command: PendingCommand,
)
/**
 * A desktop search. [ids] lists every match in the desktop's order when it can say (search.ids);
 * otherwise [nextOffset] pages through the matches. Nothing is left out silently: [total] counts them.
 */
data class SessionSearch(
    val query: String,
    val total: Int,
    val ids: List<String> = emptyList(),
    val nextOffset: Int? = null,
    val truncated: Boolean = false,
    val generation: Long = 0L,
) {
    fun remaining(loaded: Set<String>): Int = if (ids.isNotEmpty()) ids.count { it !in loaded } else if (nextOffset != null) (total - nextOffset).coerceAtLeast(0) else 0
}
/** Protected local data alone exceeds the 20 MiB encrypted offline capacity bound (T16 / PAL-017). */
class CacheCapacityException(message: String = "PAL offline storage is full (20 MiB limit). Send or remove existing drafts or images before adding more.") : IllegalStateException(message)
/** A read's result arrived after the desktop, the connection or the transcript it was asked for changed. */
class StaleResultException : IllegalStateException("This changed on the desktop while it was loading, so it was not shown. Try again.")
/**
 * The state a read was asked in. Its result is published only while all of it still holds: the same
 * paired desktop, the same connection (a scope change, revocation or replacement ends that) and the
 * same transcript epoch (memory erasure changes it). A late result can then never restore erased
 * text or a conversation a newer snapshot removed.
 */
internal data class ReadFence(val desktopId: String?, val connection: Long, val cacheEpoch: String?, val authorityGeneration: Long = 0, val snapshotGeneration: Long = 0) {
    fun holds(state: MobileState, connectionNow: Long, epoch: Boolean = true) =
        connection != HeldUpserts.NONE && connection == connectionNow && desktopId == state.desktop?.desktopId && (!epoch || cacheEpoch == state.cacheEpoch)
}
class CommandPendingException(val commandId: String) : IllegalStateException("The desktop hasn't confirmed this yet. PAL will check command ${commandId.take(8)} again after reconnecting.")
data class ApprovalPreview(val bytes: ByteArray, val mime: String, val imageDigest: String)
/** Ends reconnection. [repair] is true when only a new or replacement pairing can fix it. */
private class TerminalProtocolException(message: String, val repair: Boolean = false) : IllegalStateException(message)
/** A desktop refusal: [message] is written for people, [code] is for program checks. */
class RemoteRequestException(val code: String, message: String) : IllegalStateException(message)
/** The desktop did not answer before the request deadline. This is a failure, not a cancellation. */
class RequestTimeoutException : IllegalStateException("The desktop did not answer in time. Check the connection and try again.")

/** A desktop event the phone can turn into an alert. */
@Serializable
data class DesktopNotice(
    val kind: String,
    val sessionId: String? = null,
    val title: String? = null,
    val projectId: String? = null,
    val timerId: String? = null,
    val label: String? = null,
    /** `quota` notices: whose usage limit paused the task, and when the desktop continues it (UTC milliseconds). */
    val provider: String? = null,
    val dueAt: Long? = null,
    val estimated: Boolean = false,
)

class PALRepository(context: Context) {
    private val app = context.applicationContext
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val store = SecureStore(app)
    private val pairing = PairingManager(app)
    private val pendingResponses = ConcurrentHashMap<String, CompletableDeferred<WireResponse>>()
    private val uploadProgress = ConcurrentHashMap<String, CompletableDeferred<JsonObject>>()
    private val binaryReads = ConcurrentHashMap<String, CompletableDeferred<Pair<Long, ByteArray>>>()
    private val transferProgress = ConcurrentHashMap<String, CompletableDeferred<JsonObject>>()
    /**
     * Terminal frames for open terminal views. Old frames are dropped under pressure: a view that misses one sees the
     * revision gap and attaches again, so nothing is queued without bound.
     */
    private val _workEvents = MutableSharedFlow<Event>(extraBufferCapacity = 512, onBufferOverflow = kotlinx.coroutines.channels.BufferOverflow.DROP_OLDEST)
    val workEvents: SharedFlow<Event> = _workEvents
    private val stateMutex = Mutex(); private val commitGate = RepositoryCommitGate(stateMutex); private val syncMutex = Mutex(); private val restoreMutex = Mutex()
    private val draftMutexes = ConcurrentHashMap<String, Mutex>()
    private val approvalRetirements = ApprovalRetirements()
    private val snapshotRequests = Channel<Unit>(Channel.CONFLATED)
    // Inbound frames are bounded: replies and acknowledgements reach their waiters on the socket's
    // reader thread, message updates are coalesced per connection (HeldUpserts) and the few ordered
    // control frames (challenge, welcome, revocation) wait in a small queue.
    private class Inbound(val generation: Long, val socket: WebSocket, val frame: Frame)
    private val control = Channel<Inbound>(CONTROL_CAPACITY)
    private val upserts = HeldUpserts()
    private val upsertSignal = Channel<Unit>(Channel.CONFLATED)
    /** Increases with every socket; the current socket's value, or NONE while disconnected. */
    private var connections = 0L
    @Volatile private var socketGeneration = HeldUpserts.NONE
    private val _state = MutableStateFlow(MobileState()); val state: StateFlow<MobileState> = _state.asStateFlow()
    private val _questionDrafts = MutableStateFlow<Map<String, Map<String, List<String>>>>(emptyMap())
    val questionDrafts: StateFlow<Map<String, Map<String, List<String>>>> = _questionDrafts.asStateFlow()
    private val questionDraftIdentities = ConcurrentHashMap<String, ApprovalIdentity>()
    private val _approvalMutations = MutableStateFlow<Set<String>>(emptySet())
    val approvalMutations: StateFlow<Set<String>> = _approvalMutations.asStateFlow()
    private val approvalMutationIdentities = ConcurrentHashMap<String, ApprovalIdentity>()
    // W10: captures this phone started, as the desktop last reported them (captures.* results and capture.updated events).
    private val _captures = MutableStateFlow<Map<String, JsonObject>>(emptyMap())
    val captures: StateFlow<Map<String, JsonObject>> = _captures.asStateFlow()
    private val _notices = MutableSharedFlow<DesktopNotice>(extraBufferCapacity = 32)
    /** Completion, failure, stop and timer notices for alerts. */
    val notices: SharedFlow<DesktopNotice> = _notices.asSharedFlow()
    @Volatile private var socket: WebSocket? = null
    @Volatile private var connecting = false
    private var welcome: Welcome? = null; private var activeHello: Hello? = null
    private var reconnectJob: Job? = null; private var refreshJob: Job? = null; private var backgroundJob: Job? = null
    private val rotation = EndpointRotation(); @Volatile private var currentEndpoint: String? = null; private var backoffAttempt = 0; private var terminalBlocked = false
    private var unreachableSince: Long? = null
    @Volatile private var serverOffset = 0L
    private val authRejections = AuthRejections()
    // shouldMonitor: the background service keeps the connection. visible: the app is on screen.
    @Volatile private var shouldMonitor = false; @Volatile private var visible = false;
    // waking: a push hint asked for one short connection.
    @Volatile private var waking = 0; private val synced = MutableStateFlow(0L); private var lastVerified: Long? = null
    @Volatile private var pairingTransition = false
    // Treat startup as restore-blocked until the credential-encrypted cache has
    // been read. This prevents service/UI callbacks from persisting the default
    // unpaired state over an existing pairing while restore is still in flight.
    @Volatile private var restoreBlocked = true; @Volatile private var cacheDirty = false
    private val flushLock = Any(); private var flushJob: Job? = null
    @Volatile private var ackedCursor: Pair<Long, String>? = null
    private val accounting = CacheRetention.LiveAccountingCache()
    private val stagedExpiryDeletions = HashSet<String>()
    @Volatile private var searchGeneration = 0L
    @Volatile private var catalogGeneration = 0L
    @Volatile private var catalogTracker: CatalogHydrationTracker? = null
    private var lastWriteResult: WriteResult = WriteResult.Ok
    private enum class WriteResult { Ok, IoError, CapacityExceeded }
    private val unlockReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) { scope.launch {
            if (restoreBlocked) { if (restore() && keepConnected()) connect() } else if (cacheDirty) flushNow()
        } }
    }

    init {
        val unlockFilter = IntentFilter().apply { addAction(Intent.ACTION_USER_UNLOCKED); addAction(Intent.ACTION_USER_PRESENT) }
        if (Build.VERSION.SDK_INT >= 33) app.registerReceiver(unlockReceiver, unlockFilter, Context.RECEIVER_NOT_EXPORTED)
        else @Suppress("DEPRECATION") app.registerReceiver(unlockReceiver, unlockFilter)
        scope.launch { if (restore() && keepConnected() && _state.value.stagedPairing == null) connect(); for (item in control) {
            if (socket !== item.socket || socketGeneration != item.generation) continue
            try { handle(item.socket, item.frame) }
            catch (error: Throwable) {
                if (error is CancellationException) currentCoroutineContext().ensureActive()
                fail(item.socket, error.message ?: "Protocol error", error is TerminalProtocolException, repair = (error as? TerminalProtocolException)?.repair == true)
            }
        } }
        scope.launch { for (ignored in upsertSignal) {
            val batch = upserts.drain() ?: continue
            if (batch.generation != socketGeneration) continue
            try { applyUpserts(batch) }
            catch (cancelled: CancellationException) { currentCoroutineContext().ensureActive() }
            catch (error: Exception) { Log.w(TAG, "Message updates could not be applied", error); snapshotRequests.trySend(Unit) }
        } }
        scope.launch { for (ignored in snapshotRequests) {
            try { reconcile(); reconcilePendingCommands() }
            catch (cancelled: CancellationException) {
                // Only the repository's own cancellation ends this loop; one slow or
                // cancelled request must never stop later reconciliation.
                currentCoroutineContext().ensureActive()
                Log.w(TAG, "Snapshot refresh was cancelled", cancelled)
            }
            catch (error: Exception) {
                Log.w(TAG, "Snapshot refresh failed", error)
                if (_state.value.connection is ConnectionState.Online) updateState { it.copy(lastError = error.message ?: "Could not refresh desktop state") }
            }
        } }
    }

    fun pairingManager() = pairing
    fun replacementBlocker(): String? = ReplacementPolicy.blocker(_state.value)
    suspend fun dismissError() { updateState { it.copy(lastError = null) } }

    // Start on the caller in edit order, then finish encrypted persistence in the
    // repository's lifetime even if the user immediately leaves the chat screen.
    fun editDraft(sessionId: String, text: String) {
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            try { saveLocalDraft(sessionId, text) }
            catch (cancelled: CancellationException) { throw cancelled }
            catch (error: Exception) { updateState { it.copy(lastError = error.message) } }
        }
    }
    private val _pairingReturn = MutableStateFlow<PairingReturnState>(PairingReturnState.Idle)
    /** Delivery of a staged network-return pairing's answer to the desktop, and the desktop's decision. */
    val pairingReturn: StateFlow<PairingReturnState> = _pairingReturn.asStateFlow()
    private var pairingReturnJob: Job? = null

    /**
     * Network-return pairing: sends the staged answer to the address the QR named, pinned to its
     * certificate, and waits there for the owner to compare the words and confirm on the desktop. A
     * lost connection is retried for the offer's lifetime; an ended offer is not. It never saves the
     * pairing itself: the pairing screen does that when the state is Confirmed.
     */
    @Synchronized fun startPairingReturn(completed: CompletedPairing) {
        if (completed.responseReturn != "network" || pairingReturnJob?.isActive == true) return
        pairingReturnJob = scope.launch {
            val deadline = System.currentTimeMillis() + PAIRING_RETURN_WINDOW_MS
            _pairingReturn.value = PairingReturnState.Sending
            val delivery = try { PairingReturnClient(PinnedTls.client(completed.desktop)) } catch (cancelled: CancellationException) { throw cancelled } catch (error: Exception) {
                _pairingReturn.value = PairingReturnState.Unreachable(error.message ?: "The certificate in the pairing QR cannot be used"); return@launch
            }
            var attempt = 0
            while (isActive && _state.value.stagedPairing == completed) {
                val remaining = deadline - System.currentTimeMillis()
                if (remaining <= 0) { _pairingReturn.value = PairingReturnState.Unreachable("The PC could not be reached before the pairing QR expired."); return@launch }
                try {
                    when (val reply = delivery.deliver(completed.desktop.endpoints, completed.responseUri, remaining) { _pairingReturn.value = PairingReturnState.Waiting }) {
                        PairingReply.Confirmed -> { _pairingReturn.value = PairingReturnState.Confirmed; return@launch }
                        is PairingReply.Closed -> { _pairingReturn.value = PairingReturnState.Ended(reply.message); return@launch }
                        PairingReply.Received -> Unit
                    }
                } catch (unsupported: PairingReturnUnsupported) { _pairingReturn.value = PairingReturnState.Unreachable(unsupported.message!!); return@launch }
                catch (timeout: TimeoutCancellationException) { _pairingReturn.value = PairingReturnState.Unreachable("The PC did not confirm before the pairing QR expired."); return@launch }
                catch (cancelled: CancellationException) { throw cancelled }
                catch (error: Exception) {
                    attempt++
                    _pairingReturn.value = PairingReturnState.Retrying(error.message?.takeIf(String::isNotBlank) ?: "The PC could not be reached")
                    delay(minOf(10_000L, 1_000L shl minOf(attempt, 4)))
                }
            }
        }
    }
    @Synchronized fun stopPairingReturn() { pairingReturnJob?.cancel(); pairingReturnJob = null; _pairingReturn.value = PairingReturnState.Idle }

    /**
     * The manual route's "Desktop confirmed": asks the desktop whether it confirmed this answer before
     * the pairing is saved, so the phone does not keep a pairing the desktop never made. Null when the
     * desktop could not be asked (unreachable, or too old to answer).
     */
    suspend fun checkPairingConfirmed(completed: CompletedPairing): PairingReply? = try {
        PairingReturnClient(PinnedTls.client(completed.desktop)).deliver(completed.desktop.endpoints, completed.responseUri, PAIRING_CHECK_MS, untilReceived = true)
    } catch (timeout: TimeoutCancellationException) { null } catch (cancelled: CancellationException) { throw cancelled } catch (_: Exception) { null }

    /** When this phone last synchronized with the desktop's authoritative state. */
    fun lastSynchronizedAt(): Long? = lastVerified

    /** Seal the response and new aliases before showing them. The old pairing remains committed. */
    suspend fun stagePairing(completed: CompletedPairing) {
        pairingTransition = true
        commitGate.invalidate()
        try {
            stateMutex.withLock {
                val current = _state.value
                require(current.stagedPairing == null || current.stagedPairing == completed) { "Another pairing response is already awaiting confirmation" }
                validateReplacement(completed, current.desktop)
                ReplacementPolicy.blocker(current)?.let(::error)
                val staged = current.copy(
                    stagedPairing = completed,
                    connection = current.desktop?.let { ConnectionState.Offline("Replacement response awaiting desktop confirmation", lastVerified, OfflineKind.PairingChange) }
                        ?: ConnectionState.Unpaired,
                    monitoring = false,
                    lastError = null,
                )
                store.write(cached(staged, lastVerified))
                authorizedSessionIds = emptySet()
                _state.value = staged
                cacheDirty = false
            }
        } catch (error: Throwable) {
            pairingTransition = _state.value.stagedPairing != null
            throw error
        }
        disconnectForPairingTransition()
    }

    suspend fun completePairing(completed: CompletedPairing) {
        commitGate.invalidate()
        stopPairingReturn()
        val replacing = stateMutex.withLock {
            val current = _state.value
            require(current.stagedPairing == completed) { "Pairing response was not durably staged" }
            validateReplacement(completed, current.desktop)
            ReplacementPolicy.blocker(current)?.let(::error)
            val previousDesktop = current.desktop
            val next = if (previousDesktop == null) MobileState(
                restoreReady = true,
                desktop = completed.desktop,
                connection = ConnectionState.Offline("Ready to connect", null, OfflineKind.NotConnected),
            ) else current.copy(
                desktop = completed.desktop,
                stagedPairing = null,
                connection = ConnectionState.Offline("Pairing updated; ready to connect", lastVerified, OfflineKind.NotConnected),
                cursor = null,
                approvals = emptyList(),
                monitoring = false,
                lastError = null,
                // The new pairing is another device to the desktop, so it is asked again.
                wake = current.wake?.copy(delivered = false, status = WakeStatus.Registering, problem = null),
            )
            store.write(cached(next, lastVerified))
            authorizedSessionIds = emptySet()
            _state.value = next
            cacheDirty = false
            previousDesktop
        }
        pairingTransition = false
        synchronized(this) { terminalBlocked = false; authRejections.reset(); backoffAttempt = 0; unreachableSince = null }
        if (replacing != null) {
            approvalRetirements.clear(); questionDraftIdentities.clear(); approvalMutationIdentities.clear()
            _questionDrafts.value = emptyMap(); _approvalMutations.value = emptySet()
        }
        if (replacing != null) runCatching { pairing.delete(replacing) }
    }

    suspend fun cancelStagedPairing() {
        commitGate.invalidate()
        stopPairingReturn()
        val staged = stateMutex.withLock {
            val current = _state.value
            val pending = current.stagedPairing ?: return@withLock null
            val next = if (current.desktop == null) MobileState(restoreReady = true)
            else current.copy(
                stagedPairing = null,
                connection = ConnectionState.Offline("Replacement cancelled", lastVerified, OfflineKind.NotConnected),
                monitoring = false,
                lastError = null,
            )
            store.write(cached(next, lastVerified))
            authorizedSessionIds = emptySet()
            _state.value = next
            cacheDirty = false
            pending
        } ?: return
        pairingTransition = false
        runCatching { pairing.delete(staged.desktop) }
    }

    private fun validateReplacement(completed: CompletedPairing, replacing: PairedDesktop?) {
        if (replacing == null) require(completed.replacesDeviceId == null) { "A replacement response requires its existing phone pairing" }
        else {
            require(completed.desktop.desktopId == replacing.desktopId) { "A paired phone can only replace its current desktop connection" }
            require(completed.replacesDeviceId == replacing.deviceId) { "Replacement response does not identify this paired phone" }
        }
    }

    @Synchronized private fun disconnectForPairingTransition() {
        val currentSocket = socket; socket = null; welcome = null; activeHello = null; endConnection()
        refreshJob?.cancel(); refreshJob = null; reconnectJob?.cancel(); reconnectJob = null
        failWaiters("Pairing confirmation in progress")
        currentSocket?.close(1000, "Pairing confirmation in progress")
    }

    private fun keepConnected() = shouldMonitor || visible || waking > 0
    /** True while the app is on screen with this conversation open; its notices need no alert. */
    fun isShowing(sessionId: String?): Boolean = visible && sessionId != null && _state.value.selectedSessionId == sessionId

    @Synchronized fun startMonitoring() {
        shouldMonitor = true; terminalBlocked = false; authRejections.reset(); backgroundJob?.cancel(); backgroundJob = null
        if (restoreBlocked) scope.launch { stateMutex.withLock { _state.value = _state.value.copy(monitoring = true) } } else scope.launch { updateState { it.copy(monitoring = true) } }
        if (socket == null && !connecting && !restoreBlocked) connect()
    }
    /** Opening the app reconnects a restored pairing even when background monitoring is off. */
    @Synchronized fun connectWhileOpen() {
        visible = true; backgroundJob?.cancel(); backgroundJob = null
        if (restoreBlocked || _state.value.desktop == null || _state.value.stagedPairing != null || socket != null || connecting || terminalBlocked) return
        reconnectJob?.cancel(); reconnectJob = null; connect()
    }
    /**
     * Called as the app's screens start and stop. Without background monitoring the
     * connection ends a short while after the app leaves the screen, so opening the
     * photo picker or camera does not drop it.
     */
    @Synchronized fun setVisible(isVisible: Boolean) {
        if (isVisible) { connectWhileOpen(); return }
        visible = false
        scope.launch { flushNow() }
        if (shouldMonitor) return
        backgroundJob?.cancel()
        backgroundJob = scope.launch {
            delay(BACKGROUND_GRACE_MS)
            synchronized(this@PALRepository) { if (!visible && !shouldMonitor) disconnect("Background monitoring is off", OfflineKind.MonitoringOff) }
        }
    }
    @Synchronized fun networkAvailable() {
        if (!keepConnected() || restoreBlocked || socket != null || connecting || terminalBlocked) return
        rotation.networkChanged(); reconnectJob?.cancel(); reconnectJob = null; backoffAttempt = 0; connect()
    }
    /** The network that was active when the socket connected; null when none was. */
    @Volatile private var socketNetwork: android.net.Network? = null
    /**
     * A network went away. Only losing the one carrying the socket ends it; losing another (cellular
     * while on Wi-Fi, a VPN's underlying network the socket does not use) leaves the connection alone.
     */
    @Synchronized fun networkLost(network: android.net.Network? = null) {
        val current = socket ?: return
        if (ConnectionPolicy.dropsConnection(network, socketNetwork)) { rotation.networkChanged(); fail(current, "The network changed", false) }
    }
    /**
     * Whether [endpoint] presents the key this phone paired with. It is asked for nothing: an address another machine
     * answers fails in the handshake, before a byte of a request is sent.
     */
    suspend fun verifyEndpoint(endpoint: String): Boolean = kotlinx.coroutines.withContext(Dispatchers.IO) {
        val desktop = _state.value.desktop ?: return@withContext false
        runCatching {
            PinnedTls.client(desktop, endpoint).newBuilder().callTimeout(8, java.util.concurrent.TimeUnit.SECONDS).build()
                .newCall(okhttp3.Request.Builder().url(endpoint.replaceFirst("wss://", "https://")).head().build()).execute().use { true }
        }.getOrDefault(false)
    }
    /** Keeps an address the person accepted after [verifyEndpoint] passed; at most five are kept in all. */
    suspend fun acceptFoundEndpoint(endpoint: String): Boolean {
        val desktop = _state.value.desktop ?: return false
        if (endpoint in Endpoints.all(desktop)) return true
        if (Endpoints.all(desktop).size >= Endpoints.MAX || !verifyEndpoint(endpoint)) return false
        return updateState(immediate = true, revertOnFailure = true) { current -> current.copy(desktop = current.desktop?.let { it.copy(foundEndpoints = (it.foundEndpoints + endpoint).distinct()) }) }
    }
    suspend fun removeFoundEndpoint(endpoint: String) { updateState(immediate = true) { current -> current.copy(desktop = current.desktop?.let { it.copy(foundEndpoints = it.foundEndpoints - endpoint) }) } }

    /** Starts a registration with a push app; the app then asks it for an address. Nothing is sent to the desktop yet. */
    suspend fun beginWake(distributor: String): WakeState {
        val keys = WakePush.newKeys()
        val wake = WakeState(UUID.randomUUID().toString(), distributor, keys.privateKey, keys.publicKey, keys.auth)
        check(updateState(immediate = true, revertOnFailure = true) { it.copy(wake = wake) }) { PRIVATE_CACHE_ERROR }
        return wake
    }
    /** The desktop's sending key, for push services that ask who will send; null when it cannot be read now. */
    suspend fun wakeSenderKey(): String? = if (!_state.value.supports("wake.status")) null
        else try { request("wake.status", buildJsonObject {}).jsonObject["senderKey"]?.jsonPrimitive?.contentOrNull } catch (cancelled: CancellationException) { throw cancelled } catch (_: Exception) { null }
    /** The push app's address for [token]; the desktop gets it now, or at the next connection. */
    suspend fun wakeEndpoint(token: String, endpoint: String) {
        if (restoreBlocked && !restore()) return
        if (_state.value.wake?.token != token) return
        if (!endpoint.startsWith("https://") || endpoint.length > 1000) { wakeProblem(token, "The push app gave an address PAL cannot use. PAL needs an HTTPS push server."); return }
        updateState(immediate = true) { current -> val wake = current.wake?.takeIf { it.token == token } ?: return@updateState current
            if (wake.endpoint == endpoint && wake.delivered) current else current.copy(wake = wake.copy(endpoint = endpoint, delivered = false, problem = null)) }
        deliverWake()
    }
    /** The current registration, reading the private cache first when the app was just started for a message. */
    suspend fun wakeRegistration(): WakeState? { if (restoreBlocked) restore(); return _state.value.wake }
    suspend fun wakeProblem(token: String, problem: String, refused: Boolean = true) {
        if (restoreBlocked && !restore()) return
        updateState(immediate = true) { current -> current.wake?.takeIf { it.token == token }?.let { current.copy(wake = it.copy(status = if (refused) WakeStatus.Refused else it.status, problem = problem)) } ?: current }
    }
    /** Gives the desktop the address, or asks where an earlier one stands. Never retried in a loop: the next connection asks again. */
    suspend fun deliverWake() {
        val wake = _state.value.wake ?: return; val endpoint = wake.endpoint ?: return
        if (!_state.value.supports("wake.register") || wake.status == WakeStatus.Refused && wake.delivered) return
        val result = try {
            if (wake.delivered) request("wake.status", buildJsonObject {}) else mutate("wake.register", buildJsonObject { put("endpoint", endpoint); put("key", wake.publicKey); put("auth", wake.auth) })
        } catch (cancelled: CancellationException) { throw cancelled }
        catch (error: RemoteRequestException) { wakeProblem(wake.token, error.message ?: "The desktop refused this."); return } catch (_: Exception) { return }
        fun part(key: String) = ((result as? JsonObject)?.get(key) as? JsonPrimitive)?.contentOrNull
        val state = part("state")
        updateState(immediate = true) { current -> val now = current.wake?.takeIf { it.token == wake.token && it.endpoint == endpoint } ?: return@updateState current
            current.copy(wake = now.copy(delivered = true, host = part("host") ?: now.host, problem = part("problem"),
                status = when (state) { "on" -> WakeStatus.On; "waiting" -> WakeStatus.Waiting; "failing" -> WakeStatus.Failing; else -> WakeStatus.Refused })) }
    }
    /** Ends wake-ups here and on the desktop. The caller tells the push app about the registration returned. */
    suspend fun stopWake(): WakeState? {
        val wake = _state.value.wake ?: return null
        if (_state.value.supports("wake.clear")) try { mutate("wake.clear", buildJsonObject {}) } catch (cancelled: CancellationException) { throw cancelled } catch (_: Exception) { }
        updateState(immediate = true) { it.copy(wake = null) }
        return wake
    }
    /** Whether a push message is a hint from this desktop that has not been seen before. Anything else is ignored. */
    suspend fun acceptWakeHint(token: String, message: ByteArray): Boolean {
        if (restoreBlocked && !restore()) return false
        val wake = _state.value.wake?.takeIf { it.token == token } ?: return false
        val time = WakePush.hintTime(WakePush.decrypt(message, wake.privateKey, wake.publicKey, wake.auth)) ?: return false
        var fresh = false
        updateState(immediate = true) { current -> val now = current.wake?.takeIf { it.token == token && time > it.lastHint } ?: return@updateState current; fresh = true; current.copy(wake = now.copy(lastHint = time)) }
        return fresh
    }
    /** What a wake-up found: requests not announced before, and conversations that became unread. */
    class WakeNews(val approvals: List<Approval>, val finished: List<Session>)
    /**
     * Connects for a moment, reads what waits and disconnects again. Signing in, scope and review are exactly those of
     * any connection: a hint only says that now is a good time.
     */
    suspend fun wake(timeoutMs: Long = WAKE_MS): WakeNews? {
        if (restoreBlocked && !restore()) return null
        val before = _state.value
        if (before.desktop == null || before.stagedPairing != null || terminalBlocked) return null
        if (before.connection is ConnectionState.Online && (shouldMonitor || visible)) return WakeNews(emptyList(), emptyList())
        val unread = before.sessions.filter { it.unread }.mapTo(HashSet(), Session::id); val start = synced.value
        synchronized(this) { waking++; if (socket == null && !connecting) { reconnectJob?.cancel(); reconnectJob = null; connect() } }
        return try {
            if (withTimeoutOrNull(timeoutMs) { synced.first { it > start } } == null) return null
            var news = emptyList<Approval>()
            updateState(immediate = true) { current -> val wake = current.wake ?: return@updateState current
                news = current.approvals.filter { "${it.id}:${it.digest}" !in wake.announced }
                current.copy(wake = wake.copy(announced = current.approvals.map { "${it.id}:${it.digest}" }.take(50))) }
            WakeNews(news, _state.value.sessions.filter { it.unread && it.id !in unread }.sortedByDescending { it.updated }.take(3))
        } finally { synchronized(this) { waking--; if (!keepConnected()) disconnect("Background monitoring is off", OfflineKind.MonitoringOff) } }
    }
    /** Stops monitoring and disconnects now. */
    @Synchronized fun stopMonitoring(reason: String = "Monitoring off") {
        shouldMonitor = false; backgroundJob?.cancel(); backgroundJob = null
        disconnect(reason, OfflineKind.MonitoringOff) { it.copy(monitoring = false) }
    }
    /** The background service stopped. Keep the connection while the app is on screen. */
    @Synchronized fun backgroundMonitoringStopped() {
        shouldMonitor = false
        if (visible) scope.launch { updateState { it.copy(monitoring = false) } }
        else disconnect("Background monitoring is off", OfflineKind.MonitoringOff) { it.copy(monitoring = false) }
    }
    @Synchronized fun retry() {
        terminalBlocked = false; backoffAttempt = 0; unreachableSince = null; authRejections.reset(); visible = true
        if (restoreBlocked) { scope.launch { if (restore()) connect() }; return }
        val old = socket; socket = null; endConnection(); old?.cancel(); reconnectJob?.cancel(); reconnectJob = null; connect()
    }
    @Synchronized private fun disconnect(reason: String, kind: OfflineKind, extra: (MobileState) -> MobileState = { it }) {
        reconnectJob?.cancel(); reconnectJob = null; refreshJob?.cancel(); refreshJob = null
        val currentSocket = socket; socket = null; welcome = null; endConnection(); currentSocket?.close(1000, reason)
        failWaiters(reason)
        scope.launch { updateState { current -> extra(current.copy(connection = current.desktop?.let { ConnectionState.Offline(reason, lastVerified, kind) } ?: ConnectionState.Unpaired)) } }
    }

    fun setQuestionAnswer(approvalId: String, questionId: String, answers: List<String>) {
        val identity = _state.value.approvals.firstOrNull { it.id == approvalId }?.identity() ?: return
        val previousIdentity = questionDraftIdentities.put(approvalId, identity)
        _questionDrafts.update { drafts ->
            val approval = if (previousIdentity == null || previousIdentity == identity) drafts[approvalId].orEmpty().toMutableMap() else mutableMapOf()
            if (answers.any(String::isNotBlank)) approval[questionId] = answers else approval.remove(questionId)
            if (approval.isEmpty()) {
                questionDraftIdentities.remove(approvalId, identity)
                drafts - approvalId
            } else drafts + (approvalId to approval.toMap())
        }
    }

    @Synchronized fun beginApprovalMutation(approval: Approval): Boolean {
        if (approval.id in _approvalMutations.value) return false
        approvalMutationIdentities[approval.id] = approval.identity()
        _approvalMutations.value = _approvalMutations.value + approval.id
        return true
    }

    @Synchronized fun endApprovalMutation(approval: Approval) {
        if (!approvalMutationIdentities.remove(approval.id, approval.identity())) return
        _approvalMutations.value = _approvalMutations.value - approval.id
    }

    private fun retainApprovalInteractionState(approvals: List<Approval>) {
        val identities = approvals.associate { it.id to it.identity() }
        _questionDrafts.update { drafts -> drafts.filterKeys { id -> questionDraftIdentities[id] == identities[id] } }
        questionDraftIdentities.forEach { (id, identity) -> if (identities[id] != identity) questionDraftIdentities.remove(id, identity) }
        _approvalMutations.update { mutations -> mutations.filterTo(mutableSetOf()) { id -> approvalMutationIdentities[id] == identities[id] } }
        approvalMutationIdentities.forEach { (id, identity) -> if (identities[id] != identity) approvalMutationIdentities.remove(id, identity) }
    }

    private fun clearApprovalInteractionState(identity: ApprovalIdentity) {
        if (questionDraftIdentities.remove(identity.id, identity)) _questionDrafts.update { it - identity.id }
        if (approvalMutationIdentities.remove(identity.id, identity)) _approvalMutations.update { it - identity.id }
    }

    /**
     * After a damaged cache or a key Android removed: deletes the unreadable private data so this phone
     * can pair again. Nothing in it could be read, so nothing readable is lost.
     */
    suspend fun discardUnreadableCache() {
        check(restoreFailure?.repair == true) { "Only private data that cannot be read is discarded here." }
        commitGate.invalidate()
        restoreMutex.withLock { stateMutex.withLock { store.clear(); accounting.reset(); stagedExpiryDeletions.clear(); catalogTracker = null; _state.value = MobileState(restoreReady = true); cacheDirty = false; restoreBlocked = false; restoreFailure = null } }
        synchronized(this) { terminalBlocked = false; authRejections.reset() }
    }
    suspend fun forget() {
        val desktop = _state.value.desktop
        commitGate.invalidate()
        if (desktop != null && _state.value.supports("devices.selfRevoke")) runCatching { mutate("devices.selfRevoke", buildJsonObject {}) }
        val staged = _state.value.stagedPairing?.desktop
        if (desktop == null && staged == null) return
        stopMonitoring("Forgotten"); synchronized(flushLock) { flushJob?.cancel(); flushJob = null }
        desktop?.let { runCatching { pairing.delete(it) } }; staged?.let { runCatching { pairing.delete(it) } }; stateMutex.withLock { authorizedSessionIds = emptySet(); store.clear(); accounting.reset(); stagedExpiryDeletions.clear(); catalogTracker = null; _state.value = MobileState(restoreReady = true); cacheDirty = false }
        pairingTransition = false; approvalRetirements.clear(); questionDraftIdentities.clear(); approvalMutationIdentities.clear()
        _questionDrafts.value = emptyMap(); _approvalMutations.value = emptySet()
        synchronized(this) { terminalBlocked = false; authRejections.reset() }
    }

    suspend fun selectSession(sessionId: String?) {
        updateState { it.copy(selectedSessionId = sessionId) }
        if (sessionId != null && _state.value.supports("sessions.get")) runCatching { refreshSession(sessionId) }
        if (sessionId != null) markRead(sessionId)
        if (_state.value.supports("sync.open")) snapshotRequests.trySend(Unit)
    }

    private suspend fun refreshSession(sessionId: String) {
        val origin = fence()
        val full = WireCodec.json.decodeFromJsonElement(Session.serializer(), request("sessions.get", buildJsonObject { put("sessionId", sessionId) }))
        updateState(remoteFence = origin) { current ->
            val previous = current.sessions.firstOrNull { it.id == sessionId } ?: return@updateState current
            val merged = CacheReconciler.mergeSession(previous, full)
            val draft = CacheReconciler.mergeDraft(current.drafts[sessionId], merged, previous)
            current.copy(sessions = current.sessions.map { if (it.id == sessionId) merged else it }, drafts = current.drafts + (sessionId to draft))
        }
    }

    /** Opening a conversation clears Unread on every client, as opening it on the desktop does. */
    suspend fun markRead(sessionId: String) {
        val session = _state.value.sessions.firstOrNull { it.id == sessionId } ?: return
        if (!session.unread || !_state.value.supports("sessions.read")) return
        updateState { current -> current.copy(sessions = current.sessions.map { if (it.id == sessionId) it.copy(unread = false) else it }) }
        runCatching { mutate("sessions.read", buildJsonObject { put("sessionId", sessionId) }) }
    }

    suspend fun openCreatedSession(result: JsonElement): String {
        val session = WireCodec.json.decodeFromJsonElement(Session.serializer(), result)
        updateState { current -> current.copy(selectedSessionId = session.id,
            sessions = current.sessions.filterNot { it.id == session.id } + session) }
        selectSession(session.id)
        return session.id
    }

    /**
     * Searches every in-scope conversation on the desktop, including ones this phone has not cached.
     * The first matches load at once; [loadMoreSearchResults] continues, so no match is hidden.
     * Each invocation captures normalized query text and a fresh generation so superseded results
     * and errors leave the newer search completely untouched (T15 / PAL-015).
     */
    suspend fun searchSessions(query: String): List<Session> {
        if (query.isBlank() || !_state.value.supports("sessions.list")) return emptyList()
        val text = query.trim().take(200)
        val gen = ++searchGeneration
        val withIds = _state.value.has("search.ids")
        val fence = fence()
        val result = try {
            request("sessions.list", buildJsonObject { put("filter", text); put("offset", 0); if (withIds) put("withIds", true) }).jsonObject
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: Throwable) {
            if (gen != searchGeneration) throw StaleResultException()
            throw failure
        }
        if (gen != searchGeneration) return emptyList()
        val items = result["items"]?.jsonArray.orEmpty().map { WireCodec.json.decodeFromJsonElement(Session.serializer(), it) }
        val ids = result["ids"]?.jsonArray?.mapNotNull { it.jsonPrimitive.contentOrNull }.orEmpty()
        val search = SessionSearch(
            query = text,
            total = result["total"]?.jsonPrimitive?.intOrNull ?: (ids.size.takeIf { withIds } ?: items.size),
            ids = ids,
            nextOffset = if (withIds) null else result["nextOffset"]?.jsonPrimitive?.intOrNull,
            truncated = result["idsTruncated"]?.jsonPrimitive?.booleanOrNull == true,
            generation = gen,
        )
        mergeSummaries(items, fence) { current ->
            if (gen != searchGeneration) current else current.copy(search = search)
        }
        return if (gen == searchGeneration) items else emptyList()
    }
    /** The next matches of the current search: by ID when the desktop listed them, else by offset. */
    suspend fun loadMoreSearchResults() {
        val search = _state.value.search ?: return
        val gen = search.generation
        val normalizedQuery = search.query
        if (gen != searchGeneration) return
        if (search.ids.isNotEmpty() && _state.value.supports("sessions.batch")) {
            val loaded = _state.value.sessions.mapTo(HashSet(), Session::id)
            val next = search.ids.filter { it !in loaded }.take(50).ifEmpty { return }
            val nextSet = next.toHashSet()
            val fence = fence()
            val result = try {
                request("sessions.batch", buildJsonObject { put("sessionIds", JsonArray(next.map(::JsonPrimitive))) }).jsonObject
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Throwable) {
                if (gen != searchGeneration) throw StaleResultException()
                throw failure
            }
            if (gen != searchGeneration) return
            val items = result["items"]?.jsonArray.orEmpty()
                .map { WireCodec.json.decodeFromJsonElement(Session.serializer(), it) }
                .filter { it.id in nextSet }
            val gone = result["missing"]?.jsonArray?.mapNotNull { it.jsonPrimitive.contentOrNull }.orEmpty()
                .filterTo(HashSet()) { it in nextSet }
            val progressed = items.isNotEmpty() || gone.isNotEmpty()
            mergeSummaries(items, fence) { current ->
                val active = current.search
                if (gen != searchGeneration || active == null || active.generation != gen || active.query != normalizedQuery) {
                    current
                } else if (!progressed) {
                    current.copy(search = active.copy(ids = active.ids - nextSet, total = (active.total - nextSet.size).coerceAtLeast(0)))
                } else {
                    current.copy(search = active.copy(ids = active.ids - gone, total = (active.total - gone.size).coerceAtLeast(0)))
                }
            }
            return
        }
        val offset = search.nextOffset ?: return
        val fence = fence()
        val result = try {
            request("sessions.list", buildJsonObject { put("filter", normalizedQuery); put("offset", offset) }).jsonObject
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: Throwable) {
            if (gen != searchGeneration) throw StaleResultException()
            throw failure
        }
        if (gen != searchGeneration) return
        val items = result["items"]?.jsonArray.orEmpty().map { WireCodec.json.decodeFromJsonElement(Session.serializer(), it) }
        val rawNext = result["nextOffset"]?.jsonPrimitive?.intOrNull
        val nextOffset = rawNext?.takeIf { it > offset }
        mergeSummaries(items, fence) { current ->
            val active = current.search
            if (gen != searchGeneration || active == null || active.generation != gen || active.query != normalizedQuery) {
                current
            } else {
                current.copy(search = active.copy(nextOffset = nextOffset))
            }
        }
    }
    private suspend fun mergeSummaries(items: List<Session>, fence: ReadFence? = null, extra: (MobileState) -> MobileState = { it }) = updateState(remoteFence = fence, checkEpoch = false) { current ->
        // A summary from an older connection or pairing could restore a conversation that left scope.
        val existing = current.sessions.associateBy(Session::id)
        val incoming = items.map { CacheReconciler.mergeSession(existing[it.id], it) }.associateBy(Session::id)
        extra(current.copy(sessions = current.sessions.filterNot { it.id in incoming } + incoming.values))
    }

    private var authorizedSessionIds: Set<String> = emptySet()
    private fun fence() = commitGate.capture(_state.value.desktop?.desktopId, socketGeneration, _state.value.cacheEpoch)
    /** Same paired desktop, socket, scope and erasure epoch; used only for catalog display reads. */
    private fun authorityFenceCurrent(fence: ReadFence, epoch: Boolean = true) = !pairingTransition && _state.value.stagedPairing == null &&
        commitGate.authorityCurrent(fence) && fence.holds(_state.value, socketGeneration, epoch)
    /** Resource reads and state commits preserve authoritative snapshot ordering. */
    private fun fenceCurrent(fence: ReadFence, epoch: Boolean = true) = authorityFenceCurrent(fence, epoch) &&
        fence.snapshotGeneration == commitGate.snapshotGeneration
    /** [request] for a result shown on a screen: refused with [StaleResultException] when its fence no longer holds. */
    suspend fun read(method: String, params: JsonObject): JsonElement =
        commitGate.settled(if (method in ASKED_ONCE) 1 else READ_ATTEMPTS, ::fence, { authorityFenceCurrent(it) }) { request(method, params) }
    suspend fun request(method: String, params: JsonObject, timeoutMs: Long = REQUEST_TIMEOUT_MS): JsonElement {
        check(!pairingTransition && _state.value.stagedPairing == null) { "Finish or cancel pairing confirmation first" }
        require(_state.value.supports(method)) { "The desktop isn't connected or doesn't offer this right now." }
        val id = UUID.randomUUID().toString(); val deferred = CompletableDeferred<WireResponse>(); pendingResponses[id] = deferred
        if (socket?.send(WireCodec.encode(WireRequest(id = id, method = method, params = params))) != true) { pendingResponses.remove(id); error("The desktop is unreachable") }
        // withTimeoutOrNull: a deadline is reported as a failure, never as a cancellation of the caller.
        val response = try { withTimeoutOrNull(timeoutMs) { deferred.await() } } finally { pendingResponses.remove(id) } ?: throw RequestTimeoutException()
        response.error?.let { throw RemoteRequestException(it.code, it.message) }; return response.result ?: JsonNull
    }

    suspend fun mutate(method: String, params: JsonObject, label: String? = null): JsonElement {
        val digest = CanonicalJson.sha256(params)
        val existing = _state.value.pendingCommands.firstOrNull { it.method == method && it.paramsDigest == digest }
        return requestWithCommand(existing?.copy(params = params) ?: pendingCommand(UUID.randomUUID().toString(), method, params, null, label), null)
    }

    suspend fun prepareAction(method: String, params: JsonObject, boundProjectId: String? = null, label: String? = null): PreparedAction {
        require(_state.value.supports(method)) { "The desktop isn't connected or doesn't offer this right now." }
        val desktop = _state.value.desktop ?: error("Not paired"); val session = welcome ?: error("Not signed in to the desktop yet. Wait for Online and try again.")
        val connectionSigned = method == "sessions.send"
        check(!connectionSigned || session.sendAuthentication == "connection-key") {
            "Restart the updated PAL broker on your PC to send without a password or fingerprint. Your draft is saved."
        }
        val digest = CanonicalJson.sha256(params); val existing = _state.value.pendingCommands.firstOrNull { it.method == method && it.paramsDigest == digest }
        val commandId = existing?.commandId ?: UUID.randomUUID().toString()
        // Opening the key first reports a key reset before the desktop issues a challenge. Keystore reads stay off the main thread.
        val signature = withContext(Dispatchers.IO) { if (connectionSigned) pairing.connectionSignature(desktop.connectionAlias) else pairing.actionSignature(desktop.actionAlias) }
        val challenge = request("commands.challenge", buildJsonObject { put("method", method); put("paramsDigest", digest); put("commandId", commandId) }).jsonObject
        val challengeId = challenge.getValue("challengeId").jsonPrimitive.content; val nonce = challenge.getValue("nonce").jsonPrimitive.content
        val transcript = CanonicalJson.encode(SigningTranscripts.action(desktop.desktopId, desktop.deviceId, 1, session.scopeVersion, session.epoch,
            session.authSessionId, challengeId, nonce, method, digest, commandId)).toByteArray()
        val requiresUserAuthentication = ActionAuthenticationPolicy.actionRequiresPrompt(desktop, session, connectionSigned)
        return PreparedAction(method, params, commandId, challengeId, signature, requiresUserAuthentication, transcript,
            pendingCommand(commandId, method, params, boundProjectId, label))
    }
    suspend fun completeAction(action: PreparedAction, signature: ByteArray): JsonElement = requestWithCommand(action.command, Proof(action.challengeId, CanonicalJson.base64Url(signature)))
    fun signAuthenticated(action: PreparedAction): ByteArray {
        require(action.requiresUserAuthentication) { "This action does not use phone authentication" }
        return action.signature.run { update(action.transcript); sign() }
    }
    fun signWithoutAuthentication(action: PreparedAction): ByteArray {
        require(!action.requiresUserAuthentication) { "Phone authentication is required for this action" }
        return action.signature.run { update(action.transcript); sign() }
    }
    /**
     * Sends a prepared message in the repository's lifetime. Leaving the chat cannot cancel
     * the send or the cleanup of its accepted draft and images.
     */
    fun launchSend(action: PreparedAction, sessionId: String, sentText: String, attachmentIds: Set<String>, done: (Result<Unit>) -> Unit) {
        scope.launch {
            val result = try {
                completeAction(action, signWithoutAuthentication(action))
                Result.success(Unit)
            } catch (cancelled: CancellationException) { throw cancelled } catch (error: Throwable) { Result.failure(error) }
            withContext(Dispatchers.Main) { done(result) }
        }
    }
    suspend fun dismissLegacySendReview() = updateState { it.copy(legacySendCleanupReview = false) }
    suspend fun dismissCacheCapacityNotice() = updateState { it.copy(cacheCapacityExceeded = false) }
    /** The desktop's current time as this phone estimates it from the last sign-in. */
    fun desktopTime(): Long = System.currentTimeMillis() + serverOffset
    /** Records a committed upload in the repository's lifetime. */
    fun attachmentCommitted(localId: String, result: JsonObject) { scope.launch { runCatching { markAttachmentReady(localId, result) }.onFailure { failure -> updateState { it.copy(lastError = failure.message) } } } }
    /** Completes a prepared action in the repository's lifetime, so leaving the screen cannot cancel it midway. */
    fun launchAction(action: PreparedAction, signature: () -> ByteArray, done: (Result<JsonElement>) -> Unit) {
        scope.launch {
            val result = try { Result.success(completeAction(action, signature())) } catch (cancelled: CancellationException) { throw cancelled } catch (error: Throwable) { Result.failure(error) }
            withContext(Dispatchers.Main) { done(result) }
        }
    }

    suspend fun saveLocalDraft(sessionId: String, text: String, immediate: Boolean = false) = updateState(immediate = immediate, revertOnFailure = immediate) { current ->
        val session = current.sessions.firstOrNull { it.id == sessionId } ?: return@updateState current; val old = current.drafts[sessionId] ?: current.draft(session)
        val draftBytes = accounting.totalDraftBytesIfEdited(current.drafts, sessionId, text)
        val blobBytes = current.attachments.distinctBy(LocalAttachment::id).sumOf { SecureStore.encryptedSize(it.size) }
        if (draftBytes + blobBytes > 19L * 1024 * 1024) throw CacheCapacityException("Private offline drafts have reached the 20 MiB device limit")
        current.copy(drafts = current.drafts + (sessionId to old.edited(text, session)), cacheCapacityExceeded = false)
    }
    /** Once dispatched, an autosave must finish even if typing, rotation or navigation replaces the editor. */
    fun autosaveDraft(sessionId: String) {
        scope.launch {
            try { syncDraft(sessionId) }
            catch (cancelled: CancellationException) { throw cancelled }
            catch (failure: Exception) {
                // A fresh snapshot reconciles a revision mismatch and exposes only genuine text conflicts.
                if (failure is RemoteRequestException && failure.code == "REVISION_CONFLICT") snapshotRequests.trySend(Unit)
                else if (_state.value.connection is ConnectionState.Online) updateState { it.copy(lastError = failure.message) }
            }
        }
    }
    suspend fun syncDraft(sessionId: String) = draftMutexes.getOrPut(sessionId) { Mutex() }.withLock { syncDraftLocked(sessionId) }
    private suspend fun syncDraftLocked(sessionId: String) {
        // A disconnected write or accepted send can have reached the PC before its revision reached us.
        if (_state.value.drafts[sessionId]?.pendingTextHash != null && _state.value.supports("sessions.get"))
            refreshSession(sessionId)
        val current = _state.value
        if (!current.supports("drafts.put")) return
        val draft = current.drafts[sessionId] ?: return
        val session = current.sessions.firstOrNull { it.id == sessionId } ?: return
        if (!session.draftIncluded || !current.draftEditable(session) || draft.remoteRevision != session.draftRevision) return
        if (!draft.dirty || draft.conflict) return
        putDraft(sessionId, draft.text, draft.remoteRevision, session.draftAttachments.map(DraftAttachment::id))
    }
    /** Saves [text] as the desktop draft; [desktopAttachmentIds] are the shown desktop attachments it keeps. */
    private suspend fun putDraft(sessionId: String, text: String, expectedRevision: String, desktopAttachmentIds: List<String>) {
        val origin = fence()
        // requestWithCommand persists this marker along with the command ID before sending.
        check(updateState { current ->
            if (!authorityFenceCurrent(origin)) throw StaleResultException()
            val local = current.drafts[sessionId] ?: error("Conversation draft is unavailable")
            if (local.conflict || local.remoteRevision != expectedRevision)
                throw RemoteRequestException("REVISION_CONFLICT", "The draft changed before saving")
            current.copy(drafts = current.drafts + (sessionId to CacheReconciler.awaitingDraftWrite(local, text)))
        }) { "The desktop connection changed before saving" }
        val result = mutate("drafts.put", buildJsonObject { put("sessionId", sessionId); put("text", text); put("expectedRevision", expectedRevision)
            if (_state.value.sessions.firstOrNull { it.id == sessionId }?.draftAttachmentCount != 0) put("desktopAttachmentIds", JsonArray(desktopAttachmentIds.map(::JsonPrimitive))) }).jsonObject
        val revision = result.getValue("revision").jsonPrimitive.content
        val attachments = result["draftAttachments"]?.let { WireCodec.json.decodeFromJsonElement(ListSerializer(DraftAttachment.serializer()), it) }
        updateState { current ->
            // A concurrent snapshot can start before this reply. The draft revision orders
            // the two for this session, while the authority fence still rejects a replaced desktop.
            if (!authorityFenceCurrent(origin)) return@updateState current
            val latest = current.drafts[sessionId] ?: return@updateState current
            current.copy(drafts = current.drafts + (sessionId to CacheReconciler.acknowledgeDraft(latest, text, revision)),
                sessions = current.sessions.map { session -> if (session.id == sessionId &&
                    (session.draftRevision.toBigIntegerOrNull() ?: java.math.BigInteger.ZERO) <= revision.toBigInteger())
                    session.copy(draft = text, draftIncluded = true, draftRevision = revision, draftAttachments = attachments ?: session.draftAttachments,
                        draftAttachmentCount = attachments?.size ?: session.draftAttachmentCount) else session })
        }
    }
    /** W10: takes one desktop attachment out of [sessionId]'s draft, at the user's explicit request; the text stays. */
    suspend fun removeDesktopAttachment(sessionId: String, attachmentId: String) = draftMutexes.getOrPut(sessionId) { Mutex() }.withLock {
        val current = _state.value; val session = current.sessions.first { it.id == sessionId }
        require(current.showsDesktopAttachments(session)) { "Reopen this conversation to review its desktop attachments" }
        val draft = current.draft(session)
        require(!draft.conflict) { "Resolve the draft conflict first" }
        putDraft(sessionId, draft.text, draft.remoteRevision, session.draftAttachments.map(DraftAttachment::id).filter { it != attachmentId })
    }
    /** Minecraft Workspace (minecraft.v1): offline target identity, read-only LinkGrants, SHA-256 build parity, and effective resource resolution. */
    suspend fun mcStatus(): MinecraftStatus =
        WireCodec.json.decodeFromJsonElement(MinecraftStatus.serializer(), read("mc.status", JsonObject(emptyMap())))

    suspend fun mcDetect(sessionId: String? = null, projectId: String? = null, path: String? = null): TargetIdentity =
        WireCodec.json.decodeFromJsonElement(TargetIdentity.serializer(), read("mc.detect", buildJsonObject {
            sessionId?.let { put("sessionId", it) }
            projectId?.let { put("projectId", it) }
            path?.let { put("path", it) }
        }))

    suspend fun mcListLinks(sessionId: String? = null, projectId: String? = null, sourceCwd: String? = null): List<LinkGrant> =
        read("mc.links.list", buildJsonObject {
            sessionId?.let { put("sessionId", it) }
            projectId?.let { put("projectId", it) }
            sourceCwd?.let { put("sourceCwd", it) }
        }).jsonArray.map { WireCodec.json.decodeFromJsonElement(LinkGrant.serializer(), it) }

    suspend fun mcCheckParity(
        sessionId: String? = null,
        projectId: String? = null,
        modRoot: String? = null,
        linkId: String? = null,
        packRoot: String? = null,
        modId: String? = null,
    ): ParityReport =
        WireCodec.json.decodeFromJsonElement(ParityReport.serializer(), read("mc.parity", buildJsonObject {
            sessionId?.let { put("sessionId", it) }
            projectId?.let { put("projectId", it) }
            modRoot?.let { put("modRoot", it) }
            linkId?.let { put("linkId", it) }
            packRoot?.let { put("packRoot", it) }
            modId?.let { put("modId", it) }
        }))

    suspend fun mcResolveResource(
        resourceId: String,
        sessionId: String? = null,
        projectId: String? = null,
        targetRoot: String? = null,
        linkId: String? = null,
        domain: String? = null,
        modRoot: String? = null,
    ): ResourceResolution =
        WireCodec.json.decodeFromJsonElement(ResourceResolution.serializer(), read("mc.resolveResource", buildJsonObject {
            put("resourceId", resourceId)
            sessionId?.let { put("sessionId", it) }
            projectId?.let { put("projectId", it) }
            targetRoot?.let { put("targetRoot", it) }
            linkId?.let { put("linkId", it) }
            domain?.let { put("domain", it) }
            modRoot?.let { put("modRoot", it) }
        }))

    private fun mcScope(sessionId: String?, projectId: String?): JsonObjectBuilder.() -> Unit = { if (sessionId != null) put("sessionId", sessionId) else if (projectId != null) put("projectId", projectId) }

    /** Every operation the desktop's Minecraft tools offer, with the inputs each one takes. */
    suspend fun mcCatalog(): List<MinecraftOperation> = read("mc.catalog", JsonObject(emptyMap())).jsonArray.map { WireCodec.json.decodeFromJsonElement(MinecraftOperation.serializer(), it) }

    /** Runs one operation. A first look at a large pack takes longer than an ordinary read; [mcCancel] with the same id stops it. */
    suspend fun mcRun(name: String, args: JsonObject, requestId: String, sessionId: String? = null, projectId: String? = null): JsonObject {
        val params = buildJsonObject { mcScope(sessionId, projectId)(); put("name", name); put("args", args); put("requestId", requestId) }
        return commitGate.settled(1, ::fence, { authorityFenceCurrent(it) }) { request("mc.run", params, MINECRAFT_TIMEOUT_MS) }.jsonObject
    }
    /** Best effort: a request that already ended has nothing to stop. */
    suspend fun mcCancel(requestId: String) { if (_state.value.supports("mc.cancel")) runCatching { request("mc.cancel", buildJsonObject { put("requestId", requestId) }, 5_000L) } }

    /** Marks a finding as intended, or takes the mark back. */
    suspend fun mcPin(reportId: String, fingerprint: String, pinned: Boolean, sessionId: String? = null, projectId: String? = null) {
        mutate("mc.pin", buildJsonObject { mcScope(sessionId, projectId)(); put("reportId", reportId); put("fingerprint", fingerprint); put("pinned", pinned) })
    }
    suspend fun mcPage(reportId: String, field: String, offset: Int, sessionId: String? = null, projectId: String? = null): JsonObject =
        read("mc.page", buildJsonObject { mcScope(sessionId, projectId)(); put("reportId", reportId); put("field", field); put("offset", offset) }).jsonObject

    /** Has the desktop keep a report for [sessionId], or only the [findings] of it that were chosen; the answer names it for the next message. */
    suspend fun mcAttach(sessionId: String, reportId: String, findings: List<String> = emptyList()): AttachedEvidence =
        WireCodec.json.decodeFromJsonElement(AttachedEvidence.serializer(), mutate("mc.evidence.attach", buildJsonObject { put("sessionId", sessionId); put("reportId", reportId); if (findings.isNotEmpty()) put("findings", JsonArray(findings.map(::JsonPrimitive))) }))

    suspend fun mcLinkDefaults(sessionId: String?): LinkDefaults =
        WireCodec.json.decodeFromJsonElement(LinkDefaults.serializer(), read("mc.links.defaults", buildJsonObject { sessionId?.let { put("sessionId", it) } }))

    suspend fun mcProfileGet(): MinecraftProfileResponse =
        WireCodec.json.decodeFromJsonElement(MinecraftProfileResponse.serializer(), read("owner.mc.profile.get", JsonObject(emptyMap())))

    suspend fun mcInvalidateCache(targetPath: String? = null) {
        mutate("owner.mc.invalidate", buildJsonObject { targetPath?.let { put("targetPath", it) } })
    }

    /** W11: pins or unpins a reply; the desktop shows it as a bookmark. */
    suspend fun setBookmark(message: Message, bookmarked: Boolean) {
        val fence = fence()
        val result = mutate("messages.bookmark", buildJsonObject { put("sessionId", message.sessionId); put("messageId", message.id); put("bookmarked", bookmarked) })
        val updated = WireCodec.json.decodeFromJsonElement(Message.serializer(), result)
        updateState(remoteFence = fence) { current -> current.copy(messages = mergeMessages(current.messages, listOf(updated))) }
    }
    /** The pinned replies of [sessionId], newest pin first. */
    suspend fun pinnedReplies(sessionId: String): List<Message> =
        read("messages.bookmarks", buildJsonObject { put("sessionId", sessionId) }).jsonObject["items"]?.jsonArray.orEmpty()
            .map { WireCodec.json.decodeFromJsonElement(Message.serializer(), it) }
    /** What a desktop draft attachment contains: an image's reduced copy bound to the original's digest, or a text file's opening. */
    suspend fun desktopAttachmentPreview(sessionId: String, attachmentId: String): DesktopAttachmentPreview {
        val fence = fence()
        val metadata = request("drafts.attachmentPreview", buildJsonObject { put("sessionId", sessionId); put("attachmentId", attachmentId) }).jsonObject
        val preview = if (metadata["kind"]?.jsonPrimitive?.contentOrNull == "text")
            DesktopAttachmentPreview.Text(metadata.getValue("text").jsonPrimitive.content, metadata["truncated"]?.jsonPrimitive?.booleanOrNull == true)
        else DesktopAttachmentPreview.Image(readPreview(metadata))
        if (!fenceCurrent(fence)) throw StaleResultException()
        return preview
    }

    /** Serialize pending autosaves before binding the send signature to draft/config revisions. */
    /**
     * [workbenchAcknowledged]: the Files/Images/Analysis selection the person saw would pause when
     * this phone takes the conversation over (workbench.takeover); the desktop requires exactly it.
     */
    suspend fun prepareSend(sessionId: String, text: String, webSearch: Boolean = false, workbenchAcknowledged: List<String>? = null, originalFiles: List<String> = emptyList(), references: List<JsonObject> = emptyList()): PreparedAction = draftMutexes.getOrPut(sessionId) { Mutex() }.withLock {
        require(_state.value.pendingCommands.none { it.sessionId == sessionId && it.method == "sessions.send" }) { "Review the previous send outcome before sending another message" }
        val initial = _state.value.sessions.first { it.id == sessionId }
        require(initial.canSend && initial.draftIncluded) { "This session is not ready to send" }
        require(initial.draftAttachmentCount != null) { "Restart the updated PAL broker on your PC to synchronize desktop attachments before sending. Your draft is saved." }
        require(_state.value.draftEditable(initial)) { "This draft has desktop attachments. Update PAL on your PC to review them here, or send it from the PC." }
        require(initial.draftAttachments.isEmpty() || _state.value.supports("attachments.commit")) { "Sending this draft's desktop attachments needs the attachment permission. Remove them, or send from the PC." }
        require(!webSearch || _state.value.canSearchWeb(initial)) { "Web search is unavailable for this conversation" }
        require(initial.workbenchTakeover != "acknowledge" || workbenchAcknowledged != null || !_state.value.has("workbench.takeover")) { "Confirm continuing on this phone without the conversation's Files, Images and Analysis first." }
        require(!_state.value.draft(initial).conflict) { "Resolve the desktop draft conflict before sending" }
        check(saveLocalDraft(sessionId, text, immediate = true)) { PRIVATE_CACHE_ERROR }
        syncDraftLocked(sessionId)
        val current = _state.value
        val session = current.sessions.first { it.id == sessionId }
        val draft = current.draft(session)
        require(!draft.conflict && draft.text == text) { "Draft changed. Review the current text before sending" }
        val now = desktopTime()
        val attachments = current.attachments.filter { it.sessionId == sessionId }
        require(attachments.all { it.reviewedAt != null }) { "Review every image before sending" }
        val expired = attachments.filter { it.remoteStatus == "ready" && it.remoteAttachmentId != null && !it.readyAt(now) }
        if (expired.isNotEmpty()) { expireAttachments(expired.mapTo(HashSet(), LocalAttachment::id)); error("The desktop discarded an uploaded image after an hour. Upload it again before sending.") }
        require(attachments.all { it.readyAt(now) }) { "Finish uploading the images before sending" }
        // The desktop draft's attachments go as shown here, bound by their content digests.
        val desktop = session.draftAttachments
        require(current.draftEditable(session)) { "The desktop draft attachments changed. Review them again before sending" }
        require(desktop.count { it.kind == "image" } + attachments.size <= 4) { "Attach at most four images, counting the desktop draft's" }
        prepareAction("sessions.send", buildJsonObject {
            put("sessionId", sessionId); put("text", text)
            put("attachments", JsonArray(attachments.map { JsonPrimitive(it.remoteAttachmentId!!) }))
            // What the person referenced for this message; the desktop resolves and authorizes each again when it is sent.
            if (references.isNotEmpty()) put("references", JsonArray(references.distinct().take(8)))
            if (originalFiles.isNotEmpty()) put("originalFiles", JsonArray(originalFiles.distinct().map(::JsonPrimitive)))
            if (desktop.isNotEmpty()) put("desktopAttachments", JsonArray(desktop.map { buildJsonObject { put("id", it.id); put("sha256", it.sha256) } }))
            put("webSearch", webSearch); put("expectedDraftRevision", draft.remoteRevision); put("expectedConfigRevision", session.configRevision)
            // The connection this phone shows is the one the send is bound to (sessions.routeRevision).
            if (current.has("sessions.routeRevision")) session.routeRevision?.let { put("expectedRouteRevision", it) }
            if (session.workbenchTakeover == "acknowledge" && workbenchAcknowledged != null) put("workbenchAcknowledged", JsonArray(workbenchAcknowledged.map(::JsonPrimitive)))
            // This phone's zone as it is now; a retry repeats the parameters it was accepted with, wherever the phone is by then.
            if (current.has(ClientTime.FEATURE)) ClientTime.current()?.let { put("clientContext", it) }
        })
    }
    suspend fun keepLocalDraft(sessionId: String, reviewedRevision: String) {
        updateState { current ->
            val draft = current.drafts[sessionId] ?: return@updateState current
            val remote = draft.remoteText ?: return@updateState current
            if (!draft.conflict || draft.remoteRevision != reviewedRevision) return@updateState current
            current.copy(drafts = current.drafts + (sessionId to CacheReconciler.acknowledgeDraft(draft, remote, reviewedRevision)))
        }
        autosaveDraft(sessionId)
    }
    suspend fun reloadRemoteDraft(sessionId: String, reviewedRevision: String) = updateState { current ->
        val draft = current.drafts[sessionId] ?: return@updateState current
        val remote = draft.remoteText ?: return@updateState current
        if (!draft.conflict || draft.remoteRevision != reviewedRevision) return@updateState current
        current.copy(drafts = current.drafts + (sessionId to LocalDraft(sessionId, remote, draft.remoteRevision, dirty = false)))
    }
    /**
     * After the desktop accepted a send: its text leaves the draft unless newer typing replaced it, and
     * its images leave the phone. Metadata is saved first and the image files go after, so a crash in
     * between leaves only files no draft refers to, which the next start removes.
     */
    suspend fun clearAcceptedDraft(sessionId: String, sentText: String, attachmentIds: Set<String>, submittedRevision: String) {
        val saved = updateState(immediate = true) { current -> val session = current.sessions.firstOrNull { it.id == sessionId } ?: return@updateState current; val draft = current.drafts[sessionId] ?: current.draft(session)
            current.copy(drafts = current.drafts + (sessionId to CacheReconciler.afterAcceptedSend(draft, sentText, submittedRevision)),
                attachments = current.attachments.filterNot { it.id in attachmentIds }) }
        if (saved) attachmentIds.forEach { store.deleteBlob(it) }
        snapshotRequests.trySend(Unit)
    }
    fun recordScrollPosition(position: SessionScrollPosition) {
        if (_state.value.scrollPositions[position.sessionId] == position) return
        scope.launch(start = CoroutineStart.UNDISPATCHED) { updateState { current ->
            if (current.sessions.none { it.id == position.sessionId }) current
            else current.copy(scrollPositions = current.scrollPositions + (position.sessionId to position))
        } }
    }

    suspend fun loadMessages(sessionId: String) {
        if (_state.value.selectedSessionId != sessionId) selectSession(sessionId); if (!_state.value.supports("sessions.messages")) return
        val fence = fence()
        val result = request("sessions.messages", buildJsonObject { put("sessionId", sessionId); put("limit", 100) }).jsonObject
        val incoming = result["items"]?.jsonArray?.map { WireCodec.json.decodeFromJsonElement(Message.serializer(), it) }.orEmpty()
        val before = result["before"]?.jsonPrimitive?.contentOrNull
        updateState(System.currentTimeMillis(), remoteFence = fence) { current ->
            if (current.sessions.none { it.id == sessionId }) return@updateState current
            val baseBoundaries = current.historyBoundaries.ifEmpty { CacheReconciler.boundariesFrom(current.messagesBefore) }
            val merged = CacheReconciler.mergeHistoryPage(current.messages, baseBoundaries, sessionId, incoming, before, requestedBefore = null)
            current.copy(messages = merged.messages, historyBoundaries = merged.boundaries, messagesBefore = merged.messagesBeforeMap())
        }
    }
    suspend fun loadOlderMessages(sessionId: String) {
        val before = _state.value.messagesBefore[sessionId] ?: return
        val fence = fence()
        val result = request("sessions.messages", buildJsonObject { put("sessionId", sessionId); put("before", before); put("limit", 100) }).jsonObject
        val incoming = result["items"]?.jsonArray?.map { WireCodec.json.decodeFromJsonElement(Message.serializer(), it) }.orEmpty()
        val next = result["before"]?.jsonPrimitive?.contentOrNull
        updateState(System.currentTimeMillis(), remoteFence = fence) { current ->
            if (current.sessions.none { it.id == sessionId }) return@updateState current
            if (current.messagesBefore[sessionId] != before) return@updateState current
            val baseBoundaries = current.historyBoundaries.ifEmpty { CacheReconciler.boundariesFrom(current.messagesBefore) }
            val merged = CacheReconciler.mergeHistoryPage(current.messages, baseBoundaries, sessionId, incoming, next, requestedBefore = before)
            current.copy(messages = merged.messages, historyBoundaries = merged.boundaries, messagesBefore = merged.messagesBeforeMap())
        }
    }
    /** The newest Activity page; [loadOlderActivity] continues past it when the desktop pages Activity. */
    suspend fun loadActivity(sessionId: String) {
        val fence = fence()
        if (!_state.value.supports("activity.page")) {
            val incoming = request("activity.list", buildJsonObject { put("sessionId", sessionId); put("limit", 100) }).jsonArray
                .map { WireCodec.json.decodeFromJsonElement(Message.serializer(), it) }
            updateState(remoteFence = fence) { current -> current.copy(messages = mergeMessages(current.messages, incoming)) }
            return
        }
        val result = request("activity.page", buildJsonObject { put("sessionId", sessionId); put("limit", 100) }).jsonObject
        applyActivity(sessionId, result, fence)
    }
    suspend fun loadOlderActivity(sessionId: String) {
        val before = _state.value.activityBefore[sessionId] ?: return
        val fence = fence()
        val result = request("activity.page", buildJsonObject { put("sessionId", sessionId); put("before", before); put("limit", 100) }).jsonObject
        applyActivity(sessionId, result, fence)
    }
    private suspend fun applyActivity(sessionId: String, result: JsonObject, fence: ReadFence) {
        val incoming = result["items"]?.jsonArray.orEmpty().map { WireCodec.json.decodeFromJsonElement(Message.serializer(), it) }
        val before = result["before"]?.jsonPrimitive?.contentOrNull
        updateState(remoteFence = fence) { current -> if (current.sessions.none { it.id == sessionId }) current else current.copy(messages = mergeMessages(current.messages, incoming),
            activityBefore = if (before == null) current.activityBefore - sessionId else current.activityBefore + (sessionId to before)) }
    }
    /**
     * MOB-004: a provider's or conversation's catalog, saying when an endpoint lists no models
     * (models.listing) so the screen can ask for a typed ID instead of reporting a failure.
     */
    suspend fun modelCatalog(provider: String, sessionId: String? = null, connectionId: String? = null): ModelCatalog {
        if (!_state.value.has("models.listing")) return ModelCatalog(models(provider, refresh = true, sessionId = sessionId, connectionId = connectionId))
        if (!_state.value.supports("providers.models")) return ModelCatalog(emptyList())
        val fence = fence()
        val result = request("providers.models", buildJsonObject { put("provider", provider); sessionId?.let { put("sessionId", it) }; connectionId?.takeIf(String::isNotBlank)?.let { put("connectionId", it) }; put("listing", true) })
        val sessionStillAuthorized = sessionId == null || (sessionId in authorizedSessionIds && _state.value.sessions.any { it.id == sessionId })
        if (!authorityFenceCurrent(fence) || !sessionStillAuthorized) throw StaleResultException()
        val listing = WireCodec.json.decodeFromJsonElement(ModelListing.serializer(), result)
        return ModelCatalog(listing.items, listing.unlisted)
    }
    /** The models one use other than a conversation can be given: the account's own list with what the desktop names itself (models.uses). */
    suspend fun modelsFor(provider: String, use: String, connectionId: String? = null, task: String? = null): ModelCatalog {
        if (use == "chat") return modelCatalog(provider, connectionId = connectionId)
        if (!_state.value.has("models.uses")) return ModelCatalog(emptyList())
        val fence = fence()
        val result = request("providers.models", buildJsonObject { put("provider", provider); put("operation", use); task?.let { put("task", it) }; connectionId?.takeIf(String::isNotBlank)?.let { put("connectionId", it) }; put("listing", true) })
        if (!authorityFenceCurrent(fence)) throw StaleResultException()
        val listing = WireCodec.json.decodeFromJsonElement(ModelListing.serializer(), result)
        return ModelCatalog(listing.items, listing.unlisted, listing.problem)
    }
    suspend fun models(provider: String, refresh: Boolean = false, sessionId: String? = null, connectionId: String? = null): List<ModelOption> {
        val cached = ((_state.value.providers[provider] as? JsonObject)?.get("models") as? JsonArray).orEmpty().mapNotNull { runCatching { WireCodec.json.decodeFromJsonElement(ModelOption.serializer(), it) }.getOrNull() }
        if (!refresh && sessionId == null && cached.isNotEmpty()) return cached; if (!_state.value.supports("providers.models")) return emptyList()
        val fence = fence()
        val result = request("providers.models", buildJsonObject { put("provider", provider); sessionId?.let { put("sessionId", it) }; connectionId?.takeIf(String::isNotBlank)?.let { put("connectionId", it) } })
        // A routine snapshot may publish while this display-only catalog request is in flight. It
        // does not revoke the desktop. A session-scoped catalog still needs that exact session in
        // the current authorized snapshot; all other resource reads remain snapshot-fenced.
        val sessionStillAuthorized = sessionId == null || (sessionId in authorizedSessionIds && _state.value.sessions.any { it.id == sessionId })
        if (!authorityFenceCurrent(fence) || !sessionStillAuthorized) throw StaleResultException()
        return result.jsonArray.map { WireCodec.json.decodeFromJsonElement(ModelOption.serializer(), it) }
    }

    suspend fun importImage(sessionId: String, uri: android.net.Uri): LocalAttachment {
        val (attachment, bytes) = try { decodePrivateImage(app, sessionId, uri) } catch (denied: SecurityException) {
            throw IllegalStateException("PAL wasn't allowed to read this image. Share or pick it again from the app that has it.", denied)
        }
        require(_state.value.attachments.filter { it.sessionId == sessionId }.size < 4) { "A message can contain at most four images" }
        val distinctBlobBytes = _state.value.attachments.distinctBy(LocalAttachment::id).sumOf { SecureStore.encryptedSize(it.size) }
        val draftBytes = stateMutex.withLock { accounting.syncDrafts(_state.value.drafts) }
        if (distinctBlobBytes + draftBytes + SecureStore.encryptedSize(attachment.size) > CacheRetention.PERSISTED_BYTES) {
            throw CacheCapacityException()
        }
        store.writeBlob(attachment.id, bytes)
        // Not imported until its record is saved within the 20 MiB encrypted budget; the image file goes with a failed save.
        if (!updateState(immediate = true, revertOnFailure = true) { it.copy(attachments = it.attachments + attachment) }) {
            runCatching { store.deleteBlob(attachment.id) }
            if (lastWriteResult == WriteResult.CapacityExceeded) throw CacheCapacityException()
            error(PRIVATE_CACHE_ERROR)
        }
        return attachment
    }
    suspend fun attachmentPreview(localId: String): ByteArray {
        require(_state.value.attachments.any { it.id == localId }) { "Attachment is no longer available" }
        return store.readBlob(localId)
    }
    suspend fun markAttachmentReviewed(localId: String) = check(updateState(immediate = true, revertOnFailure = true) { current ->
        require(current.attachments.any { it.id == localId }) { "Attachment is no longer available" }
        current.copy(attachments = current.attachments.map { if (it.id == localId) it.copy(reviewedAt = System.currentTimeMillis()) else it })
    }) { PRIVATE_CACHE_ERROR }
    /** The record goes first, then the file: a crash in between leaves an unreferenced file the next start removes. */
    suspend fun removeAttachment(id: String) {
        check(updateState(immediate = true, revertOnFailure = true) { it.copy(attachments = it.attachments.filterNot { item -> item.id == id }) }) { PRIVATE_CACHE_ERROR }
        store.deleteBlob(id)
    }
    /** Removes the private copy now and, when the desktop still holds the upload, asks it to discard it. */
    suspend fun discardAttachment(id: String) {
        val local = _state.value.attachments.firstOrNull { it.id == id }
        removeAttachment(id)
        val remote = local?.remoteAttachmentId ?: return
        if (_state.value.supports("attachments.abort")) scope.launch { runCatching { mutate("attachments.abort", buildJsonObject { put("attachmentId", remote) }) } }
    }
    private suspend fun expireAttachments(ids: Set<String>) {
        if (ids.isEmpty()) return
        updateState(immediate = true) { current -> current.copy(attachments = current.attachments.map { if (it.id in ids) it.withoutRemote() else it }) }
    }
    suspend fun uploadAttachment(localId: String, initial: JsonObject? = null): JsonObject {
        var local = _state.value.attachments.firstOrNull { it.id == localId } ?: error("Attachment is no longer available")
        require(local.reviewedAt != null) { "Review this image before uploading it" }
        var upload = initial ?: local.remoteAttachmentId?.let { remoteId ->
            try { request("attachments.status", buildJsonObject { put("attachmentId", remoteId) }).jsonObject }
            catch (error: RemoteRequestException) {
                if (error.code != "ATTACHMENT_INVALID") throw error
                expireAttachments(setOf(localId))
                throw RemoteRequestException(error.code, "The desktop discarded this unfinished upload. Upload it again.")
            }
        } ?: error("Upload has not started")
        val attachmentId = upload.getValue("attachmentId").jsonPrimitive.content; val uploadId = upload.getValue("uploadId").jsonPrimitive.content; var offset = upload["offset"]?.jsonPrimitive?.intOrNull ?: 0
        // The upload's identity is saved before its first byte leaves, so it can resume after a crash.
        check(updateState(immediate = true) { current ->
            check(!pairingTransition && current.stagedPairing == null) { "Finish or cancel pairing confirmation first" }
            current.copy(attachments = current.attachments.map { if (it.id == localId) it.copy(remoteAttachmentId = attachmentId, uploadId = uploadId, committedOffset = offset, remoteStatus = upload["status"]?.jsonPrimitive?.contentOrNull ?: "uploading", remoteExpiresAt = upload["expiresAt"]?.jsonPrimitive?.longOrNull) else it })
        }) { PRIVATE_CACHE_ERROR }
        local = _state.value.attachments.first { it.id == localId }
        val bytes = store.readBlob(local.id)
        require(bytes.size == local.size && offset in 0..bytes.size)
        while (offset < bytes.size) {
            val count = minOf(256 * 1024, bytes.size - offset); val progress = CompletableDeferred<JsonObject>(); uploadProgress[uploadId] = progress
            val uuid = UUID.fromString(uploadId); val frame = ByteBuffer.allocate(24 + count).order(ByteOrder.BIG_ENDIAN).putLong(uuid.mostSignificantBits).putLong(uuid.leastSignificantBits).putLong(offset.toLong()).put(bytes, offset, count).array()
            if (socket?.send(ByteString.of(*frame)) != true) { uploadProgress.remove(uploadId); error("The desktop is unreachable") }
            val result = try { withTimeoutOrNull(REQUEST_TIMEOUT_MS) { progress.await() } } finally { uploadProgress.remove(uploadId) } ?: throw RequestTimeoutException()
            val next = result["offset"]?.jsonPrimitive?.intOrNull ?: error("Upload progress is missing")
            require(next == offset + count) { "Desktop reported an invalid upload offset" }; offset = next
            updateState { current -> current.copy(attachments = current.attachments.map { if (it.id == localId) it.copy(committedOffset = offset) else it }) }
        }
        return upload
    }
    /** Ready only once saved: on a failed save the image stays not ready, so it is never sent unconfirmed. */
    suspend fun markAttachmentReady(localId: String, result: JsonObject) = check(updateState(immediate = true, revertOnFailure = true) { current -> current.copy(attachments = current.attachments.map { if (it.id == localId) it.copy(remoteAttachmentId = result["attachmentId"]?.jsonPrimitive?.contentOrNull, uploadId = result["uploadId"]?.jsonPrimitive?.contentOrNull ?: it.uploadId, committedOffset = result["offset"]?.jsonPrimitive?.intOrNull ?: it.committedOffset, remoteStatus = result["status"]?.jsonPrimitive?.contentOrNull ?: "ready", remoteExpiresAt = result["expiresAt"]?.jsonPrimitive?.longOrNull ?: it.remoteExpiresAt) else it }) }) { PRIVATE_CACHE_ERROR }
    /** Reads a preview's bytes in parts and checks them against the digest the desktop named. */
    private suspend fun readPreview(metadata: JsonObject): ApprovalPreview {
        val readId = metadata.getValue("readId").jsonPrimitive.content; val size = metadata.getValue("size").jsonPrimitive.int
        require(size in 1..1_048_576) { "Preview is too large" }
        val output = ByteArray(size); var offset = 0
        while (offset < size) {
            val expected = minOf(256 * 1024, size - offset); val binary = CompletableDeferred<Pair<Long, ByteArray>>(); binaryReads[readId] = binary
            val response = try { request("attachments.read", buildJsonObject { put("readId", readId); put("offset", offset); put("length", expected) }).jsonObject } catch (error: Throwable) { binaryReads.remove(readId); throw error }
            val (frameOffset, payload) = try { withTimeoutOrNull(REQUEST_TIMEOUT_MS) { binary.await() } } finally { binaryReads.remove(readId) } ?: throw RequestTimeoutException()
            require(frameOffset == offset.toLong() && response["bytes"]?.jsonPrimitive?.intOrNull == payload.size && payload.size in 1..expected) { "Desktop returned an invalid preview part" }
            payload.copyInto(output, offset); offset += payload.size
        }
        val hash = android.util.Base64.encodeToString(MessageDigest.getInstance("SHA-256").digest(output), android.util.Base64.URL_SAFE or android.util.Base64.NO_WRAP or android.util.Base64.NO_PADDING)
        require(hash == metadata["sha256"]?.jsonPrimitive?.contentOrNull) { "Preview integrity check failed" }
        return ApprovalPreview(output, metadata.getValue("mime").jsonPrimitive.content, metadata.getValue("imageDigest").jsonPrimitive.content)
    }
    suspend fun approvalPreview(approval: Approval): ApprovalPreview {
        val fence = fence()
        try {
            val metadata = request("approvals.preview", buildJsonObject { put("approvalId", approval.id); put("revision", approval.revision); put("digest", approval.digest) }).jsonObject
            val preview = readPreview(metadata)
            if (!fenceCurrent(fence)) throw StaleResultException()
            return preview
        } catch (error: RemoteRequestException) {
            when (error.code) {
                "APPROVAL_GONE" -> retireApproval(approval.identity())
                "REVISION_CONFLICT" -> snapshotRequests.trySend(Unit)
            }
            throw error
        }
    }

    suspend fun fullMessage(message: Message): String {
        if (!message.contentTruncated) return message.text
        require(_state.value.supports("sessions.messagePart")) { "This desktop cannot load the full message" }
        val parts = message.textParts ?: error("The desktop did not describe the message parts")
        require(parts.encoding == "unicode-scalar" && parts.count in 1..64 && parts.partChars in 1..32_768) { "Message is too large to open safely on this phone" }
        val fence = fence()
        val content = StringBuilder(minOf(message.contentChars ?: 0, 2_100_000).toInt())
        repeat(parts.count) { part ->
            val result = request("sessions.messagePart", buildJsonObject { put("sessionId", message.sessionId); put("messageId", message.id); put("revision", message.revision); put("part", part) }).jsonObject
            require(result["messageId"]?.jsonPrimitive?.contentOrNull == message.id && result["revision"]?.jsonPrimitive?.contentOrNull == message.revision) { "Message changed while it was loading" }
            require(result["part"]?.jsonPrimitive?.intOrNull == part && result["count"]?.jsonPrimitive?.intOrNull == parts.count && result["encoding"]?.jsonPrimitive?.contentOrNull == "unicode-scalar") { "Desktop returned an invalid message part" }
            val next = result["content"]?.jsonPrimitive?.content ?: error("Message part is missing")
            require(content.length + next.length <= 2_100_000) { "Message is too large to open safely on this phone" }
            content.append(next)
        }
        // A message erased (or a phone re-paired) while its parts loaded is not shown.
        if (!fenceCurrent(fence)) throw StaleResultException()
        return content.toString()
    }

    private suspend fun requestWithCommand(command: PendingCommand, proof: Proof?): JsonElement {
        require(_state.value.supports(command.method)) { "The desktop isn't connected or doesn't offer this right now." }
        // The command ID is durable before the request leaves, so a crash can be reconciled.
        check(updateState(immediate = true) { current ->
            check(!pairingTransition && current.stagedPairing == null) { "Finish or cancel pairing confirmation first" }
            if (current.pendingCommands.any { it.commandId == command.commandId }) current else current.copy(pendingCommands = current.pendingCommands + command)
        }) { PRIVATE_CACHE_ERROR }
        val id = UUID.randomUUID().toString(); val deferred = CompletableDeferred<WireResponse>(); pendingResponses[id] = deferred
        if (socket?.send(WireCodec.encode(WireRequest(id = id, method = command.method, params = command.params, commandId = command.commandId, proof = proof))) != true) { pendingResponses.remove(id); throw CommandPendingException(command.commandId) }
        val response = try { withTimeoutOrNull(REQUEST_TIMEOUT_MS) { deferred.await() } } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Throwable) {
            return resolveAfterTransportFailure(command)
        } finally { pendingResponses.remove(id) } ?: return resolveAfterTransportFailure(command)
        response.error?.let {
            if (it.code == "OUTCOME_UNKNOWN") { markUnknown(command); throw CommandPendingException(command.commandId) }
            if (it.code == "REVISION_CONFLICT") snapshotRequests.trySend(Unit)
            if (it.code == "ATTACHMENT_INVALID" && command.method == "sessions.send") expireSessionAttachments(command.sessionId)
            settleCommand(command, retireApproval = it.code == "APPROVAL_GONE")
            throw RemoteRequestException(it.code, it.message)
        }; val result = response.result ?: JsonNull
        // A duplicate mutation returns the command ledger envelope.  It cannot settle
        // a command or retire an approval until commands.status confirms completion.
        when (commandLedgerStatus(result)) {
            "accepted", "running" -> { markPending(command.commandId, "accepted"); throw CommandPendingException(command.commandId) }
            "unknown", "failed" -> { markUnknown(command); throw CommandPendingException(command.commandId) }
            "completed" -> return resolveCommand(command)
        }
        if (command.method == "sessions.send") {
            val status = acceptedSendStatus(result)
            if (status == null) { markPending(command.commandId, "unknown"); throw CommandPendingException(command.commandId) }
            // Unify immediate, queued and accepted send outcomes with atomic draft/image cleanup.
            val nextPendingStatus = if (status == "queued" || status == "completed") null else status
            settleAcceptedSend(command, nextPendingStatus)
        } else settleCommand(command, retireApproval = command.method == "approvals.answer")
        return result
    }
    private suspend fun resolveAfterTransportFailure(command: PendingCommand): JsonElement = try { resolveCommand(command) } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (refused: RemoteRequestException) { throw refused } catch (_: Throwable) { throw CommandPendingException(command.commandId) }
    private suspend fun resolveCommand(command: PendingCommand): JsonElement {
        if (!_state.value.supports("commands.status")) throw CommandPendingException(command.commandId)
        val status = try { request("commands.status", buildJsonObject { put("commandId", command.commandId) }).jsonObject } catch (cancelled: CancellationException) { throw cancelled } catch (_: Throwable) { throw CommandPendingException(command.commandId) }
        return when (status["status"]?.jsonPrimitive?.contentOrNull) {
            // Ledger acceptance means the broker is still processing the request;
            // only its completed result confirms provider acceptance to the UI.
            "accepted" -> { markPending(command.commandId, "accepted"); throw CommandPendingException(command.commandId) }
            "completed" -> {
                // Commit send outcome settlement and draft/image cleanup together before deleting blobs.
                if (command.method == "sessions.send") settleAcceptedSend(command, nextPendingStatus = null)
                else settleCommand(command, retireApproval = command.method == "approvals.answer")
                status["result"] ?: JsonNull
            }
            "failed" -> { val failure = status["error"] as? JsonObject
                val code = failure?.get("code")?.jsonPrimitive?.contentOrNull ?: "COMMAND_FAILED"
                if (code == "REVISION_CONFLICT") snapshotRequests.trySend(Unit)
                if (code == "ATTACHMENT_INVALID" && command.method == "sessions.send") expireSessionAttachments(command.sessionId)
                settleCommand(command, retireApproval = code == "APPROVAL_GONE")
                throw RemoteRequestException(code, failure?.get("message")?.jsonPrimitive?.contentOrNull ?: "The desktop could not complete this action.") }
            else -> { markUnknown(command); throw CommandPendingException(command.commandId) }
        }
    }
    private suspend fun settleAcceptedSend(command: PendingCommand, nextPendingStatus: String?) {
        var blobsToDelete = emptySet<String>()
        val saved = updateState(immediate = true, revertOnFailure = true) { current ->
            val settled = CacheReconciler.settleAcceptedSend(current, command, welcome?.scopeVersion, nextPendingStatus)
            blobsToDelete = settled.blobsToDelete
            settled.state.copy(legacySendCleanupReview = current.legacySendCleanupReview || settled.needsLegacyReview)
        }
        check(saved) { PRIVATE_CACHE_ERROR }
        blobsToDelete.forEach { store.deleteBlob(it) }
        snapshotRequests.trySend(Unit)
    }
    private fun rememberCapture(value: JsonObject) {
        val id = value["captureId"]?.jsonPrimitive?.contentOrNull ?: return
        _captures.update { current -> (current + (id to value)).entries.sortedByDescending { it.value["startedAt"]?.jsonPrimitive?.longOrNull ?: 0 }.take(8).associate { it.key to it.value } }
    }
    /** Accepted at once; the capture continues on the desktop (capturing, editing in Satty, ready). */
    fun captureStarted(result: JsonElement) { (result as? JsonObject)?.let(::rememberCapture) }
    suspend fun captureStatus(captureId: String): JsonObject = read("captures.status", buildJsonObject { put("captureId", captureId) }).jsonObject.also(::rememberCapture)
    suspend fun discardCapture(captureId: String) { mutate("captures.discard", buildJsonObject { put("captureId", captureId) }); _captures.update { it - captureId } }
    /** A reduced copy of a ready capture and the digest of the exact original it stands for. */
    suspend fun capturePreview(captureId: String): ApprovalPreview {
        val fence = fence()
        val metadata = request("captures.preview", buildJsonObject { put("captureId", captureId) }).jsonObject
        val preview = readPreview(metadata)
        if (!fenceCurrent(fence)) throw StaleResultException()
        return preview
    }
    /**
     * The desktop attached the reviewed capture to [sessionId] as a ready image; the phone keeps the
     * preview it showed as the private copy, already reviewed, so the next send can include it.
     */
    suspend fun adoptCapture(sessionId: String, result: JsonObject, preview: ApprovalPreview) {
        val remoteId = result["attachmentId"]?.jsonPrimitive?.contentOrNull ?: error("The desktop did not return the attachment")
        val hash = android.util.Base64.encodeToString(MessageDigest.getInstance("SHA-256").digest(preview.bytes), android.util.Base64.URL_SAFE or android.util.Base64.NO_WRAP or android.util.Base64.NO_PADDING)
        val local = LocalAttachment(UUID.randomUUID().toString(), sessionId, "Desktop capture", preview.mime, preview.bytes.size, hash,
            result["width"]?.jsonPrimitive?.intOrNull ?: 0, result["height"]?.jsonPrimitive?.intOrNull ?: 0, transformed = true,
            remoteAttachmentId = remoteId, uploadId = result["uploadId"]?.jsonPrimitive?.contentOrNull, committedOffset = result["offset"]?.jsonPrimitive?.intOrNull ?: 0,
            remoteStatus = "ready", reviewedAt = System.currentTimeMillis(), remoteExpiresAt = result["expiresAt"]?.jsonPrimitive?.longOrNull)
        require(_state.value.attachments.count { it.sessionId == sessionId } < 4) { "A message can contain at most four images" }
        store.writeBlob(local.id, preview.bytes)
        if (!updateState(immediate = true, revertOnFailure = true) { it.copy(attachments = it.attachments + local) }) { runCatching { store.deleteBlob(local.id) }; error(PRIVATE_CACHE_ERROR) }
    }
    /** Keeps the receipt of an accepted forget or clear, so its removal can be checked later. */
    suspend fun recordErasure(result: JsonElement, sessionId: String, label: String) {
        val jobId = (result as? JsonObject)?.let { it["job_id"] ?: it["jobId"] ?: it["id"] }?.jsonPrimitive?.contentOrNull ?: return
        updateState(immediate = true) { current -> current.copy(erasures = (listOf(ErasureReceipt(jobId, sessionId, label.take(100), System.currentTimeMillis())) + current.erasures.filterNot { it.jobId == jobId }).take(MAX_ERASURE_RECEIPTS)) }
    }
    /** Asks the desktop how far an erasure got: suppressed at once, physically removed once purged. */
    suspend fun checkErasure(jobId: String): ErasureReceipt? {
        val receipt = _state.value.erasures.firstOrNull { it.jobId == jobId } ?: return null
        val status = read("memory.erasureStatus", buildJsonObject { put("sessionId", receipt.sessionId); put("jobId", jobId) }).jsonObject
        val checked = receipt.copy(purgeComplete = status["purgeComplete"]?.jsonPrimitive?.booleanOrNull == true, state = status["state"]?.jsonPrimitive?.contentOrNull, checkedAt = System.currentTimeMillis())
        updateState { current -> current.copy(erasures = current.erasures.map { if (it.jobId == jobId) checked else it }) }
        return checked
    }
    suspend fun dismissErasure(jobId: String) { updateState { current -> current.copy(erasures = current.erasures.filterNot { it.jobId == jobId }) } }
    /** Unknown outcomes the next snapshot shows anyway are forgotten; others wait for review. */
    private suspend fun markUnknown(command: PendingCommand) {
        if (CommandOutcomes.dropsWhenUnknown(command.method)) {
            removePending(command.commandId)
            if (command.method.startsWith("attachments.")) expireAttachments(_state.value.attachments.filter { it.remoteAttachmentId != null && it.remoteStatus != "ready" }.mapTo(HashSet(), LocalAttachment::id))
        } else markPending(command.commandId, "unknown")
    }
    private suspend fun expireSessionAttachments(sessionId: String?) {
        expireAttachments(_state.value.attachments.filter { it.sessionId == sessionId }.mapTo(HashSet(), LocalAttachment::id))
    }

    /** Explicit human review releases an uncertain ID; it never replays the operation. */
    suspend fun acknowledgeUnknownCommand(commandId: String) {
        val command = _state.value.pendingCommands.firstOrNull { it.commandId == commandId } ?: return
        require(command.status == "unknown") { "PAL is still checking this action with the desktop." }
        removePending(commandId)
    }
    suspend fun acknowledgeUnknownSend(commandId: String) = acknowledgeUnknownCommand(commandId)
    /**
     * When this pairing can no longer reach the desktop, the person confirms they checked
     * the listed actions on the PC. Their IDs are released and unfinished uploads return to
     * this phone, so the pairing can be replaced without losing drafts. Nothing is replayed.
     */
    suspend fun releaseForRepair() {
        check((_state.value.connection as? ConnectionState.Blocked)?.repair == true) { "Only a pairing that needs repair can release unconfirmed actions." }
        updateState(immediate = true) { current -> current.copy(pendingCommands = emptyList(),
            attachments = current.attachments.map { if (it.remoteStatus !in setOf("local", "ready")) it.withoutRemote() else it }) }
    }

    @Synchronized private fun connect() {
        if (restoreBlocked || !keepConnected()) return
        val desktop = _state.value.desktop ?: return; if (_state.value.stagedPairing != null || socket != null || connecting || terminalBlocked) return
        connecting = true
        scope.launch { updateState { it.copy(connection = ConnectionState.Connecting, lastError = null) } }
        scope.launch {
            // The keystore and the platform trust store are read here, off the main thread.
            val built = runCatching {
                if (Endpoints.all(desktop).isEmpty()) throw PairingRepairException("This pairing has no desktop address. On the desktop, choose Update gateway addresses / certificate, then Replace pairing for this phone.")
                if (!pairing.hasSigningKeys(desktop)) throw PairingRepairException("Phone pairing keys are missing. Remove this phone pairing and pair again.")
                // The socket is not bound to a network (a split-tunnel VPN must keep routing it); the
                // network active now is the one it uses, so only that network's loss ends it.
                val manager = app.getSystemService(android.net.ConnectivityManager::class.java)
                val network = manager?.activeNetwork
                val vpn = network?.let { manager.getNetworkCapabilities(it) }?.hasTransport(android.net.NetworkCapabilities.TRANSPORT_VPN) == true
                Triple(PinnedTls.client(desktop), network, vpn)
            }
            synchronized(this@PALRepository) {
                connecting = false
                val (client, network, vpn) = built.getOrElse { error ->
                    val reason = error.message?.takeIf(String::isNotBlank) ?: "Pinned desktop identity is invalid"
                    // Only a broken pairing stops reconnection; a phone clock that is off can recover.
                    if (error is PairingRepairException) block(reason, repair = true) else scheduleReconnect(reason)
                    return@launch
                }
                if (socket != null || !keepConnected() || terminalBlocked || _state.value.desktop != desktop || _state.value.stagedPairing != null) return@launch
                val endpoint = rotation.next(Endpoints.all(desktop), vpn); currentEndpoint = endpoint
                // An address that cannot be used gives way to the next one, as one that does not answer does.
                val request = runCatching { okhttp3.Request.Builder().url(endpoint).header("Sec-WebSocket-Protocol", "pmc.mobile.v1").build() }
                    .getOrElse { scheduleReconnect("The desktop address $endpoint cannot be used"); return@launch }
                val generation = ++connections
                upserts.begin(generation); socketGeneration = generation; socketNetwork = network
                socket = client.newWebSocket(request, listener)
            }
        }
    }
    @Synchronized private fun block(reason: String, repair: Boolean) {
        terminalBlocked = true; reconnectJob?.cancel(); reconnectJob = null
        scope.launch { updateState { it.copy(connection = ConnectionState.Blocked(reason, repair), lastError = reason) } }
    }
    private val listener = object : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: okhttp3.Response) { synchronized(this@PALRepository) {
            if (socket !== webSocket) { webSocket.cancel(); return }; val desktop = _state.value.desktop ?: return
            scope.launch { updateState { it.copy(connection = ConnectionState.Authenticating) } }
            @Suppress("DEPRECATION")
            val appVersion = app.packageManager.getPackageInfo(app.packageName, 0).versionName ?: "unknown"
            val hello = Hello(desktopId = desktop.desktopId, deviceId = desktop.deviceId, clientNonce = CanonicalJson.base64Url(ByteArray(32).also(java.security.SecureRandom()::nextBytes)), appVersion = appVersion)
            activeHello = hello; webSocket.send(WireCodec.encode(hello))
        } }
        override fun onMessage(webSocket: WebSocket, text: String) {
            val generation = synchronized(this@PALRepository) { if (socket !== webSocket) return; socketGeneration }
            // Checked before anything is decoded or kept: a frame past the protocol limit ends the connection.
            if (!FrameLimits.fits(text)) { fail(webSocket, "The desktop sent more than this phone accepts at once; reconnecting", false); return }
            val frame = try { WireCodec.decodeFrame(text) } catch (error: Throwable) { fail(webSocket, error.message ?: "Protocol error", false); return }
            receive(webSocket, generation, frame)
        }
        override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
            if (socket !== webSocket) return
            val value = bytes.toByteArray()
            if (bytes.size <= 24) return
            if (bytes.size > FrameLimits.MAX_BINARY_BYTES) { fail(webSocket, "The desktop sent a larger image part than requested; reconnecting", false); return }
            val frame = ByteBuffer.wrap(value).order(ByteOrder.BIG_ENDIAN); val id = UUID(frame.long, frame.long).toString(); val offset = frame.long
            binaryReads.remove(id)?.complete(offset to bytes.substring(24).toByteArray())
        }
        // Answer the desktop's close so the socket ends promptly instead of waiting out OkHttp's timer.
        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) { webSocket.close(1000, null) }
        override fun onFailure(webSocket: WebSocket, t: Throwable, response: okhttp3.Response?) {
            val terminal = ConnectionPolicy.isTerminalFailure(t)
            // An address the phone found on its network is only a hint: one that stops presenting the desktop's key is dropped, and the pairing is not touched.
            val found = currentEndpoint?.takeIf { endpoint -> terminal && _state.value.desktop?.let { Endpoints.found(it, endpoint) } == true }
            if (found != null) { if (socket === webSocket) scope.launch { removeFoundEndpoint(found) }; fail(webSocket, "An address found on the network no longer answers as this desktop, so it was removed", false); return }
            fail(webSocket, if (terminal) "The desktop's certificate no longer matches this pairing. Pair this phone again." else t.message?.takeIf(String::isNotBlank) ?: "Connection failed", terminal, repair = terminal)
        }
        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) { if (socket === webSocket) {
            when (ConnectionPolicy.closeAction(reason)) {
                CloseAction.Revoked -> scope.launch { revokeLocal(webSocket, "The desktop revoked this phone's access") }
                CloseAction.Terminal -> fail(webSocket, ConnectionPolicy.incompatibleText(reason), true)
                CloseAction.AuthRejected -> {
                    val gone = authRejections.record(System.currentTimeMillis())
                    fail(webSocket, if (gone) "The desktop no longer accepts this phone. If it was revoked or replaced, pair again." else "The desktop declined this sign-in; retrying", gone, repair = gone)
                }
                CloseAction.Retry -> fail(webSocket, closeReasonText(reason), false)
            }
        } }
    }
    private fun closeReasonText(reason: String) = when {
        reason.isBlank() -> "Disconnected"
        reason.contains("AUTH_EXPIRED") || reason.contains("AUTH_REFRESH") -> "Refreshing the desktop sign-in"
        reason.contains("SCOPE_CHANGED") -> "This phone's access changed; reconnecting"
        reason.contains("PAIRING_REPLACED") -> "This pairing was replaced on the desktop"
        reason.contains("SLOW_CONSUMER") || reason.contains("LIMIT_EXCEEDED") -> "The desktop closed a busy connection; reconnecting"
        reason.contains("ATTACHMENT_INVALID") -> "The desktop rejected an image upload; reconnecting"
        else -> reason
    }

    /**
     * Routes one decoded frame on the socket's reader thread without blocking it: replies and upload
     * acknowledgements complete their waiters, message updates are coalesced, and only ordered control
     * frames are queued. A full control queue means the desktop is misbehaving; the connection restarts.
     */
    private fun receive(webSocket: WebSocket, generation: Long, frame: Frame) {
        when (frame) {
            is Frame.Reply -> { pendingResponses.remove(frame.value.id)?.complete(frame.value); return }
            is Frame.Push -> when (frame.value.name) {
                "message.upsert" -> {
                    val message = runCatching { WireCodec.json.decodeFromJsonElement(Message.serializer(), frame.value.data) }.getOrNull()
                    if (message == null) { snapshotRequests.trySend(Unit); return }
                    if (upserts.offer(generation, message, frame.value.cursor)) upsertSignal.trySend(Unit)
                    return
                }
                "attachment.progress" -> { frame.value.data["uploadId"]?.jsonPrimitive?.contentOrNull?.let { uploadProgress.remove(it)?.complete(frame.value.data) }; return }
                "snapshot.changed" -> { snapshotRequests.trySend(Unit); return }
                "notice" -> { runCatching { WireCodec.json.decodeFromJsonElement(DesktopNotice.serializer(), frame.value.data) }.getOrNull()?.let { _notices.tryEmit(it) }; return }
                "capture.updated" -> { rememberCapture(frame.value.data); return }
                else -> Unit
            }
            else -> Unit
        }
        if (control.trySend(Inbound(generation, webSocket, frame)).isFailure) fail(webSocket, "The desktop sent too many control messages; reconnecting", false)
    }
    /** The current socket is gone: nothing held for it is applied, and its late frames are refused. */
    private fun endConnection() { socketGeneration = HeldUpserts.NONE; upserts.discard() }
    private suspend fun applyUpserts(batch: HeldUpserts.Batch) {
        // Past the held-update budget the backlog was dropped; an authoritative snapshot replaces it.
        if (batch.overflowed) { snapshotRequests.trySend(Unit); return }
        val origin = fence()
        updateState(System.currentTimeMillis(), remoteFence = origin) { current ->
            if (batch.generation != socketGeneration) return@updateState current
            val messages = current.messages.toMutableList(); val index = HashMap<String, Int>(messages.size * 2)
            messages.forEachIndexed { position, message -> index[message.id] = position }
            for (message in batch.messages) {
                val position = index[message.id]
                if (position == null) { index[message.id] = messages.size; messages += message }
                else if (revisionAfter(message.revision, messages[position].revision)) messages[position] = message
            }
            current.copy(messages = messages, cursor = batch.cursor ?: current.cursor)
        }
    }

    private suspend fun handle(webSocket: WebSocket, frame: Frame) { when (frame) {
        is Frame.Challenge -> { val desktop = _state.value.desktop ?: return; val hello = activeHello ?: return
            if (frame.value.audience != desktop.desktopId) throw TerminalProtocolException("This desktop's identity no longer matches the pairing. Pair this phone again.", repair = true)
            // The desktop enforces challenge expiry; the phone only learns the clock offset from it.
            serverOffset = ConnectionPolicy.serverClockOffset(frame.value.expiresAt, System.currentTimeMillis())
            val transcript = SigningTranscripts.authentication(CanonicalJson.sha256(WireCodec.json.encodeToJsonElement(Hello.serializer(), hello)), frame.value, desktop.desktopId, desktop.deviceId, 1)
            webSocket.send(WireCodec.encode(Auth(challengeId = frame.value.challengeId, signature = pairing.signConnection(desktop.connectionAlias, CanonicalJson.encode(transcript).toByteArray())))) }
        is Frame.Accepted -> { val desktop = _state.value.desktop ?: return
            if (frame.value.desktopId != desktop.desktopId) throw TerminalProtocolException("This desktop's identity no longer matches the pairing. Pair this phone again.", repair = true)
            if (frame.value.protocol.major != PROTOCOL_VERSION) throw TerminalProtocolException(ConnectionPolicy.incompatibleText(if (frame.value.protocol.major > PROTOCOL_VERSION) "INCOMPATIBLE_CLIENT_OLDER" else "INCOMPATIBLE_CLIENT_NEWER"))
            if (!ActionAuthenticationPolicy.modesMatch(desktop, frame.value)) throw TerminalProtocolException(
                if (desktop.actionAuthentication == ActionAuthentication.TRUSTED_DEVICE) "Restart the updated PAL broker on your PC to use trusted-phone actions."
                else "Desktop action authentication does not match this phone pairing."
            )
            val scopeChanged = welcome?.scopeVersion?.let { it != frame.value.scopeVersion } == true
            if (scopeChanged) commitGate.invalidate()
            synchronized(this) { welcome = frame.value; backoffAttempt = 0; unreachableSince = null; authRejections.reset(); rotation.connected(currentEndpoint) }
            updateState { current ->
                if (scopeChanged) authorizedSessionIds = emptySet()
                current.copy(
                    connection = ConnectionState.Online(desktop.desktopName, frame.value.operations, frame.value.expiresAt, frame.value.features, frame.value.build, frame.value.brokerBuild, frame.value.protocol, frame.value.scopeVersion),
                    desktopBuild = ConnectionDiagnostics.seen(frame.value, System.currentTimeMillis()),
                    pendingCommands = current.pendingCommands.map { command -> if (command.scopeVersion != null && command.scopeVersion != frame.value.scopeVersion) command.copy(params = JsonObject(emptyMap())) else command },
                )
            }
            refreshJob?.cancel(); refreshJob = scope.launch { delay(ConnectionPolicy.refreshDelay(frame.value.expiresAt, serverOffset, System.currentTimeMillis())); if (socket === webSocket) webSocket.close(4000, "AUTH_REFRESH") }
            // A desktop with device roles learns what this client understands before the first snapshot, so the
            // snapshot already reflects the negotiated role. An older desktop keeps the welcome's view.
            if (OwnerNegotiation.FEATURE in frame.value.features && "client.features" in frame.value.operations) scope.launch { negotiate(webSocket); snapshotRequests.trySend(Unit) }
            else snapshotRequests.trySend(Unit)
            if (_state.value.wake != null) scope.launch { deliverWake() } }
        is Frame.Reply -> pendingResponses.remove(frame.value.id)?.complete(frame.value)
        is Frame.Push -> handleEvent(webSocket, frame.value)
    } }

    private suspend fun negotiate(webSocket: WebSocket) {
        val result = try { request("client.features", buildJsonObject { put("features", JsonArray(OwnerNegotiation.CLIENT_FEATURES.map(::JsonPrimitive))) }).jsonObject }
            catch (cancelled: CancellationException) { throw cancelled } catch (_: Throwable) { return }
        if (socket !== webSocket) return
        val negotiated = OwnerNegotiation.parse(result) ?: return
        updateState { current -> val online = current.connection as? ConnectionState.Online ?: return@updateState current
            current.copy(connection = online.copy(operations = negotiated.operations, role = negotiated.role, access = negotiated.access)) }
    }
    /** One verified chunk of a desktop file (transfers.read); the frame must carry the offset asked for. */
    suspend fun readTransferChunk(transferId: String, offset: Long, length: Int): ByteArray {
        val binary = CompletableDeferred<Pair<Long, ByteArray>>(); binaryReads[transferId] = binary
        try { request("transfers.read", buildJsonObject { put("transferId", transferId); put("offset", offset); put("length", length) }) } catch (error: Throwable) { binaryReads.remove(transferId); throw error }
        val (frameOffset, payload) = try { withTimeoutOrNull(REQUEST_TIMEOUT_MS) { binary.await() } } finally { binaryReads.remove(transferId) } ?: throw RequestTimeoutException()
        require(frameOffset == offset) { "The desktop sent a different part of the file" }
        return payload
    }
    /** Sends one upload chunk at the committed offset; returns the offset the desktop committed. */
    suspend fun sendTransferChunk(transferId: String, offset: Long, bytes: ByteArray, from: Int, count: Int): Long {
        val progress = CompletableDeferred<JsonObject>(); transferProgress[transferId] = progress
        val uuid = UUID.fromString(transferId)
        val frame = ByteBuffer.allocate(24 + count).order(ByteOrder.BIG_ENDIAN).putLong(uuid.mostSignificantBits).putLong(uuid.leastSignificantBits).putLong(offset).put(bytes, from, count).array()
        if (socket?.send(ByteString.of(*frame)) != true) { transferProgress.remove(transferId); error("The desktop is unreachable") }
        val result = try { withTimeoutOrNull(REQUEST_TIMEOUT_MS) { progress.await() } } finally { transferProgress.remove(transferId) } ?: throw RequestTimeoutException()
        return result["offset"]?.jsonPrimitive?.longOrNull ?: error("Upload progress is missing")
    }

    private suspend fun reconcile() = syncMutex.withLock {
        if (!_state.value.supports("sync.open")) return; val selected = _state.value.selectedSessionId?.takeIf { id -> _state.value.sessions.any { it.id == id } }
        val syncParams = buildJsonObject { _state.value.cursor?.let { put("resumeCursor", it) }; selected?.let { put("selectedSessionId", it) } }
        val fence = fence()
        val result = try { request("sync.open", syncParams) } catch (error: RemoteRequestException) {
            if (selected != null && error.code == "SCOPE_DENIED") request("sync.open", buildJsonObject { _state.value.cursor?.let { put("resumeCursor", it) } }) else throw error
        }
        val snapshot = WireCodec.json.decodeFromJsonElement(SyncSnapshot.serializer(), result)
        val authorized = snapshot.sessionIds?.toSet() ?: snapshot.sessions.mapTo(mutableSetOf(), Session::id)
        val authorizedProjects = snapshot.projects.mapTo(mutableSetOf(), Project::id)
        // A snapshot from a connection that has since ended describes a scope that may no longer hold.
        if (!fenceCurrent(fence, epoch = false)) return
        // Invalidate older hydration before this authoritative snapshot waits for stateMutex. CAS
        // prevents a revoke/pairing transition that raced the response from being overwritten.
        val snapshotFence = commitGate.advance(fence) ?: return
        val outOfScope = _state.value.attachments.filter { it.sessionId !in authorized }.mapTo(HashSet(), LocalAttachment::id)
        var visibleApprovals = emptyList<Approval>()
        var hydrationFence: ReadFence? = null
        if (!updateState(System.currentTimeMillis(), remoteFence = snapshotFence, checkEpoch = false) { current ->
            authorizedSessionIds = authorized
            hydrationFence = snapshotFence.copy(cacheEpoch = snapshot.cacheEpoch ?: current.cacheEpoch)
            visibleApprovals = approvalRetirements.visible(snapshot.approvals)
            val visibleSnapshot = snapshot.copy(approvals = visibleApprovals)
            val epochChanged = snapshot.cacheEpoch != null && snapshot.cacheEpoch != current.cacheEpoch
            val base = if (epochChanged) {
                current.copy(messages = emptyList(), messagesBefore = emptyMap(), historyBoundaries = emptyMap())
            } else current
            val merged = CacheReconciler.merge(base, visibleSnapshot, selected)
            current.copy(
                sessions = merged.sessions,
                messages = merged.messages,
                approvals = merged.approvals,
                drafts = merged.drafts,
                projects = snapshot.projects,
                providers = snapshot.providers,
                permissions = snapshot.permissions,
                settings = snapshot.settings,
                cursor = snapshot.cursor,
                selectedSessionId = current.selectedSessionId?.takeIf { id -> merged.sessions.any { it.id == id } },
                attachments = current.attachments.filter { it.sessionId in authorized },
                scrollPositions = current.scrollPositions.filterKeys { it in authorized },
                erasures = current.erasures.filter { it.sessionId in authorized },
                // An authoritative snapshot settles unknown approval answers and self-correcting commands.
                pendingCommands = CommandOutcomes.afterSnapshot(CacheReconciler.retainAuthorizedCommands(current.pendingCommands, authorized, authorizedProjects, welcome?.scopeVersion)),
                cacheEpoch = snapshot.cacheEpoch ?: current.cacheEpoch,
                historyBoundaries = merged.boundaries,
                messagesBefore = merged.messagesBeforeMap(),
                catalogLoadStalled = false,
                lastError = null,
            )
        }) return
        val committedFence = hydrationFence ?: return
        if (!fenceCurrent(committedFence)) return
        commitGate.commit(committedFence, { fenceCurrent(committedFence) }) { retainApprovalInteractionState(visibleApprovals) }
        // Their records left the cache with the snapshot; the files follow once that is saved.
        if (outOfScope.isNotEmpty()) { flushNow(); commitGate.commit(committedFence, { !cacheDirty && fenceCurrent(committedFence) }) { outOfScope.filter { id -> _state.value.attachments.none { it.id == id } }.forEach { store.deleteBlob(it) } } }
        synced.value += 1
        val loadedNow = _state.value.sessions.mapTo(HashSet(), Session::id)
        val tracker = CatalogHydrationTracker(
            deviceId = _state.value.desktop?.deviceId,
            authorityGeneration = committedFence.authorityGeneration,
            snapshotGeneration = committedFence.snapshotGeneration,
            catalogGeneration = ++catalogGeneration,
            initialSessionIds = snapshot.sessionIds.takeIf { _state.value.supports("sessions.batch") },
            alreadyLoaded = loadedNow,
            initialLegacyOffset = snapshot.nextSessionOffset,
        )
        catalogTracker = tracker
        hydrateFromTracker(tracker, committedFence, HYDRATION_BATCHES)
        Unit
    }
    /**
     * Loads the summaries a snapshot named but did not include, advancing an ordered outstanding-ID
     * set (or legacy continuation offset) per catalog generation so missing IDs never waste rounds
     * and Load more continues beyond the initial window (T15 / PAL-014).
     */
    private suspend fun hydrateFromTracker(tracker: CatalogHydrationTracker, origin: ReadFence, batches: Int = HYDRATION_BATCHES) {
        if (tracker.usesBatch && _state.value.supports("sessions.batch")) {
            var rounds = 0
            while (rounds++ < batches) {
                val next = tracker.nextBatch(50)
                if (next.isEmpty()) break
                val nextSet = next.toHashSet()
                val result = request("sessions.batch", buildJsonObject { put("sessionIds", JsonArray(next.map(::JsonPrimitive))) }).jsonObject
                val items = result["items"]?.jsonArray.orEmpty()
                    .map { WireCodec.json.decodeFromJsonElement(Session.serializer(), it) }
                    .filter { it.id in nextSet }
                val gone = result["missing"]?.jsonArray?.mapNotNull { it.jsonPrimitive.contentOrNull }.orEmpty()
                    .filterTo(HashSet()) { it in nextSet }
                var stalled = false
                if (!updateState(remoteFence = origin) { current ->
                    val update = tracker.recordBatch(next, items.mapTo(HashSet(), Session::id), gone)
                    stalled = update.stalled
                    authorizedSessionIds = authorizedSessionIds - update.missingIds
                    val existing = current.sessions.associateBy(Session::id)
                    val incoming = items
                        .filter { it.id in update.acceptedIds && it.id in authorizedSessionIds }
                        .map { CacheReconciler.mergeSession(existing[it.id], it) }
                        .associateBy(Session::id)
                    current.copy(
                        sessions = current.sessions.filterNot { it.id in incoming || it.id in update.missingIds } + incoming.values,
                        sessionsNotLoaded = update.remaining,
                        catalogLoadStalled = update.stalled,
                    )
                }) return
                if (stalled) break
            }
            updateState(remoteFence = origin) { current ->
                current.copy(sessionsNotLoaded = tracker.remainingCount(current.sessions.size), catalogLoadStalled = tracker.stalled)
            }
            return
        }
        if (tracker.legacyNextOffset == null) {
            updateState(remoteFence = origin) { it.copy(sessionsNotLoaded = 0, catalogLoadStalled = false) }
            return
        }
        if (!_state.value.supports("sessions.list")) return
        var pages = 0
        while (tracker.legacyNextOffset != null && pages++ < batches) {
            val requestedOffset = tracker.legacyNextOffset ?: break
            val result = request("sessions.list", buildJsonObject { put("offset", requestedOffset) }).jsonObject
            val items = result["items"]?.jsonArray.orEmpty().map { WireCodec.json.decodeFromJsonElement(Session.serializer(), it) }
            val nextOffset = result["nextOffset"]?.jsonPrimitive?.intOrNull
            var stalled = false
            if (!updateState(remoteFence = origin) { current ->
                val existing = current.sessions.associateBy(Session::id)
                val filtered = items.filter { authorizedSessionIds.isEmpty() || it.id in authorizedSessionIds }
                val addedNew = filtered.count { it.id !in existing }
                val incoming = filtered.map { CacheReconciler.mergeSession(existing[it.id], it) }.associateBy(Session::id)
                val nextSessions = current.sessions.filterNot { it.id in incoming } + incoming.values
                val update = tracker.recordLegacyPage(requestedOffset, nextOffset, nextSessions.size, addedNew)
                stalled = update.stalled
                current.copy(
                    sessions = nextSessions,
                    sessionsNotLoaded = update.remaining,
                    catalogLoadStalled = update.stalled,
                )
            }) return
            if (stalled) break
        }
        updateState(remoteFence = origin) { current ->
            current.copy(sessionsNotLoaded = tracker.remainingCount(current.sessions.size), catalogLoadStalled = tracker.stalled)
        }
    }
    /** Continues loading conversations a snapshot named that are not on this phone yet. */
    suspend fun loadMoreSessions() {
        val tracker = catalogTracker
        val origin = fence()
        if (tracker != null && tracker.matches(_state.value.desktop?.deviceId, origin.authorityGeneration, origin.snapshotGeneration)) {
            syncMutex.withLock {
                if (catalogTracker === tracker && fenceCurrent(origin)) {
                    hydrateFromTracker(tracker, origin, HYDRATION_BATCHES)
                    return
                }
            }
        }
        if (_state.value.supports("sync.open")) snapshotRequests.trySend(Unit)
    }
    private suspend fun handleEvent(webSocket: WebSocket, event: Event) { when (event.name) {
        "snapshot.changed" -> snapshotRequests.trySend(Unit).let { }
        "attachment.progress" -> event.data["uploadId"]?.jsonPrimitive?.contentOrNull?.let { uploadProgress.remove(it)?.complete(event.data) }
        "device.revoked" -> revokeLocal(webSocket, "The desktop revoked this phone's access")
        "remote.disabled" -> fail(webSocket, "Remote access is turned off on the desktop", false)
        // Cursor acknowledgement follows the encrypted write of this message (see flushNow).
        "message.upsert" -> { val origin = fence(); val message = WireCodec.json.decodeFromJsonElement(Message.serializer(), event.data)
            updateState(System.currentTimeMillis(), remoteFence = origin) { current -> val messages = current.messages.toMutableList(); val index = messages.indexOfFirst { it.id == message.id }; if (index < 0) messages += message else if (revisionAfter(message.revision, messages[index].revision)) messages[index] = message; current.copy(messages = messages, cursor = event.cursor) } }
        "notice" -> runCatching { WireCodec.json.decodeFromJsonElement(DesktopNotice.serializer(), event.data) }.getOrNull()?.let { _notices.tryEmit(it) }
        "transfer.progress" -> event.data["transferId"]?.jsonPrimitive?.contentOrNull?.let { transferProgress.remove(it)?.complete(event.data) }
        else -> if (event.name.startsWith("terminal.")) _workEvents.tryEmit(event)
    } }

    private suspend fun reconcilePendingCommands() { _state.value.pendingCommands.toList().forEach { command -> try { resolveCommand(command) } catch (cancelled: CancellationException) { throw cancelled } catch (_: CommandPendingException) { } catch (error: Throwable) { updateState { it.copy(lastError = error.message) } } } }

    @Synchronized private fun fail(webSocket: WebSocket, reason: String, terminal: Boolean, repair: Boolean = false) {
        if (socket !== webSocket) return; socket = null; welcome = null; endConnection(); refreshJob?.cancel(); refreshJob = null; webSocket.cancel()
        failWaiters(reason)
        if (terminal) block(reason, repair) else scheduleReconnect(reason)
    }
    private fun failWaiters(reason: String) {
        val error = IllegalStateException(reason)
        pendingResponses.values.forEach { it.completeExceptionally(error) }; pendingResponses.clear()
        uploadProgress.values.forEach { it.completeExceptionally(error) }; uploadProgress.clear()
        binaryReads.values.forEach { it.completeExceptionally(error) }; binaryReads.clear()
        transferProgress.values.forEach { it.completeExceptionally(error) }; transferProgress.clear()
    }
    private suspend fun revokeLocal(webSocket: WebSocket, reason: String) {
        if (socket !== webSocket) return
        commitGate.invalidate()
        val desktop = _state.value.desktop; val staged = _state.value.stagedPairing?.desktop
        synchronized(this) { socket = null; welcome = null; endConnection(); shouldMonitor = false; terminalBlocked = true; refreshJob?.cancel(); reconnectJob?.cancel(); webSocket.cancel(); failWaiters(reason) }
        synchronized(flushLock) { flushJob?.cancel(); flushJob = null }
        if (desktop != null) runCatching { pairing.delete(desktop) }; if (staged != null) runCatching { pairing.delete(staged) }; stateMutex.withLock { authorizedSessionIds = emptySet(); accounting.reset(); stagedExpiryDeletions.clear(); catalogTracker = null; runCatching { store.clear() }.onFailure { Log.w(TAG, "The private cache could not be removed", it) }; _state.value = MobileState(restoreReady = true, connection = ConnectionState.Unpaired, lastError = reason); cacheDirty = false }
        pairingTransition = false; approvalRetirements.clear(); questionDraftIdentities.clear(); approvalMutationIdentities.clear()
        _questionDrafts.value = emptyMap(); _approvalMutations.value = emptySet()
    }
    @Synchronized private fun scheduleReconnect(reason: String) {
        val now = System.currentTimeMillis(); if (unreachableSince == null) unreachableSince = now
        scope.launch { updateState { current -> current.copy(connection = current.desktop?.let { ConnectionState.Offline(reason, lastVerified, OfflineKind.Unreachable) } ?: ConnectionState.Unpaired) } }
        if (!keepConnected() || terminalBlocked || reconnectJob?.isActive == true) return
        val ceiling = ConnectionPolicy.backoffCeiling(backoffAttempt, unreachableSince, now); backoffAttempt++; val wait = Random.nextLong(ceiling + 1)
        reconnectJob = scope.launch { delay(wait); synchronized(this@PALRepository) { reconnectJob = null }; if (keepConnected() && socket == null && !terminalBlocked) connect() }
    }

    @Volatile private var restoreFailure: PrivateCacheFailure? = null
    private suspend fun restore(): Boolean = restoreMutex.withLock restore@ {
        if (!restoreBlocked) return@restore true
        val cache = try { store.read() } catch (error: PrivateCacheUnavailableException) {
            restoreBlocked = true; restoreFailure = error.failure
            // Locked: retried after unlock. Damaged or keyless: only removing it and pairing again helps.
            stateMutex.withLock { _state.value = _state.value.copy(connection = ConnectionState.Blocked(error.failure.message, repair = error.failure.repair), lastError = error.failure.message) }
            return@restore false
        }
        restoreFailure = null
        // Image files and their records are written separately; after a crash between the two, a file
        // nothing refers to is removed and a record whose file is gone is dropped and reported.
        val listed = runCatching { store.blobIds() }
        val (orphans, dangling) = CacheIntegrity.blobs(cache.attachments.mapTo(HashSet(), LocalAttachment::id), listed.getOrDefault(emptySet()), filesListed = listed.isSuccess)
        orphans.forEach { runCatching { store.deleteBlob(it) } }
        val attachments = cache.attachments.filterNot { it.id in dangling }
        stateMutex.withLock {
            accounting.reset()
            stagedExpiryDeletions.clear()
            catalogTracker = null
            lastVerified = cache.lastVerifiedAt
            _state.value = MobileState(restoreReady = true, desktop = cache.desktop, stagedPairing = cache.stagedPairing,
            connection = cache.desktop?.let { ConnectionState.Offline("Not connected", cache.lastVerifiedAt, OfflineKind.NotConnected) } ?: ConnectionState.Unpaired,
            sessions = cache.sessions, messages = cache.messages, approvals = cache.approvals, projects = cache.projects, providers = cache.providers,
            permissions = cache.permissions, settings = cache.settings, cursor = cache.cursor, drafts = cache.drafts.associateBy(LocalDraft::sessionId), pendingCommands = cache.pendingCommands, selectedSessionId = cache.selectedSessionId, attachments = attachments, cacheEpoch = cache.cacheEpoch, scrollPositions = cache.scrollPositions, monitoring = shouldMonitor, erasures = cache.erasures, desktopBuild = cache.desktopBuild, wake = cache.wake,
                lastError = if (dangling.isNotEmpty()) "${dangling.size} image draft${if (dangling.size == 1) " was" else "s were"} lost when PAL stopped unexpectedly. Add ${if (dangling.size == 1) "it" else "them"} again." else null)
            if (dangling.isNotEmpty()) cacheDirty = true
            pairingTransition = cache.stagedPairing != null
            ackedCursor = null
            restoreBlocked = false
        }
        true
    }
    /**
     * Applies [transform] to the state the app shows. Ordinary updates are written to the
     * encrypted cache at most once per [PERSIST_DEBOUNCE_MS]; [immediate] writes now and
     * returns whether the write succeeded, for changes that must survive a crash (command
     * IDs, attachments, a draft about to be sent). Expired blob deletions are staged and
     * executed ONLY after the replacement metadata commits (T16 / PAL-017).
     */
    private suspend fun updateState(verifiedAt: Long? = lastVerified, immediate: Boolean = false, revertOnFailure: Boolean = false, remoteFence: ReadFence? = null, checkEpoch: Boolean = true, transform: (MobileState) -> MobileState): Boolean {
        val apply: suspend () -> Boolean = apply@{
            if (restoreBlocked) return@apply false
            lastVerified = verifiedAt
            val previous = _state.value
            val transformed = transform(previous)
            val cutoff = System.currentTimeMillis() - CacheRetention.PERSISTED_AGE_MS
            val expired = transformed.attachments.filter { it.createdAt < cutoff }
            val expiredIds = expired.mapTo(HashSet(), LocalAttachment::id)
            val attachments = if (expired.isEmpty()) transformed.attachments else transformed.attachments.filter { it.createdAt >= cutoff }
            // Only the open conversation keeps a hydrated desktop draft; others reload it when opened.
            val sessions = if (transformed.sessions === previous.sessions &&
                transformed.selectedSessionId == previous.selectedSessionId &&
                transformed.drafts === previous.drafts
            ) transformed.sessions else transformed.sessions.map {
                if (it.id != transformed.selectedSessionId && transformed.drafts[it.id]?.dirty != true) it.copy(draft = "", draftIncluded = false) else it
            }
            val baseBoundaries = if (transformed.historyBoundaries.isNotEmpty() || transformed.messagesBefore.isEmpty()) {
                transformed.historyBoundaries
            } else {
                CacheReconciler.boundariesFrom(transformed.messagesBefore)
            }
            val (messages, boundaries) = accounting.liveBound(transformed.messages, baseBoundaries, transformed.selectedSessionId)
            val cursors = if (boundaries === baseBoundaries && transformed.historyBoundaries.isNotEmpty()) {
                transformed.messagesBefore
            } else {
                boundaries.mapNotNull { (k, v) -> (v as? HistoryBoundary.Cursor)?.let { k to it.before } }.toMap()
            }
            val next = transformed.copy(
                sessions = sessions,
                messages = messages,
                historyBoundaries = boundaries,
                messagesBefore = cursors,
                attachments = attachments,
                lastError = if (expired.isNotEmpty()) "Image drafts older than seven days were removed from this phone" else transformed.lastError,
            )
            val ready = if (next.lastError == PRIVATE_CACHE_ERROR) next.copy(lastError = null) else next
            if (expiredIds.isNotEmpty()) stagedExpiryDeletions.addAll(expiredIds)
            _state.value = ready
            if (!immediate) { cacheDirty = true; scheduleFlush(); return@apply true }
            // A step that is only complete once saved (an imported or reviewed image) is undone when saving fails.
            val outcome = writeLocked(ready, verifiedAt)
            lastWriteResult = outcome
            if (outcome != WriteResult.Ok && revertOnFailure) {
                accounting.reset()
                // Keep blobs intact for previous durable state; clear any newly staged expiries from the failed update.
                val restoredIds = previous.attachments.mapTo(HashSet(), LocalAttachment::id)
                stagedExpiryDeletions.removeAll(restoredIds)
                val capacity = outcome == WriteResult.CapacityExceeded
                _state.value = previous.copy(
                    cacheCapacityExceeded = capacity || previous.cacheCapacityExceeded,
                    lastError = if (capacity) CACHE_CAPACITY_ERROR else PRIVATE_CACHE_ERROR,
                )
            }
            outcome == WriteResult.Ok
        }
        return if (remoteFence == null) stateMutex.withLock { apply() }
        else commitGate.commit(remoteFence, { fenceCurrent(remoteFence, checkEpoch) }, apply) ?: false
    }
    /** Writes [ready] while holding the state lock; enforces 20 MiB exact encrypted capacity and deletes staged unreferenced blobs ONLY after commit. */
    private suspend fun writeLocked(ready: MobileState, verifiedAt: Long?): WriteResult {
        val now = System.currentTimeMillis()
        val distinctIds = ready.attachments.mapTo(HashSet(), LocalAttachment::id)
        val blobSizes = try {
            store.blobDiskSizes(distinctIds)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Throwable) {
            emptyMap()
        }
        val fit = CacheRetention.fitToPersistedBudget(ready, now, verifiedAt, blobSizes)
        if (!fit.fits) {
            cacheDirty = true
            _state.value = ready.copy(cacheCapacityExceeded = true, lastError = CACHE_CAPACITY_ERROR)
            return WriteResult.CapacityExceeded
        }
        return try {
            store.writeEncoded(fit.encodedClear)
            cacheDirty = false
            // Delete staged expiry blobs ONLY AFTER metadata commit succeeds AND recheck current references!
            if (stagedExpiryDeletions.isNotEmpty()) {
                val stillReferenced = (_state.value.attachments.map(LocalAttachment::id) + fit.persistedState.attachments.map(LocalAttachment::id)).toHashSet()
                val toDelete = stagedExpiryDeletions.filter { it !in stillReferenced }
                stagedExpiryDeletions.clear()
                toDelete.forEach { id -> runCatching { store.deleteBlob(id) } }
            }
            acknowledge(ready.cursor)
            WriteResult.Ok
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Throwable) {
            cacheDirty = true
            _state.value = ready.copy(lastError = PRIVATE_CACHE_ERROR)
            WriteResult.IoError
        }
    }
    private fun scheduleFlush() {
        synchronized(flushLock) {
            if (flushJob?.isActive == true) return
            flushJob = scope.launch { delay(PERSIST_DEBOUNCE_MS); flushNow() }
        }
    }
    /** Writes any pending state now. The app calls this when it leaves the screen. */
    suspend fun flushNow() {
        stateMutex.withLock {
            if (restoreBlocked || !cacheDirty) return@withLock
            val ready = if (_state.value.lastError == PRIVATE_CACHE_ERROR) _state.value.copy(lastError = null) else _state.value
            if (writeLocked(ready, lastVerified) == WriteResult.Ok) _state.value = ready.copy(cacheCapacityExceeded = false)
        }
    }
    /** The desktop learns a cursor only after the state containing it is sealed on this phone. */
    private fun acknowledge(cursor: String?) {
        if (cursor == null || !_state.value.supports("sync.ack")) return
        val receipt = socketGeneration to cursor
        if (receipt == ackedCursor) return
        scope.launch {
            // Do not consume the local acknowledgement until the desktop received it. A
            // later sealed update (or reconnect snapshot) retries the same cursor safely.
            runCatching { request("sync.ack", buildJsonObject { put("cursor", cursor) }) }
                .onSuccess { if (socketGeneration == receipt.first && _state.value.cursor == cursor) ackedCursor = receipt }
        }
    }
    private fun cached(state: MobileState, verifiedAt: Long?) =
        CacheRetention.toCachedState(CacheRetention.persistable(state, System.currentTimeMillis()), verifiedAt)
    private suspend fun removePending(commandId: String) = updateState(immediate = true) { it.copy(pendingCommands = it.pendingCommands.filterNot { command -> command.commandId == commandId }) }
    private suspend fun markPending(commandId: String, status: String) = updateState(immediate = true) { current -> current.copy(pendingCommands = current.pendingCommands.map { if (it.commandId == commandId) it.copy(status = status) else it }) }
    private suspend fun retireApproval(identity: ApprovalIdentity) {
        approvalRetirements.retire(identity)
        updateState { current -> current.copy(approvals = current.approvals.filterNot { it.identity() == identity }) }
        clearApprovalInteractionState(identity)
    }
    private suspend fun settleCommand(command: PendingCommand, retireApproval: Boolean) {
        val identity = command.takeIf { retireApproval && it.method == "approvals.answer" }?.params?.let(::approvalIdentity)
        identity?.let(approvalRetirements::retire)
        updateState(immediate = true) { current -> current.copy(
            pendingCommands = current.pendingCommands.filterNot { it.commandId == command.commandId },
            approvals = identity?.let { retired -> current.approvals.filterNot { it.identity() == retired } } ?: current.approvals,
        ) }
        identity?.let(::clearApprovalInteractionState)
    }
    private fun approvalIdentity(params: JsonObject): ApprovalIdentity? {
        val id = params["approvalId"]?.jsonPrimitive?.contentOrNull ?: return null
        val revision = params["revision"]?.jsonPrimitive?.contentOrNull ?: return null
        val digest = params["digest"]?.jsonPrimitive?.contentOrNull ?: return null
        return ApprovalIdentity(id, revision, digest)
    }
    private fun pendingCommand(commandId: String, method: String, params: JsonObject, boundProjectId: String? = null, label: String? = null): PendingCommand {
        val directSession = listOf("sessionId", "sourceSessionId").firstNotNullOfOrNull { (params[it] as? JsonPrimitive)?.contentOrNull }
        val approvalId = (params["approvalId"] as? JsonPrimitive)?.contentOrNull
        val approvalSession = approvalId?.let { id -> _state.value.approvals.firstOrNull { it.id == id }?.sessionId }
        val attachmentSession = (params["attachmentId"] as? JsonPrimitive)?.contentOrNull?.let { id -> _state.value.attachments.firstOrNull { it.remoteAttachmentId == id }?.sessionId }
        val sessionId = directSession ?: approvalSession ?: attachmentSession
        val directProject = listOf("projectId", "confirmProjectId").firstNotNullOfOrNull { (params[it] as? JsonPrimitive)?.contentOrNull }
        val projectId = boundProjectId ?: directProject ?: sessionId?.let { id -> _state.value.sessions.firstOrNull { it.id == id }?.projectId }
        val answer = method == "approvals.answer"
        val title = label ?: sessionId?.let { id -> _state.value.sessions.firstOrNull { it.id == id }?.title?.take(60) }
        val isSend = method == "sessions.send"
        val expectedDraftRevision = (params["expectedDraftRevision"] as? JsonPrimitive)?.contentOrNull?.takeIf { isSend }
        val submittedTextHash = (params["text"] as? JsonPrimitive)?.contentOrNull?.takeIf { isSend }?.let(::draftHash)
        val submittedAttachments = if (isSend && sessionId != null) {
            val remoteIds = (params["attachments"] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }.orEmpty()
            remoteIds.mapNotNull { remoteId ->
                _state.value.attachments.firstOrNull { it.sessionId == sessionId && it.remoteAttachmentId == remoteId && it.reviewedAt != null }
                    ?.let { SubmittedAttachmentRef(it.id, remoteId) }
            }
        } else null
        return PendingCommand(
            commandId = commandId,
            method = method,
            params = params,
            createdAt = System.currentTimeMillis(),
            paramsDigest = CanonicalJson.sha256(params),
            scopeVersion = welcome?.scopeVersion,
            sessionId = sessionId,
            projectId = projectId,
            approvalId = approvalId.takeIf { answer },
            approvalDigest = (params["digest"] as? JsonPrimitive)?.contentOrNull?.takeIf { answer },
            label = title,
            deviceId = _state.value.desktop?.deviceId.takeIf { isSend },
            expectedDraftRevision = expectedDraftRevision,
            submittedTextHash = submittedTextHash,
            submittedAttachments = submittedAttachments,
        )
    }
    private fun revisionAfter(incoming: String, existing: String): Boolean = incoming.toBigIntegerOrNull()?.let { next -> existing.toBigIntegerOrNull()?.let { next > it } } ?: incoming != existing
    private companion object {
        const val PRIVATE_CACHE_ERROR = "Private cache is unavailable. Unlock the phone and retry."
        const val CACHE_CAPACITY_ERROR = "PAL offline storage is full (20 MiB limit). Send or remove existing drafts or images before adding more."
        const val CONTROL_CAPACITY = 16
        const val MAX_ERASURE_RECEIPTS = 20
        /** Requests of 50 summaries per snapshot; more load when asked. */
        const val HYDRATION_BATCHES = 40
        const val REQUEST_TIMEOUT_MS = 30_000L
        const val MINECRAFT_TIMEOUT_MS = 180_000L
        const val READ_ATTEMPTS = 3
        /** Reads that open, compute or contact something each time: only the person asks for those again. */
        val ASKED_ONCE = setOf("transfers.download", "workbench.images.ocr", "owner.collections.search", "sessions.history")
        const val PERSIST_DEBOUNCE_MS = 1_000L
        const val BACKGROUND_GRACE_MS = 30_000L
        /** Within the time Android gives a broadcast, with a margin. */
        const val WAKE_MS = 9_000L
        /** A pairing QR is valid for five minutes on the desktop; a minute more allows for clocks that differ. */
        const val PAIRING_RETURN_WINDOW_MS = 6 * 60_000L
        const val PAIRING_CHECK_MS = 10_000L
        const val TAG = "PALRepository"
    }
}

internal object ReplacementPolicy {
    fun blocker(state: MobileState): String? = when {
        state.pendingCommands.isNotEmpty() -> "Resolve pending command outcomes before replacing this phone pairing. Unresolved desktop actions are listed in Settings."
        state.attachments.any { it.remoteStatus !in setOf("local", "ready") } ->
            "Finish or cancel in-progress image uploads before replacing this phone pairing"
        else -> null
    }
}
