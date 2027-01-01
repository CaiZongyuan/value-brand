package com.valuebrand.app

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.view.View
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import com.getcapacitor.BridgeActivity
import com.getcapacitor.CapConfig
import com.getcapacitor.WebViewListener
import org.json.JSONObject

class MainActivity : BridgeActivity() {
    internal val chat = FiolyChatPlugin()
    internal val navigation = FiolyNavigationPlugin()
    internal val appData = FiolyAppDataPlugin()
    private val linux = LinuxPlugin()

    private fun handleAppDeepLinkIntent(intent: Intent?) {
        if (intent?.action != Intent.ACTION_VIEW) return
        val installationId = parseAppDeepLink(intent.dataString) ?: return
        appData.onDeepLink(installationId)
    }

    internal fun invalidatePages() {
        navigation.invalidate()
        chat.invalidate()
        linux.invalidate()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        bridgeBuilder.addPluginInstance(chat)
        bridgeBuilder.addPluginInstance(navigation)
        bridgeBuilder.addPluginInstance(appData)
        bridgeBuilder.addPluginInstance(linux)
        val projectFrame = FiolyProjectFramePlugin()
        bridgeBuilder.addPluginInstance(projectFrame)
        bridgeBuilder.addWebViewListener(object : WebViewListener() {
            override fun onPageStarted(webView: WebView) {
                invalidatePages()
                projectFrame.invalidate()
            }
        })
        registerPlugin(HostPlugin::class.java)
        registerPlugin(FiolySessionPlugin::class.java)
        registerPlugin(FiolyPushPlugin::class.java)
        registerPlugin(CalendarPlugin::class.java)
        registerPlugin(HealthPlugin::class.java)
        registerPlugin(DocumentsPlugin::class.java)
        registerPlugin(UpdatesPlugin::class.java)
        if (BuildConfig.DEVICE_SPEECH) registerPlugin(SpeechPlugin::class.java)
        super.onCreate(savedInstanceState)
        if (bridge == null) return
        handleAppDeepLinkIntent(intent)

        if (BuildConfig.DEBUG && Build.VERSION.SDK_INT >= 37 &&
            checkSelfPermission(Manifest.permission.ACCESS_LOCAL_NETWORK) != PackageManager.PERMISSION_GRANTED) {
            registerForActivityResult(ActivityResultContracts.RequestPermission()) {}
                .launch(Manifest.permission.ACCESS_LOCAL_NETWORK)
        }

        WindowCompat.setDecorFitsSystemWindows(window, false)
        val content = findViewById<View>(android.R.id.content)
        val web = bridge.webView
        ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
            val types = WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or
                WindowInsetsCompat.Type.ime()
            val safe = insets.getInsets(types)
            view.setPadding(safe.left, safe.top, safe.right, safe.bottom)
            val visible = insets.isVisible(WindowInsetsCompat.Type.ime())
            if (visible != chat.keyboardVisible) {
                chat.keyboardVisible = visible
                navigation.refreshVisibility()
                web.evaluateJavascript("document.documentElement?.toggleAttribute('data-keyboard', $visible)", null)
            }
            WindowInsetsCompat.CONSUMED
        }
        ViewCompat.requestApplyInsets(content)
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (chat.interruptVoice()) return
                if (ViewCompat.getRootWindowInsets(content)?.isVisible(WindowInsetsCompat.Type.ime()) == true) {
                    WindowCompat.getInsetsController(window, web).hide(WindowInsetsCompat.Type.ime())
                    return
                }
                if (chat.back()) return
                web.evaluateJavascript("window.dispatchEvent(new Event('value-brand-back', {cancelable:true}))") { proceed ->
                    if (proceed != "true" || isFinishing || isDestroyed || chat.visible) return@evaluateJavascript
                    if (web.canGoBack()) web.goBack() else moveTaskToBack(true)
                }
            }
        })
    }

    override fun load() {
        val plugins = JSONObject()
        for (name in listOf("SystemBars", "CapacitorHttp", "CapacitorCookies")) {
            plugins.put(name, JSONObject().put("disabled", true))
        }
        config = CapConfig.Builder(this)
            .setAndroidScheme(if (BuildConfig.DEBUG) "http" else "https")
            .setPluginsConfiguration(plugins)
            .setBackgroundColor("#faf9f6")
            .setLoggingEnabled(false)
            .setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
            .create()
        super.load()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleAppDeepLinkIntent(intent)
    }
}
