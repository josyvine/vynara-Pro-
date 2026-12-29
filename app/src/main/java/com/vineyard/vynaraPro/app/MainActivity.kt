package com.vineyard.vynaraPro.app

import android.annotation.SuppressLint
import android.content.ContentValues
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.PowerManager
import android.provider.MediaStore
import android.provider.Settings
import android.util.Base64
import android.view.View
import android.view.ViewGroup
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appfunctions.AppFunctionManager
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.systemBars
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.lifecycle.lifecycleScope
import androidx.webkit.WebViewAssetLoader
import com.vineyard.vynaraPro.app.ui.help.VynaraHelpOverlay
import com.vineyard.vynaraPro.app.ui.theme.VynaraBg
import com.vineyard.vynaraPro.app.ui.theme.VynaraProTheme
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.io.File
import java.io.FileOutputStream

/**
 * Main Activity hosting the hardware-accelerated Three.js WebView via WebViewAssetLoader
 * alongside the native Jetpack Compose Help, A-Z Guide, About, and Contact Us overlay.
 */
class MainActivity : ComponentActivity() {

    private lateinit var stepQueue: BuildStepQueue
    private lateinit var oauthStore: OAuthStore
    private val json = Json { ignoreUnknownKeys = true }

    private var webView: WebView? = null
    private var filePathCallback: ValueCallback<Array<Uri>>? = null
    private val showHelpOverlay = mutableStateOf(false)
    private var appFunctionsToggleEnabled = mutableStateOf(false)

    private val fileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val callback = filePathCallback ?: return@registerForActivityResult
        filePathCallback = null
        val uris = if (result.resultCode == RESULT_OK) {
            val data = result.data
            when {
                data?.clipData != null -> Array(data.clipData!!.itemCount) { i ->
                    data.clipData!!.getItemAt(i).uri
                }
                data?.data != null -> arrayOf(data.data!!)
                else -> null
            }
        } else {
            null
        }
        callback.onReceiveValue(uris)
    }

    private val notificationPermLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { _ ->
        startMode2ForegroundService()
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)

        stepQueue = BuildStepQueue.getInstance(this)
        oauthStore = OAuthStore.getInstance(this)
        appFunctionsToggleEnabled.value = Build.VERSION.SDK_INT >= 36

        val assetLoader = WebViewAssetLoader.Builder()
            .setDomain(APP_ASSETS_DOMAIN)
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        val createdWebView = WebView(this).apply {
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
            // Enforce hardware GPU rendering for Three.js WebGL2 (never force LAYER_TYPE_SOFTWARE).
            setLayerType(View.LAYER_TYPE_HARDWARE, null)
            setBackgroundColor(android.graphics.Color.parseColor("#090C12"))
            isFocusable = true
            isFocusableInTouchMode = true

            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                databaseEnabled = true
                mediaPlaybackRequiresUserGesture = false
                allowFileAccess = false
                allowContentAccess = true
                mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                cacheMode = WebSettings.LOAD_DEFAULT
                useWideViewPort = true
                loadWithOverviewMode = true
            }

            addJavascriptInterface(VynaraNativeBridge(), "VynaraNative")

            webViewClient = object : WebViewClient() {
                override fun shouldInterceptRequest(
                    view: WebView,
                    request: WebResourceRequest
                ): WebResourceResponse? {
                    val response = assetLoader.shouldInterceptRequest(request.url) ?: return null
                    val path = request.url.path.orEmpty().lowercase()
                    if ((path.endsWith(".js") || path.endsWith(".mjs")) &&
                        response.mimeType != "text/javascript"
                    ) {
                        response.mimeType = "text/javascript"
                        response.encoding = "UTF-8"
                    }
                    return response
                }

                override fun onPageFinished(view: WebView, url: String) {
                    super.onPageFinished(view, url)
                    attachQueueBridge()
                    pushBridgeStatusToWebView(stepQueue.runtimeState.value)
                    lifecycleScope.launch {
                        val replayed = stepQueue.replayPendingStepsToWebView()
                        if (replayed > 0) {
                            Toast.makeText(
                                this@MainActivity,
                                "Replayed $replayed queued step(s) from Gemini Tasks.",
                                Toast.LENGTH_SHORT
                            ).show()
                        }
                    }
                }

                override fun onRenderProcessGone(
                    view: WebView,
                    detail: android.webkit.RenderProcessGoneDetail
                ): Boolean {
                    stepQueue.detachWebView()
                    Toast.makeText(
                        this@MainActivity,
                        "Graphics process restarted — reopening Vynara Pro…",
                        Toast.LENGTH_SHORT
                    ).show()
                    recreate()
                    return true
                }
            }

            webChromeClient = object : WebChromeClient() {
                override fun onShowFileChooser(
                    webView: WebView?,
                    filePathCallback: ValueCallback<Array<Uri>>?,
                    fileChooserParams: FileChooserParams?
                ): Boolean {
                    this@MainActivity.filePathCallback?.onReceiveValue(null)
                    this@MainActivity.filePathCallback = filePathCallback
                    return try {
                        val intent = fileChooserParams?.createIntent() ?: Intent(Intent.ACTION_GET_CONTENT).apply {
                            type = "image/*"
                            addCategory(Intent.CATEGORY_OPENABLE)
                        }
                        fileChooserLauncher.launch(intent)
                        true
                    } catch (_: Exception) {
                        this@MainActivity.filePathCallback?.onReceiveValue(null)
                        this@MainActivity.filePathCallback = null
                        false
                    }
                }
            }

            loadUrl("https://$APP_ASSETS_DOMAIN/assets/index.html")
        }
        webView = createdWebView

        // Keep WebView's Gemini Tasks card synchronized with real service status.
        lifecycleScope.launch {
            stepQueue.runtimeState.collectLatest { state ->
                pushBridgeStatusToWebView(state)
            }
        }

        // Back button closes Help overlay first, then WebView #log-overlay, then exits.
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (showHelpOverlay.value) {
                    showHelpOverlay.value = false
                    return
                }
                val wv = webView
                if (wv != null) {
                    wv.evaluateJavascript("window.__vynaraMcpBridge?.closeOverlayIfOpen?.() || false") { result ->
                        if (result != "true") {
                            isEnabled = false
                            onBackPressedDispatcher.onBackPressed()
                            isEnabled = true
                        }
                    }
                } else {
                    finish()
                }
            }
        })

        setContent {
            VynaraProTheme {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .background(VynaraBg)
                ) {
                    AndroidView(
                        factory = { createdWebView },
                        modifier = Modifier
                            .fillMaxSize()
                            .windowInsetsPadding(WindowInsets.systemBars.union(WindowInsets.ime))
                    )

                    if (showHelpOverlay.value) {
                        VynaraHelpOverlay(
                            onSwitchToWebTab = { tab ->
                                showHelpOverlay.value = false
                                createdWebView.evaluateJavascript(
                                    "window.__vynaraMcpBridge?.switchTab?.(${org.json.JSONObject.quote(tab)})",
                                    null
                                )
                            },
                            onClose = {
                                showHelpOverlay.value = false
                            }
                        )
                    }
                }
            }
        }
    }

    override fun onResume() {
        super.onResume()
        webView?.onResume()
        attachQueueBridge()
        pushBridgeStatusToWebView(stepQueue.runtimeState.value)
    }

    override fun onPause() {
        // Keep VynaraServerService running in the background while switching to Gemini!
        // Avoid tearing down the WebGL context unnecessarily on pause.
        super.onPause()
    }

    override fun onDestroy() {
        stepQueue.detachWebView()
        webView?.let { wv ->
            (wv.parent as? ViewGroup)?.removeView(wv)
            wv.destroy()
        }
        webView = null
        super.onDestroy()
    }

    private fun attachQueueBridge() {
        stepQueue.attachWebView { requestId, action, payloadJson ->
            runOnUiThread {
                val wv = webView ?: return@runOnUiThread
                val escapedId = org.json.JSONObject.quote(requestId)
                val escapedAction = org.json.JSONObject.quote(action)
                val escapedPayload = org.json.JSONObject.quote(payloadJson)
                val js = """
                    (async () => {
                      try {
                        if (!window.__vynaraMcpBridge) {
                          throw new Error('Bridge not ready');
                        }
                        const args = JSON.parse($escapedPayload);
                        let res;
                        if ($escapedAction === 'getContract') {
                          res = window.__vynaraMcpBridge.getContract();
                        } else if ($escapedAction === 'clearScene') {
                          res = window.__vynaraMcpBridge.clearScene();
                        } else if ($escapedAction === 'runStep') {
                          res = await window.__vynaraMcpBridge.runStep(args.title, args.code);
                        } else if ($escapedAction === 'finishBuild') {
                          res = window.__vynaraMcpBridge.finishBuild();
                        } else {
                          res = { ok: false, error: 'Unknown bridge action' };
                        }
                        window.VynaraNative.onBridgeResult($escapedId, JSON.stringify(res));
                      } catch (e) {
                        window.VynaraNative.onBridgeResult($escapedId, JSON.stringify({ ok: false, error: String(e && e.message || e) }));
                      }
                    })();
                """.trimIndent()
                wv.evaluateJavascript(js, null)
            }
        }
    }

    private fun pushBridgeStatusToWebView(state: BuildStepQueue.BridgeRuntimeState) {
        val wv = webView ?: return
        val statusObj = buildJsonObject {
            put("running", state.running)
            put("phase", state.phase)
            put("lastLog", state.lastLog)
            put("webviewReady", state.webviewReady)
            put("pendingCount", state.pendingCount)
            put("apiLevel", Build.VERSION.SDK_INT)
            put("appFunctionsSupported", Build.VERSION.SDK_INT >= 36)
            put("appFunctionsEnabled", appFunctionsToggleEnabled.value)
        }.toString()
        runOnUiThread {
            val escaped = org.json.JSONObject.quote(statusObj)
            wv.evaluateJavascript(
                "window.__vynaraOnBridgeStatus?.(JSON.parse($escaped));",
                null
            )
        }
    }

    private fun startMode2ForegroundService() {
        val intent = Intent(this, VynaraServerService::class.java).setAction(VynaraServerService.ACTION_START)
        ContextCompat.startForegroundService(this, intent)
    }

    private fun stopMode2ForegroundService() {
        val intent = Intent(this, VynaraServerService::class.java).setAction(VynaraServerService.ACTION_STOP)
        startService(intent)
    }

    private fun saveExportToDownloads(rawFileName: String, mimeType: String, base64Data: String): Pair<Boolean, String> {
        val safeBaseName = rawFileName
            .substringAfterLast('/')
            .substringAfterLast('\\')
            .replace(Regex("[^a-zA-Z0-9._-]"), "_")
            .take(80)
        val ext = safeBaseName.substringAfterLast('.', "").lowercase()
        if (ext != "glb" && ext != "txt") {
            return false to "Only .glb and .txt exports are permitted."
        }

        val bytes = try {
            Base64.decode(base64Data, Base64.DEFAULT)
        } catch (e: Exception) {
            return false to "Invalid export data: ${e.message}"
        }
        val safeMime = if (ext == "glb") "model/gltf-binary" else "text/plain"

        return try {
            val values = ContentValues().apply {
                put(MediaStore.Downloads.DISPLAY_NAME, safeBaseName)
                put(MediaStore.Downloads.MIME_TYPE, safeMime)
                put(MediaStore.Downloads.RELATIVE_PATH, "${Environment.DIRECTORY_DOWNLOADS}/VynaraPro")
                put(MediaStore.Downloads.IS_PENDING, 1)
            }
            val resolver = contentResolver
            val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                ?: throw IllegalStateException("MediaStore insert returned null")
            resolver.openOutputStream(uri)?.use { it.write(bytes) }
                ?: throw IllegalStateException("Could not open output stream")
            values.clear()
            values.put(MediaStore.Downloads.IS_PENDING, 0)
            resolver.update(uri, values, null, null)
            true to "Saved to Downloads/VynaraPro/$safeBaseName"
        } catch (_: Exception) {
            // App-specific Downloads fallback
            try {
                val outDir = File(getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS), "VynaraPro")
                outDir.mkdirs()
                val outFile = File(outDir, safeBaseName)
                FileOutputStream(outFile).use { it.write(bytes) }
                true to "Saved to ${outFile.absolutePath}"
            } catch (e: Exception) {
                false to "Export failed: ${e.message}"
            }
        }
    }

    /**
     * Scoped @JavascriptInterface bridge.
     * Security boundary: exposes NO getters for ngrok tokens, PINs, or OAuth secrets,
     * and exposes NO arbitrary filesystem read/write/delete APIs.
     */
    inner class VynaraNativeBridge {

        @JavascriptInterface
        fun onBridgeResult(requestId: String, resultJson: String) {
            stepQueue.onWebViewResult(requestId, resultJson)
        }

        @JavascriptInterface
        fun openHelp() {
            runOnUiThread {
                showHelpOverlay.value = true
            }
        }

        @JavascriptInterface
        fun getBridgePublicConfig(): String {
            return oauthStore.getPublicConfigJson()
        }

        @JavascriptInterface
        fun saveBridgeConfig(configJson: String): String {
            return try {
                val obj = json.decodeFromString<JsonObject>(configJson)
                val res = oauthStore.saveConfig(
                    ngrokToken = obj["ngrokToken"]?.jsonPrimitive?.content,
                    domain = obj["domain"]?.jsonPrimitive?.content,
                    pin = obj["pin"]?.jsonPrimitive?.content,
                    preClientId = obj["preClientId"]?.jsonPrimitive?.content,
                    preClientSecret = obj["preClientSecret"]?.jsonPrimitive?.content,
                    preRedirectUri = obj["preRedirectUri"]?.jsonPrimitive?.content
                )
                buildJsonObject {
                    put("ok", res.ok)
                    put("message", res.message)
                }.toString()
            } catch (e: Exception) {
                buildJsonObject {
                    put("ok", false)
                    put("message", "Could not save configuration: ${e.message}")
                }.toString()
            }
        }

        @JavascriptInterface
        fun clearBridgeSecrets(): String {
            oauthStore.clearSecrets()
            return buildJsonObject {
                put("ok", true)
                put("message", "Cleared stored Mode 2 credentials.")
            }.toString()
        }

        @JavascriptInterface
        fun startBridge() {
            runOnUiThread {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    val granted = ContextCompat.checkSelfPermission(
                        this@MainActivity,
                        android.Manifest.permission.POST_NOTIFICATIONS
                    ) == android.content.pm.PackageManager.PERMISSION_GRANTED
                    if (!granted) {
                        notificationPermLauncher.launch(android.Manifest.permission.POST_NOTIFICATIONS)
                        return@runOnUiThread
                    }
                }
                startMode2ForegroundService()
            }
        }

        @JavascriptInterface
        fun stopBridge() {
            runOnUiThread {
                stopMode2ForegroundService()
            }
        }

        @JavascriptInterface
        fun requestIgnoreBatteryOptimizations() {
            runOnUiThread {
                try {
                    val pm = getSystemService(PowerManager::class.java)
                    if (pm != null && !pm.isIgnoringBatteryOptimizations(packageName)) {
                        val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                            data = Uri.parse("package:$packageName")
                        }
                        startActivity(intent)
                    } else {
                        Toast.makeText(
                            this@MainActivity,
                            "Battery optimization already disabled for Vynara Pro.",
                            Toast.LENGTH_SHORT
                        ).show()
                    }
                } catch (_: Exception) {
                    Toast.makeText(
                        this@MainActivity,
                        "Open Android Settings → Apps → Vynara Pro → Battery to disable restrictions.",
                        Toast.LENGTH_LONG
                    ).show()
                }
            }
        }

        @JavascriptInterface
        fun setAppFunctionsEnabled(enabled: Boolean) {
            if (Build.VERSION.SDK_INT < 36) return
            lifecycleScope.launch(Dispatchers.IO) {
                try {
                    val manager = AppFunctionManager.getInstance(this@MainActivity)
                    if (manager == null) {
                        withContext(Dispatchers.Main) {
                            Toast.makeText(
                                this@MainActivity,
                                "AppFunctions is not available on this device.",
                                Toast.LENGTH_SHORT
                            ).show()
                        }
                        return@launch
                    }
                    val state = if (enabled) {
                        AppFunctionManager.APP_FUNCTION_STATE_ENABLED
                    } else {
                        AppFunctionManager.APP_FUNCTION_STATE_DISABLED
                    }
                    val ids = listOf(
                        VynaraAppFunctionService.FUNCTION_ID_GET_VYNARA_CONTRACT,
                        VynaraAppFunctionService.FUNCTION_ID_CLEAR_SCENE,
                        VynaraAppFunctionService.FUNCTION_ID_ADD_BUILD_STEP,
                        VynaraAppFunctionService.FUNCTION_ID_FINISH_BUILD
                    )
                    for (id in ids) {
                        manager.setAppFunctionEnabled(id, state)
                    }
                    appFunctionsToggleEnabled.value = enabled
                    pushBridgeStatusToWebView(stepQueue.runtimeState.value)
                } catch (e: Exception) {
                    withContext(Dispatchers.Main) {
                        Toast.makeText(
                            this@MainActivity,
                            "AppFunctions toggle unavailable: ${e.message}",
                            Toast.LENGTH_SHORT
                        ).show()
                    }
                }
            }
        }

        @JavascriptInterface
        fun getDeviceBridgeStatus(): String {
            val s = stepQueue.runtimeState.value
            return buildJsonObject {
                put("running", s.running)
                put("phase", s.phase)
                put("lastLog", s.lastLog)
                put("webviewReady", s.webviewReady)
                put("pendingCount", s.pendingCount)
                put("apiLevel", Build.VERSION.SDK_INT)
                put("appFunctionsSupported", Build.VERSION.SDK_INT >= 36)
                put("appFunctionsEnabled", appFunctionsToggleEnabled.value)
            }.toString()
        }

        @JavascriptInterface
        fun saveFileBase64(fileName: String, mimeType: String, base64Data: String): String {
            val (ok, msg) = saveExportToDownloads(fileName, mimeType, base64Data)
            runOnUiThread {
                Toast.makeText(this@MainActivity, msg, Toast.LENGTH_LONG).show()
            }
            return buildJsonObject {
                put("ok", ok)
                put("message", msg)
            }.toString()
        }
    }

    companion object {
        private const val APP_ASSETS_DOMAIN = "appassets.androidplatform.net"
    }
}
