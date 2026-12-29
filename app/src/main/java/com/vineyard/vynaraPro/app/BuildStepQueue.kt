package com.vineyard.vynaraPro.app

import android.content.Context
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.io.File
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong

/**
 * Shared persistent procedural step queue and CompletableDeferred WebView bridge.
 * Used identically by Mode 2 (Ktor MCP Server) and Mode 3 (Jetpack AppFunctions 1.0.0).
 */
class BuildStepQueue private constructor(context: Context) {

    @Serializable
    data class QueuedStep(
        val id: String,
        val title: String,
        val code: String,
        val createdAtMs: Long,
        val executed: Boolean = false
    )

    @Serializable
    data class PersistedQueueState(
        val steps: List<QueuedStep> = emptyList(),
        val buildFinished: Boolean = false
    )

    data class BridgeRuntimeState(
        val running: Boolean = false,
        val phase: String = "Stopped",
        val lastLog: String = "Idle",
        val webviewReady: Boolean = false,
        val pendingCount: Int = 0
    )

    data class StepOutcome(
        val ok: Boolean,
        val queued: Boolean,
        val executedLive: Boolean,
        val meshesAdded: Int,
        val bounds: String,
        val stateSummary: String,
        val error: String,
        val message: String
    )

    data class ContractOutcome(
        val systemInstruction: String,
        val stateSummary: String,
        val bounds: String,
        val stepCount: Int,
        val webviewReady: Boolean
    )

    data class StatusOutcome(
        val ok: Boolean,
        val message: String,
        val stepCount: Int,
        val meshesTotal: Int,
        val executedLive: Boolean
    )

    private sealed class BridgeCallResult {
        data object Detached : BridgeCallResult()
        data object TimedOut : BridgeCallResult()
        data class Responded(val payload: JsonObject) : BridgeCallResult()
    }

    private val queueFile = File(context.applicationContext.filesDir, QUEUE_FILE_NAME)
    private val json = Json { ignoreUnknownKeys = true; prettyPrint = false }
    private val fileMutex = Mutex()
    private val reqSeq = AtomicLong(1L)
    private val sceneGeneration = AtomicLong(0L)
    private val pendingResponses = ConcurrentHashMap<String, CompletableDeferred<JsonObject>>()

    @Volatile
    private var webViewDispatch: ((requestId: String, action: String, payloadJson: String) -> Unit)? = null

    private val _runtimeState = MutableStateFlow(BridgeRuntimeState())
    val runtimeState: StateFlow<BridgeRuntimeState> = _runtimeState.asStateFlow()

    @Volatile
    private var stateCache: PersistedQueueState = loadFromDiskSync()

    init {
        refreshPendingCount()
    }

    fun attachWebView(dispatcher: (requestId: String, action: String, payloadJson: String) -> Unit) {
        webViewDispatch = dispatcher
        _runtimeState.value = _runtimeState.value.copy(webviewReady = true)
    }

    fun detachWebView() {
        webViewDispatch = null
        _runtimeState.value = _runtimeState.value.copy(webviewReady = false)
        // Complete any waiting live calls gracefully so callers never stall indefinitely.
        val offlinePayload = buildJsonObject {
            put("ok", false)
            put("error", "WebView detached")
        }
        pendingResponses.values.forEach { it.complete(offlinePayload) }
        pendingResponses.clear()
    }

    fun onWebViewResult(requestId: String, resultJson: String) {
        val deferred = pendingResponses.remove(requestId) ?: return
        val parsed = try {
            json.decodeFromString<JsonObject>(resultJson)
        } catch (e: Exception) {
            buildJsonObject {
                put("ok", false)
                put("error", "Invalid bridge response JSON: ${e.message}")
            }
        }
        deferred.complete(parsed)
    }

    fun updateServiceState(running: Boolean, phase: String, lastLog: String) {
        _runtimeState.value = _runtimeState.value.copy(
            running = running,
            phase = phase,
            lastLog = lastLog.take(240)
        )
    }

    fun isWebViewReady(): Boolean = webViewDispatch != null

    fun getStepCount(): Int = stateCache.steps.size

    fun getPendingCount(): Int = stateCache.steps.count { !it.executed }

    suspend fun getContract(): ContractOutcome = withContext(Dispatchers.IO) {
        when (val res = invokeWebViewIfReady("getContract", buildJsonObject {}, timeoutMs = 8_000L)) {
            is BridgeCallResult.Responded -> {
                val live = res.payload
                val contract = live["contract"]?.jsonPrimitive?.content ?: VYNARA_CONTRACT_PROMPT
                val stateSummary = live["stateSummary"]?.jsonPrimitive?.content ?: "(empty)"
                val bounds = live["bounds"]?.jsonPrimitive?.content ?: "empty"
                val stepCount = live["stepCount"]?.jsonPrimitive?.intOrNull ?: stateCache.steps.size
                ContractOutcome(
                    systemInstruction = contract,
                    stateSummary = stateSummary,
                    bounds = bounds,
                    stepCount = stepCount,
                    webviewReady = true
                )
            }
            BridgeCallResult.Detached, BridgeCallResult.TimedOut -> {
                val savedTitles = stateCache.steps.mapIndexed { idx, s ->
                    "${idx + 1}. ${s.title}${if (s.executed) " (rendered)" else " (queued)"}"
                }.joinToString("\n").ifEmpty { "(no queued steps yet)" }
                val reason = if (res is BridgeCallResult.TimedOut) "WebView timed out" else "WebView closed"
                ContractOutcome(
                    systemInstruction = VYNARA_CONTRACT_PROMPT,
                    stateSummary = "$reason; saved steps:\n$savedTitles",
                    bounds = "unavailable ($reason)",
                    stepCount = stateCache.steps.size,
                    webviewReady = res !is BridgeCallResult.Detached
                )
            }
        }
    }

    suspend fun clearScene(): StatusOutcome = withContext(Dispatchers.IO) {
        fileMutex.withLock {
            sceneGeneration.incrementAndGet()
            stateCache = PersistedQueueState(steps = emptyList(), buildFinished = false)
            persistLocked()
        }
        refreshPendingCount()

        val liveRes = invokeWebViewIfReady("clearScene", buildJsonObject {}, timeoutMs = 10_000L)
        val executedLive = liveRes is BridgeCallResult.Responded
        updateServiceState(
            running = _runtimeState.value.running,
            phase = _runtimeState.value.phase,
            lastLog = "Scene cleared (${if (executedLive) "live" else "queued"})"
        )
        StatusOutcome(
            ok = true,
            message = if (executedLive) {
                "Scene and step queue cleared."
            } else {
                "Step queue cleared. Scene resets next time Vynara Pro opens."
            },
            stepCount = 0,
            meshesTotal = 0,
            executedLive = executedLive
        )
    }

    suspend fun runBuildStep(title: String, code: String): StepOutcome = withContext(Dispatchers.IO) {
        val cleanTitle = title.trim()
        val cleanCode = code.trim()
        if (cleanTitle.isBlank()) {
            return@withContext StepOutcome(
                ok = false, queued = false, executedLive = false,
                meshesAdded = 0, bounds = "", stateSummary = "",
                error = "Step title must not be blank.",
                message = "Rejected blank title."
            )
        }
        if (cleanCode.isBlank()) {
            return@withContext StepOutcome(
                ok = false, queued = false, executedLive = false,
                meshesAdded = 0, bounds = "", stateSummary = "",
                error = "Step code must not be blank.",
                message = "Rejected blank code."
            )
        }

        val stepId = "q_${System.currentTimeMillis()}_${reqSeq.getAndIncrement()}"
        when (val bridgeResult = invokeWebViewIfReady(
            action = "runStep",
            payload = buildJsonObject {
                put("title", cleanTitle)
                put("code", cleanCode)
            },
            timeoutMs = 20_000L
        )) {
            is BridgeCallResult.Responded -> {
                val live = bridgeResult.payload
                val ok = live["ok"]?.jsonPrimitive?.booleanOrNull == true
                val meshesAdded = live["meshesAdded"]?.jsonPrimitive?.intOrNull ?: 0
                val bounds = live["bounds"]?.jsonPrimitive?.content ?: ""
                val stateSummary = live["stateSummary"]?.jsonPrimitive?.content ?: ""
                val error = live["error"]?.jsonPrimitive?.content ?: ""

                // Persist successfully executed step as well so history stays consistent.
                if (ok) {
                    fileMutex.withLock {
                        stateCache = stateCache.copy(
                            steps = stateCache.steps + QueuedStep(
                                id = stepId,
                                title = cleanTitle,
                                code = cleanCode,
                                createdAtMs = System.currentTimeMillis(),
                                executed = true
                            )
                        )
                        persistLocked()
                    }
                    refreshPendingCount()
                }

                updateServiceState(
                    running = _runtimeState.value.running,
                    phase = _runtimeState.value.phase,
                    lastLog = if (ok) "Step OK: $cleanTitle (+$meshesAdded meshes)" else "Step Error: $cleanTitle — $error"
                )

                return@withContext StepOutcome(
                    ok = ok,
                    queued = false,
                    executedLive = true,
                    meshesAdded = meshesAdded,
                    bounds = bounds,
                    stateSummary = stateSummary,
                    error = error,
                    message = if (ok) "Executed live (+$meshesAdded meshes)." else "Step failed: $error"
                )
            }
            BridgeCallResult.TimedOut -> {
                val msg = "Step timed out after 20s — simplify this step and retry."
                updateServiceState(
                    running = _runtimeState.value.running,
                    phase = _runtimeState.value.phase,
                    lastLog = "Step Timeout: $cleanTitle"
                )
                return@withContext StepOutcome(
                    ok = false,
                    queued = false,
                    executedLive = false,
                    meshesAdded = 0,
                    bounds = "",
                    stateSummary = "",
                    error = msg,
                    message = msg
                )
            }
            BridgeCallResult.Detached -> {
                // WebView is genuinely closed/backgrounded: save persistently for automatic replay on app open.
                fileMutex.withLock {
                    stateCache = stateCache.copy(
                        steps = stateCache.steps + QueuedStep(
                            id = stepId,
                            title = cleanTitle,
                            code = cleanCode,
                            createdAtMs = System.currentTimeMillis(),
                            executed = false
                        )
                    )
                    persistLocked()
                }
                refreshPendingCount()
                updateServiceState(
                    running = _runtimeState.value.running,
                    phase = _runtimeState.value.phase,
                    lastLog = "Queued step (UI closed): $cleanTitle"
                )

                return@withContext StepOutcome(
                    ok = true,
                    queued = true,
                    executedLive = false,
                    meshesAdded = 0,
                    bounds = "",
                    stateSummary = "Step saved locally (${stateCache.steps.size} total).",
                    error = "",
                    message = "Saved locally; open Vynara Pro to render & export .GLB"
                )
            }
        }
    }

    suspend fun finishBuild(): StatusOutcome = withContext(Dispatchers.IO) {
        fileMutex.withLock {
            stateCache = stateCache.copy(buildFinished = true)
            persistLocked()
        }
        when (val liveRes = invokeWebViewIfReady("finishBuild", buildJsonObject {}, timeoutMs = 10_000L)) {
            is BridgeCallResult.Responded -> {
                val live = liveRes.payload
                val meshes = live["meshes"]?.jsonPrimitive?.intOrNull ?: 0
                val steps = live["steps"]?.jsonPrimitive?.intOrNull ?: stateCache.steps.size
                updateServiceState(
                    running = _runtimeState.value.running,
                    phase = _runtimeState.value.phase,
                    lastLog = "Build finished ($steps steps, $meshes meshes)"
                )
                StatusOutcome(
                    ok = true,
                    message = "Build complete ($steps steps, $meshes meshes). Open Vynara Pro to inspect and export .GLB.",
                    stepCount = steps,
                    meshesTotal = meshes,
                    executedLive = true
                )
            }
            BridgeCallResult.Detached, BridgeCallResult.TimedOut -> {
                val pending = getPendingCount()
                StatusOutcome(
                    ok = true,
                    message = "Build saved ($pending pending steps). Open Vynara Pro to render & export .GLB.",
                    stepCount = stateCache.steps.size,
                    meshesTotal = 0,
                    executedLive = false
                )
            }
        }
    }

    /**
     * Replays any steps queued while Vynara Pro's UI was closed as soon as the WebView is ready.
     */
    suspend fun replayPendingStepsToWebView(): Int = withContext(Dispatchers.IO) {
        val startGen = sceneGeneration.get()
        val pending = fileMutex.withLock {
            stateCache.steps.filter { !it.executed }
        }
        if (pending.isEmpty() || webViewDispatch == null) return@withContext 0

        var replayed = 0
        for (step in pending) {
            if (sceneGeneration.get() != startGen) return@withContext replayed
            val callResult = invokeWebViewIfReady(
                action = "runStep",
                payload = buildJsonObject {
                    put("title", step.title)
                    put("code", step.code)
                },
                timeoutMs = 20_000L
            )
            if (callResult !is BridgeCallResult.Responded) break
            if (sceneGeneration.get() != startGen) return@withContext replayed
            val ok = callResult.payload["ok"]?.jsonPrimitive?.booleanOrNull == true
            if (ok) replayed++
            fileMutex.withLock {
                if (sceneGeneration.get() != startGen) return@withContext replayed
                stateCache = stateCache.copy(
                    steps = stateCache.steps.map {
                        if (it.id == step.id) it.copy(executed = true) else it
                    }
                )
                persistLocked()
            }
        }
        if (sceneGeneration.get() == startGen && stateCache.buildFinished && webViewDispatch != null) {
            invokeWebViewIfReady("finishBuild", buildJsonObject {}, timeoutMs = 8_000L)
        }
        refreshPendingCount()
        if (replayed > 0) {
            updateServiceState(
                running = _runtimeState.value.running,
                phase = _runtimeState.value.phase,
                lastLog = "Replayed $replayed queued step(s) live."
            )
        }
        replayed
    }

    private suspend fun invokeWebViewIfReady(
        action: String,
        payload: JsonObject,
        timeoutMs: Long
    ): BridgeCallResult {
        val dispatch = webViewDispatch ?: return BridgeCallResult.Detached
        val requestId = "req_${reqSeq.getAndIncrement()}"
        val deferred = CompletableDeferred<JsonObject>()
        pendingResponses[requestId] = deferred
        return try {
            dispatch(requestId, action, payload.toString())
            val res = withTimeoutOrNull(timeoutMs) { deferred.await() }
            if (res != null) BridgeCallResult.Responded(res) else BridgeCallResult.TimedOut
        } finally {
            pendingResponses.remove(requestId)
        }
    }

    private fun refreshPendingCount() {
        _runtimeState.value = _runtimeState.value.copy(
            pendingCount = stateCache.steps.count { !it.executed }
        )
    }

    private fun loadFromDiskSync(): PersistedQueueState {
        return try {
            if (!queueFile.exists()) return PersistedQueueState()
            json.decodeFromString(queueFile.readText(Charsets.UTF_8))
        } catch (_: Exception) {
            PersistedQueueState()
        }
    }

    private fun persistLocked() {
        try {
            val tmp = File(queueFile.parentFile, "$QUEUE_FILE_NAME.tmp")
            tmp.writeText(json.encodeToString(stateCache), Charsets.UTF_8)
            tmp.renameTo(queueFile)
        } catch (_: Exception) {
            // Best effort persistence
        }
    }

    companion object {
        private const val QUEUE_FILE_NAME = "vynara_step_queue.json"

        const val VYNARA_CONTRACT_PROMPT = """You are Vynara Pro, a procedural 3D engineer writing concise, high-craft Three.js (r170) code.

STRICT STEP PROTOCOL:
1. First call get_vynara_contract / getVynaraContract to confirm rules and existing scene state.
2. Call clear_scene / clearScene when starting a brand new model.
3. Call run_build_step / addBuildStep sequentially with a short title and valid async JS code (no prose outside code).
4. Call finish_build / finishBuild when all parts are placed.

CRITICAL SCOPE RULE:
Every step runs in its OWN isolated AsyncFunction scope!
- Globals provided: THREE, root (THREE.Group), state (shared persistent object), helpers.
- ALWAYS store EVERY shared variable, curve, helper function, dimension, and material on state.
- NEVER reference bare const/let variables declared in an earlier step!
- Ground model cleanly at y = 0, front facing +Z, hero size ~2 to 7 units.
- helpers.add(obj, parent = root), helpers.RoundedBoxGeometry, helpers.makeTexture(w, h, drawFn, { repeat:[1,1], isColor:true }).
- FORBIDDEN: import/export, ShaderMaterial, external URLs/TextureLoader, TextGeometry, camera/lights/scene/renderer/requestAnimationFrame."""

        @Volatile
        private var instance: BuildStepQueue? = null

        fun getInstance(context: Context): BuildStepQueue {
            return instance ?: synchronized(this) {
                instance ?: BuildStepQueue(context.applicationContext).also { instance = it }
            }
        }
    }
}
