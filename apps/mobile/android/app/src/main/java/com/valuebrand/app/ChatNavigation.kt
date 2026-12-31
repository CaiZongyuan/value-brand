package com.valuebrand.app

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.key
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

@Composable
internal fun ChatNavigation(page: ChatPage) {
    val frame = page.frame
    val night = frame.home?.let { it.phase == GardenMode.Night } ?: frame.dark
    ChatTabBar(frame.tabs, frame.locale, night, home = frame.home != null, enabled = !page.closing, navigate = page::navigate)
}

@Composable
internal fun ChatTabBar(
    tabs: List<ChatTab>,
    locale: String,
    night: Boolean,
    modifier: Modifier = Modifier,
    home: Boolean = false,
    enabled: Boolean = true,
    navigate: (MobileTab) -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    Surface(
        modifier = modifier.fillMaxWidth().padding(horizontal = 16.dp).padding(bottom = 12.dp),
        shape = CircleShape,
        color = colors.surface.copy(alpha = if (home) 0.84f else 0.94f),
        border = BorderStroke(1.dp, Color.White.copy(alpha = if (night) 0.12f else 0.72f)),
        shadowElevation = 2.dp,
    ) {
        Row(Modifier.padding(4.dp).selectableGroup(), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            for (tab in tabs) key(tab.destination) {
                val color = if (tab.selected) colors.primary else colors.onSurfaceVariant
                Column(
                    Modifier.weight(1f).clip(CircleShape)
                        .background(if (tab.selected) colors.primaryContainer else Color.Transparent)
                        .selectable(tab.selected, enabled = enabled, role = Role.Tab) { navigate(tab.destination) }
                        .semantics {
                            if (tab.unread > 0) {
                                stateDescription = if (locale == "en") "${tab.unread} unread" else "未读 ${tab.unread} 条"
                            }
                        }
                        .heightIn(min = 48.dp).padding(vertical = 6.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(4.dp, Alignment.CenterVertically),
                ) {
                    BadgedBox(badge = {
                        if (tab.unread > 0) {
                            Badge(Modifier.offset(x = (-6).dp, y = 2.dp).clearAndSetSemantics {}, containerColor = colors.error) {
                                Text(if (tab.unread > 99) "99+" else tab.unread.toString())
                            }
                        }
                    }) { DestinationIcon(tab.destination, color) }
                    Text(tab.label, color = color, fontSize = 12.sp, lineHeight = 16.sp,
                        fontWeight = if (tab.selected) FontWeight.SemiBold else FontWeight.Normal,
                        maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
        }
    }
}

@Composable
private fun DestinationIcon(tab: MobileTab, color: Color) {
    val icon = when (tab) {
        MobileTab.Chat -> return Icon(painterResource(BuildConfig.NOTIFICATION_ICON), null, Modifier.size(24.dp), tint = color)
        MobileTab.Messages -> ChatIcon.Messages
        MobileTab.Apps -> ChatIcon.Apps
        MobileTab.Services -> ChatIcon.Services
        MobileTab.Me -> ChatIcon.Profile
    }
    Icon(icon, null, Modifier.size(24.dp), tint = color)
}
