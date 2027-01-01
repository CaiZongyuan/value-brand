package com.valuebrand.app

import android.content.Context
import android.content.Intent
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

internal data class BusinessKpiItem(
    val id: String,
    val label: String,
    val value: String,
    val caption: String,
    val attention: Boolean = false,
)

internal data class BusinessCompactMember(
    val memberId: String,
    val name: String,
    val tier: String,
    val status: String,
    val expiresOn: String? = null,
    val ownerName: String? = null,
)

internal data class BusinessCompactAppointment(
    val appointmentId: String,
    val serviceName: String,
    val memberName: String,
    val coachName: String,
    val timeWindow: String,
    val seatsSummary: String,
    val status: String,
)

internal data class AuthorizedAnalyticsReport(
    val artifactId: String,
    val title: String,
    val chartKind: String,
    val summary: String,
    val generatedAtLabel: String,
    val datasetDigest: String,
    val truncated: Boolean,
    val previewRows: List<String>,
    val shareText: String,
)

internal data class OnlineDesktopTarget(
    val deviceId: String,
    val deviceName: String,
    val datasetId: String,
    val online: Boolean,
)

internal data class BusinessMobileState(
    val workspaceName: String = "Vivian Club",
    val kpis: List<BusinessKpiItem> = emptyList(),
    val members: List<BusinessCompactMember> = emptyList(),
    val appointments: List<BusinessCompactAppointment> = emptyList(),
    val reports: List<AuthorizedAnalyticsReport> = emptyList(),
    val desktops: List<OnlineDesktopTarget> = emptyList(),
    val pendingApprovalCount: Int = 0,
    val activeApproval: CscapChallengePayload? = null,
    val signingInProgress: Boolean = false,
    val delegationStatus: String? = null,
)

/**
 * Shares an authorized analytics report using Android's native `ACTION_SEND` chooser intent.
 */
internal fun shareAnalyticsReport(context: Context, report: AuthorizedAnalyticsReport) {
    val payload = buildString {
        appendLine(report.title)
        appendLine("生成时间：${report.generatedAtLabel} · 数据摘要：${report.datasetDigest.take(12)}")
        if (report.truncated) appendLine("注意：受行上限限制，当前为截断视图")
        appendLine()
        appendLine(report.shareText.ifBlank { report.summary })
    }
    val intent = Intent(Intent.ACTION_SEND).apply {
        type = "text/plain"
        putExtra(Intent.EXTRA_SUBJECT, report.title)
        putExtra(Intent.EXTRA_TEXT, payload)
    }
    val chooser = Intent.createChooser(intent, "分享授权分析报告").apply {
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    }
    context.startActivity(chooser)
}

/**
 * Fioly Air native Jetpack Compose compact Business Home:
 * - 2×2 KPI Petal cards
 * - Compact Members & Appointments operational list
 * - Authorized Analytics Report viewer + native Android `ACTION_SEND` share
 * - Bounded Heavy-SQL Desktop Delegation card (`<= 200` rows, `30s` timeout)
 * - Standalone native Compose CSCAP Approval ModalBottomSheet (outside WebView!)
 */
@Composable
internal fun BusinessMobileHome(
    state: BusinessMobileState,
    onOpenApproval: () -> Unit,
    onConfirmApproval: (CscapChallengePayload) -> Unit,
    onDismissApproval: () -> Unit,
    onDelegateHeavySql: (deviceId: String, datasetId: String, sql: String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val ambient = LocalAmbient.current
    val context = LocalContext.current
    var selectedTab by remember { mutableIntStateOf(0) }
    var sqlDraft by remember {
        mutableStateOf("SELECT tier, COUNT(*) AS member_count FROM business_members GROUP BY tier ORDER BY member_count DESC")
    }
    val defaultDesktop = state.desktops.firstOrNull { it.online } ?: state.desktops.firstOrNull()
    var selectedDeviceId by remember(state.desktops) { mutableStateOf(defaultDesktop?.deviceId.orEmpty()) }
    var selectedDatasetId by remember(state.desktops) { mutableStateOf(defaultDesktop?.datasetId.orEmpty()) }

    Box(modifier = modifier.fillMaxSize().background(ambient.paper)) {
        LazyColumn(
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(horizontal = 20.dp, vertical = 18.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            item(key = "header") {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Column(Modifier.weight(1f)) {
                        Text(
                            text = "BUSINESS · FIOLY AIR",
                            color = ambient.ink3,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.Medium,
                            letterSpacing = 1.sp,
                        )
                        Spacer(Modifier.height(2.dp))
                        Text(
                            text = state.workspaceName,
                            color = ambient.ink,
                            fontSize = 26.sp,
                            fontWeight = FontWeight.Medium,
                        )
                    }
                    PetalChip(
                        onClick = onOpenApproval,
                        strong = state.pendingApprovalCount > 0,
                    ) {
                        if (state.pendingApprovalCount > 0) {
                            PollenDot(size = 8.dp)
                        }
                        Text(
                            text = if (state.pendingApprovalCount > 0) {
                                "待审批 ${state.pendingApprovalCount}"
                            } else {
                                "审批已清空"
                            },
                            color = ambient.ink,
                            fontSize = 13.sp,
                            fontWeight = FontWeight.Medium,
                        )
                    }
                }
            }

            if (state.kpis.isNotEmpty()) {
                item(key = "kpi-grid") {
                    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        state.kpis.chunked(2).forEach { pair ->
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                pair.forEach { kpi ->
                                    BusinessKpiPetalCard(kpi = kpi, modifier = Modifier.weight(1f))
                                }
                                if (pair.size == 1) Spacer(Modifier.weight(1f))
                            }
                        }
                    }
                }
            }

            item(key = "segmented-tabs") {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .cloudWell(CircleShape)
                        .padding(4.dp),
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    val tabs = listOf("会员与排课", "授权报告与委派")
                    tabs.forEachIndexed { index, title ->
                        val active = selectedTab == index
                        Box(
                            modifier = Modifier
                                .weight(1f)
                                .heightIn(min = 42.dp)
                                .clip(CircleShape)
                                .then(
                                    if (active) Modifier.petal(CircleShape, strong = true, fill = ambient.wash, level = 0)
                                    else Modifier,
                                )
                                .clickable { selectedTab = index },
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(
                                text = title,
                                color = if (active) ambient.accent else ambient.ink2,
                                fontSize = 14.sp,
                                fontWeight = FontWeight.Medium,
                            )
                        }
                    }
                }
            }

            if (selectedTab == 0) {
                item(key = "appointments-heading") {
                    Text(
                        text = "今日排课与预约 (${state.appointments.size})",
                        color = ambient.ink2,
                        fontSize = 13.sp,
                        fontWeight = FontWeight.Medium,
                    )
                }
                if (state.appointments.isEmpty()) {
                    item(key = "appointments-empty") {
                        CompactEmptyCard("今日暂无已排期预约")
                    }
                } else {
                    items(state.appointments, key = { it.appointmentId }) { appt ->
                        CompactAppointmentCard(appt)
                    }
                }

                item(key = "members-heading") {
                    Text(
                        text = "重点会员档案 (${state.members.size})",
                        color = ambient.ink2,
                        fontSize = 13.sp,
                        fontWeight = FontWeight.Medium,
                    )
                }
                if (state.members.isEmpty()) {
                    item(key = "members-empty") {
                        CompactEmptyCard("暂无重点会员记录")
                    }
                } else {
                    items(state.members, key = { it.memberId }) { member ->
                        CompactMemberCard(member)
                    }
                }
            } else {
                item(key = "reports-heading") {
                    Text(
                        text = "已授权经营分析报告 (${state.reports.size})",
                        color = ambient.ink2,
                        fontSize = 13.sp,
                        fontWeight = FontWeight.Medium,
                    )
                }
                if (state.reports.isEmpty()) {
                    item(key = "reports-empty") {
                        CompactEmptyCard("暂无已保存的授权分析报告")
                    }
                } else {
                    items(state.reports, key = { it.artifactId }) { report ->
                        AuthorizedReportCard(
                            report = report,
                            onShare = { shareAnalyticsReport(context, report) },
                        )
                    }
                }

                item(key = "heavy-sql-delegation") {
                    HeavySqlDelegationCard(
                        desktops = state.desktops,
                        selectedDeviceId = selectedDeviceId,
                        selectedDatasetId = selectedDatasetId,
                        sqlDraft = sqlDraft,
                        statusNote = state.delegationStatus,
                        onSelectTarget = { target ->
                            selectedDeviceId = target.deviceId
                            selectedDatasetId = target.datasetId
                        },
                        onSqlChange = { sqlDraft = it },
                        onSubmit = {
                            if (selectedDeviceId.isNotBlank() && selectedDatasetId.isNotBlank() && sqlDraft.isNotBlank()) {
                                onDelegateHeavySql(selectedDeviceId, selectedDatasetId, sqlDraft)
                            }
                        },
                    )
                }
            }

            item(key = "bottom-spacer") {
                Spacer(Modifier.height(24.dp))
            }
        }

        state.activeApproval?.let { challenge ->
            CscapApprovalBottomSheet(
                challenge = challenge,
                signingInProgress = state.signingInProgress,
                onConfirm = { onConfirmApproval(challenge) },
                onDismiss = onDismissApproval,
            )
        }
    }
}

@Composable
private fun BusinessKpiPetalCard(kpi: BusinessKpiItem, modifier: Modifier = Modifier) {
    val ambient = LocalAmbient.current
    Column(
        modifier = modifier
            .petal(RoundedCornerShape(22.dp), strong = true)
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = kpi.label,
                color = ambient.ink2,
                fontSize = 13.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (kpi.attention) PollenDot(size = 7.dp)
        }
        Text(
            text = kpi.value,
            color = ambient.ink,
            fontSize = 24.sp,
            fontWeight = FontWeight.Medium,
        )
        Text(
            text = kpi.caption,
            color = ambient.ink3,
            fontSize = 12.sp,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
private fun CompactMemberCard(member: BusinessCompactMember) {
    val ambient = LocalAmbient.current
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .petal(RoundedCornerShape(18.dp))
            .padding(horizontal = 14.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(member.name, color = ambient.ink, fontSize = 15.sp, fontWeight = FontWeight.Medium)
                Box(
                    Modifier
                        .clip(RoundedCornerShape(8.dp))
                        .background(ambient.wash)
                        .padding(horizontal = 7.dp, vertical = 2.dp),
                ) {
                    Text(member.tier.uppercase(), color = ambient.accent, fontSize = 11.sp, fontWeight = FontWeight.Medium)
                }
            }
            val meta = buildList {
                member.ownerName?.takeIf { it.isNotBlank() }?.let { add("顾问 $it") }
                member.expiresOn?.takeIf { it.isNotBlank() }?.let { add("到期 $it") }
            }.joinToString(" · ")
            if (meta.isNotEmpty()) {
                Text(meta, color = ambient.ink2, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
        Text(member.status, color = ambient.ink3, fontSize = 12.sp)
    }
}

@Composable
private fun CompactAppointmentCard(appt: BusinessCompactAppointment) {
    val ambient = LocalAmbient.current
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .petal(RoundedCornerShape(18.dp))
            .padding(horizontal = 14.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(appt.serviceName, color = ambient.ink, fontSize = 15.sp, fontWeight = FontWeight.Medium)
            Text(appt.seatsSummary, color = ambient.accent, fontSize = 12.sp, fontWeight = FontWeight.Medium)
        }
        Text(
            text = "${appt.timeWindow} · 会员 ${appt.memberName} · 教练 ${appt.coachName}",
            color = ambient.ink2,
            fontSize = 13.sp,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
private fun AuthorizedReportCard(
    report: AuthorizedAnalyticsReport,
    onShare: () -> Unit,
) {
    val ambient = LocalAmbient.current
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .petal(RoundedCornerShape(22.dp), strong = true)
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Column(Modifier.weight(1f)) {
                Text(report.title, color = ambient.ink, fontSize = 16.sp, fontWeight = FontWeight.Medium)
                Text(
                    text = "${report.chartKind.uppercase()} · ${report.generatedAtLabel} · #${report.datasetDigest.take(8)}",
                    color = ambient.ink3,
                    fontSize = 12.sp,
                )
            }
            PetalChip(onClick = onShare, height = 34.dp) {
                Icon(ChatIcon.Reply, contentDescription = "分享报告", modifier = Modifier.size(16.dp), tint = ambient.accent)
                Text("原生分享", color = ambient.accent, fontSize = 12.sp, fontWeight = FontWeight.Medium)
            }
        }
        Text(report.summary, color = ambient.ink2, fontSize = 14.sp)
        if (report.truncated) {
            Text("提示：该快照已按安全行上限截断展示", color = Air.pollenInk, fontSize = 12.sp)
        }
        if (report.previewRows.isNotEmpty()) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .cloudWell(RoundedCornerShape(12.dp))
                    .padding(10.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                report.previewRows.take(5).forEach { line ->
                    Text(line, color = ambient.ink, fontSize = 12.sp, fontFamily = FontFamily.Monospace)
                }
            }
        }
    }
}

@Composable
private fun HeavySqlDelegationCard(
    desktops: List<OnlineDesktopTarget>,
    selectedDeviceId: String,
    selectedDatasetId: String,
    sqlDraft: String,
    statusNote: String?,
    onSelectTarget: (OnlineDesktopTarget) -> Unit,
    onSqlChange: (String) -> Unit,
    onSubmit: () -> Unit,
) {
    val ambient = LocalAmbient.current
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .petal(RoundedCornerShape(22.dp), strong = true)
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Icon(ChatIcon.Device, contentDescription = null, modifier = Modifier.size(18.dp), tint = ambient.accent)
            Text("重型 SQL 委派到在线桌面端", color = ambient.ink, fontSize = 16.sp, fontWeight = FontWeight.Medium)
        }
        Text(
            text = "通过 analytics.delegate_sql 仅向您授权的在线桌面端发送单条只读 SELECT/WITH 查询（最多回传 200 行 · 30s 超时）。",
            color = ambient.ink2,
            fontSize = 13.sp,
        )
        if (desktops.isEmpty()) {
            Text("当前没有在线桌面设备，请在电脑端登录 Fioly Desktop 后重试。", color = ambient.ink3, fontSize = 13.sp)
        } else {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                desktops.forEach { target ->
                    val selected = target.deviceId == selectedDeviceId
                    PetalChip(
                        onClick = { onSelectTarget(target) },
                        strong = selected,
                        enabled = target.online,
                    ) {
                        Text(
                            text = if (target.online) "${target.deviceName} · 在线" else "${target.deviceName} · 离线",
                            color = if (selected) ambient.accent else ambient.ink2,
                            fontSize = 12.sp,
                        )
                    }
                }
            }
            OutlinedTextField(
                value = sqlDraft,
                onValueChange = onSqlChange,
                label = { Text("只读 SELECT / WITH 查询") },
                modifier = Modifier.fillMaxWidth(),
                minLines = 2,
                maxLines = 4,
            )
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = if (selectedDatasetId.isNotBlank()) "数据集：$selectedDatasetId" else "未选择数据集",
                    color = ambient.ink3,
                    fontSize = 12.sp,
                )
                DewButton(
                    icon = ChatIcon.Up,
                    label = "委派执行 SQL",
                    enabled = selectedDeviceId.isNotBlank() && selectedDatasetId.isNotBlank() && sqlDraft.isNotBlank(),
                    onClick = onSubmit,
                )
            }
        }
        if (!statusNote.isNullOrBlank()) {
            Text(statusNote, color = ambient.accent, fontSize = 12.sp)
        }
    }
}

@Composable
private fun CompactEmptyCard(message: String) {
    val ambient = LocalAmbient.current
    Box(
        modifier = Modifier
            .fillMaxWidth()
            .petal(RoundedCornerShape(18.dp))
            .padding(16.dp),
        contentAlignment = Alignment.CenterStart,
    ) {
        Text(message, color = ambient.ink3, fontSize = 14.sp)
    }
}

/**
 * Standalone native Jetpack Compose CSCAP Approval ModalBottomSheet.
 * Rendered completely outside WebView and `@ui-sdk` so page scripts or AI agents can NEVER
 * inspect or synthesize confirmation clicks.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun CscapApprovalBottomSheet(
    challenge: CscapChallengePayload,
    signingInProgress: Boolean,
    onConfirm: () -> Unit,
    onDismiss: () -> Unit,
) {
    val ambient = LocalAmbient.current
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val isR3 = challenge.riskTier.equals("R3", ignoreCase = true)

    ModalBottomSheet(
        onDismissRequest = { if (!signingInProgress) onDismiss() },
        sheetState = sheetState,
        containerColor = ambient.paper,
        shape = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Box(
                    Modifier
                        .clip(CircleShape)
                        .background(ambient.wash)
                        .padding(horizontal = 10.dp, vertical = 4.dp),
                ) {
                    Text(
                        text = "原生硬件安全审批 · 独立于 WebView",
                        color = ambient.accent,
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Medium,
                    )
                }
                Box(
                    Modifier
                        .clip(CircleShape)
                        .background(if (isR3) Color(0xFFFCE9EC) else Color(0xFFFEF6E4))
                        .padding(horizontal = 10.dp, vertical = 4.dp),
                ) {
                    Text(
                        text = "风险 ${challenge.riskTier}",
                        color = if (isR3) Air.danger else Air.pollenInk,
                        fontSize = 12.sp,
                        fontWeight = FontWeight.SemiBold,
                    )
                }
            }

            Text(
                text = "确认执行：${challenge.commandId}",
                color = ambient.ink,
                fontSize = 20.sp,
                fontWeight = FontWeight.Medium,
            )

            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .cloudWell(RoundedCornerShape(16.dp))
                    .padding(14.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text("服务端固化摘要", color = ambient.ink3, fontSize = 12.sp)
                Text(challenge.spokenSummary, color = ambient.ink, fontSize = 15.sp)
            }

            if (challenge.diffLines.isNotEmpty()) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .petal(RoundedCornerShape(16.dp), level = 0)
                        .padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Text("变更差异预览", color = ambient.ink2, fontSize = 13.sp, fontWeight = FontWeight.Medium)
                    challenge.diffLines.take(12).forEach { line ->
                        Text(line, color = ambient.ink, fontSize = 13.sp)
                    }
                }
            }

            HorizontalDivider(color = ambient.hair)

            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text("审批单：${challenge.approvalId}", color = ambient.ink2, fontSize = 12.sp, fontFamily = FontFamily.Monospace)
                Text("计划摘要：${challenge.planDigest.take(24)}…", color = ambient.ink3, fontSize = 12.sp, fontFamily = FontFamily.Monospace)
                Text("基线哈希：${challenge.baseStateHash.take(24)}…", color = ambient.ink3, fontSize = 12.sp, fontFamily = FontFamily.Monospace)
            }

            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(top = 8.dp, bottom = 20.dp),
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                TextButton(
                    onClick = onDismiss,
                    enabled = !signingInProgress,
                    modifier = Modifier.weight(1f).heightIn(min = 48.dp),
                ) {
                    Text("取消", color = ambient.ink2, fontSize = 15.sp)
                }
                Button(
                    onClick = onConfirm,
                    enabled = !signingInProgress,
                    shape = CircleShape,
                    colors = ButtonDefaults.buttonColors(
                        containerColor = if (isR3) Air.danger else Air.sky600,
                        contentColor = Color.White,
                    ),
                    modifier = Modifier.weight(1.4f).heightIn(min = 48.dp),
                ) {
                    Icon(ChatIcon.Check, contentDescription = null, modifier = Modifier.size(18.dp))
                    Spacer(Modifier.width(6.dp))
                    Text(
                        text = if (signingInProgress) "正在硬件签名…" else "验证并硬件签名",
                        fontSize = 15.sp,
                        fontWeight = FontWeight.Medium,
                    )
                }
            }
        }
    }
}
