package com.valuebrand.app

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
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
    ChatTabBar(frame.tabs, frame.locale, enabled = !page.closing, navigate = page::navigate)
}

@Composable
internal fun ChatTabBar(
    tabs: List<ChatTab>,
    locale: String,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    navigate: (MobileTab) -> Unit,
) {
    val ambient = LocalAmbient.current
    val garden = !ambient.serif
    Row(
        modifier = modifier.widthIn(max = 760.dp).fillMaxWidth().padding(horizontal = 14.dp).padding(bottom = 12.dp)
            .heightIn(min = 62.dp).petal(CircleShape, strong = true, level = 1).padding(5.dp).selectableGroup(),
        horizontalArrangement = Arrangement.spacedBy(2.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        for (tab in tabs) key(tab.destination) {
            val tint = if (tab.selected) ambient.accent else ambient.ink3
            val wash = if (tab.selected) ambient.wash.copy(alpha = if (ambient.night) ambient.wash.alpha else 0.85f)
                else Color.Transparent
            Column(
                Modifier.weight(1f).clip(CircleShape).background(wash)
                    .selectable(tab.selected, enabled = enabled, role = Role.Tab) { navigate(tab.destination) }
                    .semantics {
                        if (tab.unread > 0) {
                            stateDescription = if (locale == "en") "${tab.unread} unread" else "未读 ${tab.unread} 条"
                        }
                    }
                    .heightIn(min = 52.dp).padding(vertical = 4.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(3.dp, Alignment.CenterVertically),
            ) {
                Box(contentAlignment = Alignment.Center) {
                    DestinationIcon(tab.destination, tint, garden)
                    if (tab.unread > 0) {
                        Box(
                            Modifier.align(Alignment.TopEnd).offset(x = 14.dp, y = (-5).dp)
                                .border(2.dp, ambient.paper, CircleShape).padding(2.dp)
                                .defaultMinSize(minWidth = 16.dp, minHeight = 16.dp)
                                .background(Air.pollen, CircleShape).padding(horizontal = 4.dp)
                                .clearAndSetSemantics {},
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(
                                if (tab.unread > 99) "99+" else tab.unread.toString(),
                                color = Air.pollenInk, fontSize = 10.sp, lineHeight = 12.sp,
                                fontWeight = FontWeight.SemiBold, maxLines = 1,
                            )
                        }
                    }
                }
                Text(
                    tab.label, color = tint, fontSize = 11.sp, lineHeight = 14.sp,
                    fontWeight = if (tab.selected) FontWeight.Medium else FontWeight.Normal,
                    maxLines = 1, overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

@Composable
private fun DestinationIcon(tab: MobileTab, color: Color, garden: Boolean) {
    val icon = when (tab) {
        MobileTab.Chat -> if (garden) ChatIcon.Petals else {
            return Icon(painterResource(BuildConfig.NOTIFICATION_ICON), null, Modifier.size(20.dp), tint = color)
        }
        MobileTab.Messages -> ChatIcon.Messages
        MobileTab.Apps -> ChatIcon.Apps
        MobileTab.Services -> ChatIcon.Services
        MobileTab.Me -> ChatIcon.Profile
    }
    Icon(icon, null, Modifier.size(20.dp), tint = color)
}
