package com.valuebrand.app

import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.core.content.pm.ShortcutInfoCompat
import androidx.core.content.pm.ShortcutManagerCompat
import androidx.core.graphics.drawable.IconCompat
import java.net.URI

internal const val APP_DEEP_LINK_SCHEME = "fioly"
internal const val APP_DEEP_LINK_HOST = "app"
private val INSTALLATION_ID_PATTERN = Regex("^[A-Za-z0-9._-]{1,128}$")

internal fun isValidShortcutInstallationId(installationId: String): Boolean =
    INSTALLATION_ID_PATTERN.matches(installationId)

internal fun buildAppDeepLinkUri(installationId: String): String {
    require(isValidShortcutInstallationId(installationId)) { "Invalid installationId for deep link" }
    return "$APP_DEEP_LINK_SCHEME://$APP_DEEP_LINK_HOST/$installationId"
}

internal fun parseAppDeepLink(uriString: String?): String? {
    if (uriString.isNullOrBlank()) return null
    val parsed = try {
        URI(uriString)
    } catch (_: Exception) {
        return null
    }
    if (!APP_DEEP_LINK_SCHEME.equals(parsed.scheme, ignoreCase = true)) return null
    if (!APP_DEEP_LINK_HOST.equals(parsed.host, ignoreCase = true)) return null
    if (parsed.userInfo != null || parsed.port != -1 || parsed.rawQuery != null || parsed.rawFragment != null) {
        return null
    }
    val rawPath = parsed.rawPath ?: return null
    if (!rawPath.startsWith("/")) return null
    val segment = rawPath.removePrefix("/")
    if (segment.contains('/') || !isValidShortcutInstallationId(segment)) return null
    return segment
}

internal class AppShortcutHelper(private val context: Context) {
    fun isPinShortcutSupported(): Boolean = ShortcutManagerCompat.isRequestPinShortcutSupported(context)

    fun requestPinShortcut(installationId: String, title: String): Boolean {
        if (!isValidShortcutInstallationId(installationId)) return false
        val cleanTitle = title.trim().replace(Regex("\\s+"), " ").take(64)
        if (cleanTitle.isEmpty()) return false
        if (!isPinShortcutSupported()) return false

        val launchIntent = Intent(Intent.ACTION_VIEW, Uri.parse(buildAppDeepLinkUri(installationId)))
            .setClass(context, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)

        val shortcut = ShortcutInfoCompat.Builder(context, "fioly-app-$installationId")
            .setShortLabel(cleanTitle.take(24))
            .setLongLabel(cleanTitle)
            .setIcon(IconCompat.createWithResource(context, BuildConfig.NOTIFICATION_ICON))
            .setIntent(launchIntent)
            .build()

        return ShortcutManagerCompat.requestPinShortcut(context, shortcut, null)
    }
}
