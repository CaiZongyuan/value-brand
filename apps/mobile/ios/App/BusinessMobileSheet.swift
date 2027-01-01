import CryptoKit
import LocalAuthentication
import Security
import SwiftUI
import UIKit

// MARK: - CSCAP Models

struct CscapChallengePayload: Identifiable, Equatable {
    let instanceId: String
    let approvalId: String
    let actorId: String
    let commandId: String
    let riskTier: String
    let planDigest: String
    let baseStateHash: String
    let serverNonce: String
    let expiresAtMs: Int64
    let spokenSummary: String
    let canonicalPlanJson: String
    let diffLines: [String]

    var id: String { approvalId }

    /// Exact canonical signing string matching `crates/control-plane/src/business/cscap.rs`:
    /// `"vb-approve-v1|" || instanceId || "|" || approvalId || "|" || actorId || "|" || planDigest || "|" || baseStateHash || "|" || serverNonce`
    func canonicalChallengeMessage() throws -> String {
        let fields = [instanceId, approvalId, actorId, planDigest, baseStateHash, serverNonce]
        for field in fields {
            let trimmed = field.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, !trimmed.contains("|"), !trimmed.contains("\0") else {
                throw CscapSignerError.invalidChallenge
            }
        }
        return "vb-approve-v1|\(instanceId)|\(approvalId)|\(actorId)|\(planDigest)|\(baseStateHash)|\(serverNonce)"
    }
}

struct CscapPublicKeyInfo: Equatable {
    let keyId: String
    let publicKeyPem: String
    let fingerprintSha256: String
    let secureEnclaveBacked: Bool
    let algorithm: String
}

struct CscapSignatureResult: Equatable {
    let keyId: String
    let publicKeyPem: String
    let fingerprintSha256: String
    let signatureBase64: String
    let challengeMessage: String
    let challengeDigest: String
    let secureEnclaveBacked: Bool
    let signedAtMs: Int64
}

enum CscapSignerError: LocalizedError {
    case invalidChallenge
    case expired
    case authenticationFailed(String)
    case keyGenerationFailed(OSStatus)
    case publicKeyExportFailed
    case signingFailed(String)

    var errorDescription: String? {
        switch self {
        case .invalidChallenge: return "审批挑战字段无效"
        case .expired: return "审批单已过期，拒绝硬件签名"
        case .authenticationFailed(let msg): return "面容/触控或锁屏密码验证未通过：\(msg)"
        case .keyGenerationFailed(let status): return "无法创建 P-256 审批私钥 (\(status))"
        case .publicKeyExportFailed: return "无法导出 P-256 公钥"
        case .signingFailed(let msg): return "硬件 ECDSA P-256 签名失败：\(msg)"
        }
    }
}

// MARK: - Secure Enclave ECDSA P-256 CSCAP Signer (with Keychain Fallback)

final class BusinessCscapSigner {
    private let keyTag: Data
    private var secureEnclaveBacked = false

    // ASN.1 DER SubjectPublicKeyInfo prefix for ECDSA prime256v1 (uncompressed 65-byte point).
    private static let spkiPrefixBytes: [UInt8] = [
        0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x02, 0x01,
        0x06, 0x08, 0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00,
    ]

    init(tag: String = "com.valuebrand.fioly.cscap.p256.v1") {
        self.keyTag = Data(tag.utf8)
    }

    private func loadExistingPrivateKey() -> SecKey? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassKey,
            kSecAttrApplicationTag as String: keyTag,
            kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
            kSecReturnRef as String: true,
        ]
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        guard status == errSecSuccess, let keyRef = item else { return nil }
        return (keyRef as! SecKey)
    }

    private func createPrivateKey(useSecureEnclave: Bool) throws -> SecKey {
        let flags: SecAccessControlCreateFlags = useSecureEnclave ? [.privateKeyUsage] : []
        var accessError: Unmanaged<CFError>?
        let access = SecAccessControlCreateWithFlags(
            kCFAllocatorDefault,
            kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
            flags,
            &accessError
        )
        var privateAttrs: [String: Any] = [
            kSecAttrIsPermanent as String: true,
            kSecAttrApplicationTag as String: keyTag,
        ]
        if let access {
            privateAttrs[kSecAttrAccessControl as String] = access
        } else {
            privateAttrs[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        }

        var attributes: [String: Any] = [
            kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
            kSecAttrKeySizeInBits as String: 256,
            kSecPrivateKeyAttrs as String: privateAttrs,
        ]
        if useSecureEnclave {
            attributes[kSecAttrTokenID as String] = kSecAttrTokenIDSecureEnclave
        }

        var cfError: Unmanaged<CFError>?
        guard let key = SecKeyCreateRandomKey(attributes as CFDictionary, &cfError) else {
            let status = (cfError?.takeRetainedValue() as Error?)
                .map { OSStatus(($0 as NSError).code) } ?? errSecInternalError
            throw CscapSignerError.keyGenerationFailed(status)
        }
        return key
    }

    func ensurePrivateKey() throws -> SecKey {
        if let existing = loadExistingPrivateKey() {
            return existing
        }
        do {
            let enclaveKey = try createPrivateKey(useSecureEnclave: true)
            secureEnclaveBacked = true
            return enclaveKey
        } catch {
            // Simulator or devices without Secure Enclave fall back cleanly to Keychain P-256.
            let keychainKey = try createPrivateKey(useSecureEnclave: false)
            secureEnclaveBacked = false
            return keychainKey
        }
    }

    func publicKeyInfo() throws -> CscapPublicKeyInfo {
        let privateKey = try ensurePrivateKey()
        guard let publicKey = SecKeyCopyPublicKey(privateKey),
              let rawPoint = SecKeyCopyExternalRepresentation(publicKey, nil) as Data?,
              rawPoint.count == 65, rawPoint.first == 0x04 else {
            throw CscapSignerError.publicKeyExportFailed
        }
        let fingerprint = SHA256.hash(data: rawPoint).map { String(format: "%02x", $0) }.joined()
        var spkiDer = Data(Self.spkiPrefixBytes)
        spkiDer.append(rawPoint)
        let b64 = spkiDer.base64EncodedString()
        let lines = stride(from: 0, to: b64.count, by: 64).map { offset -> String in
            let start = b64.index(b64.startIndex, offsetBy: offset)
            let end = b64.index(start, offsetBy: min(64, b64.count - offset))
            return String(b64[start..<end])
        }.joined(separator: "\n")
        let pem = "-----BEGIN PUBLIC KEY-----\n\(lines)\n-----END PUBLIC KEY-----\n"
        return CscapPublicKeyInfo(
            keyId: "ios_\(fingerprint.prefix(16))",
            publicKeyPem: pem,
            fingerprintSha256: fingerprint,
            secureEnclaveBacked: secureEnclaveBacked,
            algorithm: "ECDSA-P256-SHA256"
        )
    }

    /// Evaluates biometric / passcode user presence via `LocalAuthentication` (`LAContext`)
    /// before producing the hardware ECDSA P-256 signature over the canonical CSCAP challenge.
    func signChallenge(
        _ payload: CscapChallengePayload,
        requireBiometricOrPasscode: Bool = true
    ) async throws -> CscapSignatureResult {
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        guard payload.expiresAtMs > nowMs else {
            throw CscapSignerError.expired
        }

        let challengeMessage = try payload.canonicalChallengeMessage()
        let challengeData = Data(challengeMessage.utf8)
        let challengeDigest = SHA256.hash(data: challengeData).map { String(format: "%02x", $0) }.joined()

        if requireBiometricOrPasscode {
            let context = LAContext()
            context.localizedFallbackTitle = "使用设备锁屏密码"
            var authError: NSError?
            if context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &authError) {
                let reason = "确认高风险操作（\(payload.riskTier)）：\(payload.commandId)"
                let ok: Bool = try await withCheckedThrowingContinuation { continuation in
                    context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) { success, err in
                        if success {
                            continuation.resume(returning: true)
                        } else {
                            continuation.resume(throwing: CscapSignerError.authenticationFailed(err?.localizedDescription ?? "已取消"))
                        }
                    }
                }
                guard ok else {
                    throw CscapSignerError.authenticationFailed("用户取消验证")
                }
            }
        }

        let privateKey = try ensurePrivateKey()
        let info = try publicKeyInfo()
        var signError: Unmanaged<CFError>?
        guard let derSignature = SecKeyCreateSignature(
            privateKey,
            .ecdsaSignatureMessageX962SHA256,
            challengeData as CFData,
            &signError
        ) as Data? else {
            let detail = signError?.takeRetainedValue().localizedDescription ?? "unknown"
            throw CscapSignerError.signingFailed(detail)
        }

        return CscapSignatureResult(
            keyId: info.keyId,
            publicKeyPem: info.publicKeyPem,
            fingerprintSha256: info.fingerprintSha256,
            signatureBase64: derSignature.base64EncodedString(),
            challengeMessage: challengeMessage,
            challengeDigest: challengeDigest,
            secureEnclaveBacked: info.secureEnclaveBacked,
            signedAtMs: Int64(Date().timeIntervalSince1970 * 1000)
        )
    }
}

// MARK: - Compact Business Home Models

struct BusinessKpiCardModel: Identifiable, Equatable {
    let id: String
    let label: String
    let value: String
    let caption: String
    var attention: Bool = false
}

struct BusinessCompactMemberModel: Identifiable, Equatable {
    let id: String
    let name: String
    let tier: String
    let status: String
    let expiresOn: String?
    let ownerName: String?
}

struct BusinessCompactAppointmentModel: Identifiable, Equatable {
    let id: String
    let serviceName: String
    let memberName: String
    let coachName: String
    let timeWindow: String
    let seatsSummary: String
}

struct AuthorizedAnalyticsReportModel: Identifiable, Equatable {
    let id: String
    let title: String
    let chartKind: String
    let summary: String
    let generatedAtLabel: String
    let datasetDigest: String
    let truncated: Bool
    let previewRows: [String]
    let shareText: String

    var formattedSharePayload: String {
        var lines = [
            title,
            "生成时间：\(generatedAtLabel) · 数据摘要：\(datasetDigest.prefix(12))",
        ]
        if truncated {
            lines.append("提示：当前报表受安全行上限约束为截断视图")
        }
        lines.append("")
        lines.append(shareText.isEmpty ? summary : shareText)
        return lines.joined(separator: "\n")
    }
}

struct OnlineDesktopTargetModel: Identifiable, Equatable {
    let id: String
    let deviceName: String
    let datasetId: String
    let online: Bool
}

// MARK: - Native UIActivityViewController Report Share

struct ActivityShareSheet: UIViewControllerRepresentable {
    let items: [Any]

    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: items, applicationActivities: nil)
    }

    func updateUIViewController(_ uiViewController: UIActivityViewController, context: Context) {}
}

// MARK: - Fioly Air SwiftUI Compact Business Home

struct BusinessMobileHomeView: View {
    let workspaceName: String
    let kpis: [BusinessKpiCardModel]
    let members: [BusinessCompactMemberModel]
    let appointments: [BusinessCompactAppointmentModel]
    let reports: [AuthorizedAnalyticsReportModel]
    let desktops: [OnlineDesktopTargetModel]
    let pendingApprovalCount: Int
    @Binding var activeApproval: CscapChallengePayload?
    var signingInProgress: Bool = false
    var delegationStatus: String? = nil

    let onOpenApproval: () -> Void
    let onConfirmApproval: (CscapChallengePayload) -> Void
    let onDelegateHeavySql: (_ deviceId: String, _ datasetId: String, _ sql: String) -> Void

    @Environment(\.ambient) private var ambient
    @State private var selectedSection = 0
    @State private var sharingReport: AuthorizedAnalyticsReportModel?
    @State private var selectedDesktopId = ""
    @State private var sqlDraft = "SELECT tier, COUNT(*) AS member_count FROM business_members GROUP BY tier ORDER BY member_count DESC"

    private var activeDesktop: OnlineDesktopTargetModel? {
        desktops.first(where: { $0.id == selectedDesktopId })
            ?? desktops.first(where: { $0.online })
            ?? desktops.first
    }

    var body: some View {
        ZStack(alignment: .top) {
            AmbientBand(ambient: ambient, height: 260)
                .ignoresSafeArea()

            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    headerRow
                    kpiGrid
                    sectionSwitcher

                    if selectedSection == 0 {
                        appointmentsSection
                        membersSection
                    } else {
                        reportsSection
                        heavySqlDelegationCard
                    }
                }
                .padding(.horizontal, 20)
                .padding(.vertical, 16)
            }
        }
        .sheet(item: $activeApproval) { challenge in
            CscapApprovalSheet(
                challenge: challenge,
                signingInProgress: signingInProgress,
                onConfirm: { onConfirmApproval(challenge) },
                onCancel: { activeApproval = nil }
            )
            .environment(\.ambient, ambient)
        }
        .sheet(item: $sharingReport) { report in
            ActivityShareSheet(items: [report.formattedSharePayload])
        }
    }

    private var headerRow: some View {
        HStack(alignment: .center) {
            VStack(alignment: .leading, spacing: 2) {
                Text("BUSINESS · FIOLY AIR")
                    .airLabel()
                    .foregroundStyle(ambient.ink3)
                Text(workspaceName)
                    .airTitle()
                    .foregroundStyle(ambient.ink)
            }
            Spacer()
            Button(action: onOpenApproval) {
                HStack(spacing: 6) {
                    if pendingApprovalCount > 0 {
                        PollenDot(size: 8)
                    }
                    Text(pendingApprovalCount > 0 ? "待审批 \(pendingApprovalCount)" : "审批已清空")
                        .airSecondary(.medium)
                        .foregroundStyle(ambient.ink)
                }
                .padding(.horizontal, 14)
                .frame(minHeight: 40)
                .petal(Capsule(), strong: pendingApprovalCount > 0)
            }
            .buttonStyle(AirPress())
        }
    }

    private var kpiGrid: some View {
        LazyVGrid(columns: [GridItem(.flexible(), spacing: 10), GridItem(.flexible(), spacing: 10)], spacing: 10) {
            ForEach(kpis) { kpi in
                VStack(alignment: .leading, spacing: 6) {
                    HStack {
                        Text(kpi.label)
                            .airCaption()
                            .foregroundStyle(ambient.ink2)
                            .lineLimit(1)
                        Spacer()
                        if kpi.attention {
                            PollenDot(size: 7)
                        }
                    }
                    Text(kpi.value)
                        .font(.system(size: 24, weight: .medium))
                        .foregroundStyle(ambient.ink)
                    Text(kpi.caption)
                        .airCaption()
                        .foregroundStyle(ambient.ink3)
                        .lineLimit(1)
                }
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .petal(RoundedRectangle(cornerRadius: 22, style: .continuous), strong: true)
            }
        }
    }

    private var sectionSwitcher: some View {
        HStack(spacing: 4) {
            segmentButton("会员与排课", index: 0)
            segmentButton("授权报告与委派", index: 1)
        }
        .padding(4)
        .background(Capsule().fill(ambient.cloud))
        .overlay(Capsule().stroke(ambient.hair, lineWidth: 0.5))
    }

    private func segmentButton(_ title: String, index: Int) -> some View {
        let active = selectedSection == index
        return Button {
            selectedSection = index
        } label: {
            Text(title)
                .airSecondary(.medium)
                .foregroundStyle(active ? ambient.accent : ambient.ink2)
                .frame(maxWidth: .infinity, minHeight: 40)
                .petal(when: active, Capsule(), strong: true)
        }
        .buttonStyle(AirPress())
    }

    private var appointmentsSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("今日排课与预约 (\(appointments.count))")
                .airLabel()
                .foregroundStyle(ambient.ink2)
            ForEach(appointments) { appt in
                VStack(alignment: .leading, spacing: 4) {
                    HStack {
                        Text(appt.serviceName)
                            .airCallout()
                            .fontWeight(.medium)
                            .foregroundStyle(ambient.ink)
                        Spacer()
                        Text(appt.seatsSummary)
                            .airCaption()
                            .foregroundStyle(ambient.accent)
                    }
                    Text("\(appt.timeWindow) · 会员 \(appt.memberName) · 教练 \(appt.coachName)")
                        .airSecondary()
                        .foregroundStyle(ambient.ink2)
                }
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .petal(RoundedRectangle(cornerRadius: 18, style: .continuous))
            }
        }
    }

    private var membersSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("重点会员档案 (\(members.count))")
                .airLabel()
                .foregroundStyle(ambient.ink2)
            ForEach(members) { member in
                HStack(alignment: .center, spacing: 10) {
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 8) {
                            Text(member.name)
                                .airCallout()
                                .fontWeight(.medium)
                                .foregroundStyle(ambient.ink)
                            Text(member.tier.uppercased())
                                .airCaption()
                                .foregroundStyle(ambient.accent)
                                .padding(.horizontal, 7)
                                .padding(.vertical, 2)
                                .background(RoundedRectangle(cornerRadius: 8).fill(ambient.accentWash))
                        }
                        let details = [
                            member.ownerName.map { "顾问 \($0)" },
                            member.expiresOn.map { "到期 \($0)" },
                        ].compactMap { $0 }.joined(separator: " · ")
                        if !details.isEmpty {
                            Text(details)
                                .airSecondary()
                                .foregroundStyle(ambient.ink2)
                        }
                    }
                    Spacer()
                    Text(member.status)
                        .airCaption()
                        .foregroundStyle(ambient.ink3)
                }
                .padding(14)
                .petal(RoundedRectangle(cornerRadius: 18, style: .continuous))
            }
        }
    }

    private var reportsSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("已授权经营分析报告 (\(reports.count))")
                .airLabel()
                .foregroundStyle(ambient.ink2)
            ForEach(reports) { report in
                VStack(alignment: .leading, spacing: 8) {
                    HStack(alignment: .top) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(report.title)
                                .airHeadline()
                                .foregroundStyle(ambient.ink)
                            Text("\(report.chartKind.uppercased()) · \(report.generatedAtLabel) · #\(report.datasetDigest.prefix(8))")
                                .airCaption()
                                .foregroundStyle(ambient.ink3)
                        }
                        Spacer()
                        Button {
                            sharingReport = report
                        } label: {
                            Label("分享", systemImage: "square.and.arrow.up")
                                .airCaption()
                                .foregroundStyle(ambient.accent)
                                .padding(.horizontal, 12)
                                .frame(minHeight: 34)
                                .petal(Capsule())
                        }
                        .buttonStyle(AirPress())
                    }
                    Text(report.summary)
                        .airSecondary()
                        .foregroundStyle(ambient.ink2)
                    if !report.previewRows.isEmpty {
                        VStack(alignment: .leading, spacing: 3) {
                            ForEach(Array(report.previewRows.prefix(5).enumerated()), id: \.offset) { _, row in
                                Text(row)
                                    .font(.system(size: 12, design: .monospaced))
                                    .foregroundStyle(ambient.ink)
                            }
                        }
                        .padding(10)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(RoundedRectangle(cornerRadius: 12).fill(ambient.cloud))
                    }
                }
                .padding(16)
                .petal(RoundedRectangle(cornerRadius: 22, style: .continuous), strong: true)
            }
        }
    }

    private var heavySqlDelegationCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            Label("重型 SQL 委派到在线桌面端", systemImage: "desktopcomputer")
                .airHeadline()
                .foregroundStyle(ambient.ink)
            Text("通过 analytics.delegate_sql 向在线桌面端委派单条只读 SELECT/WITH 查询（最多 200 行 · 30s 超时）。")
                .airSecondary()
                .foregroundStyle(ambient.ink2)

            if desktops.isEmpty {
                Text("暂无在线桌面设备，请在电脑端登录 Fioly Desktop 后重试。")
                    .airSecondary()
                    .foregroundStyle(ambient.ink3)
            } else {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(desktops) { target in
                            let selected = activeDesktop?.id == target.id
                            Button {
                                selectedDesktopId = target.id
                            } label: {
                                Text("\(target.deviceName) · \(target.online ? "在线" : "离线")")
                                    .airCaption()
                                    .foregroundStyle(selected ? ambient.accent : ambient.ink2)
                                    .padding(.horizontal, 12)
                                    .frame(minHeight: 36)
                                    .petal(Capsule(), strong: selected)
                            }
                            .disabled(!target.online)
                            .buttonStyle(AirPress())
                        }
                    }
                }

                TextEditor(text: $sqlDraft)
                    .font(.system(size: 13, design: .monospaced))
                    .frame(minHeight: 72, maxHeight: 110)
                    .padding(8)
                    .background(RoundedRectangle(cornerRadius: 14).fill(ambient.cloud))
                    .overlay(RoundedRectangle(cornerRadius: 14).stroke(ambient.hair, lineWidth: 0.5))

                HStack {
                    Text(activeDesktop.map { "数据集：\($0.datasetId)" } ?? "未选择数据集")
                        .airCaption()
                        .foregroundStyle(ambient.ink3)
                    Spacer()
                    DewButton(symbol: "arrow.up", label: "委派执行 SQL") {
                        if let target = activeDesktop, target.online, !sqlDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            onDelegateHeavySql(target.id, target.datasetId, sqlDraft)
                        }
                    }
                }
            }

            if let delegationStatus, !delegationStatus.isEmpty {
                Text(delegationStatus)
                    .airCaption()
                    .foregroundStyle(ambient.accent)
            }
        }
        .padding(16)
        .petal(RoundedRectangle(cornerRadius: 22, style: .continuous), strong: true)
    }
}

// MARK: - Standalone Native SwiftUI CSCAP Approval Sheet (Outside WKWebView)

struct CscapApprovalSheet: View {
    let challenge: CscapChallengePayload
    let signingInProgress: Bool
    let onConfirm: () -> Void
    let onCancel: () -> Void

    @Environment(\.ambient) private var ambient
    private var isR3: Bool { challenge.riskTier.uppercased() == "R3" }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    HStack {
                        Text("原生硬件安全审批 · 独立于 WebView")
                            .airCaption()
                            .foregroundStyle(ambient.accent)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(Capsule().fill(ambient.accentWash))
                        Spacer()
                        Text("风险 \(challenge.riskTier)")
                            .airCaption()
                            .foregroundStyle(isR3 ? Air.danger : Air.pollenInk)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(Capsule().fill(isR3 ? Air.dangerWash : Air.pollen.opacity(0.2)))
                    }

                    Text("确认执行：\(challenge.commandId)")
                        .airTitle()
                        .foregroundStyle(ambient.ink)

                    VStack(alignment: .leading, spacing: 6) {
                        Text("服务端固化摘要")
                            .airCaption()
                            .foregroundStyle(ambient.ink3)
                        Text(challenge.spokenSummary)
                            .airCallout()
                            .foregroundStyle(ambient.ink)
                    }
                    .padding(14)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(RoundedRectangle(cornerRadius: 16).fill(ambient.cloud))

                    if !challenge.diffLines.isEmpty {
                        VStack(alignment: .leading, spacing: 6) {
                            Text("服务端计算差异")
                                .airSecondary(.medium)
                                .foregroundStyle(ambient.ink2)
                            ForEach(Array(challenge.diffLines.prefix(12).enumerated()), id: \.offset) { _, line in
                                Text(line)
                                    .airSecondary()
                                    .foregroundStyle(ambient.ink)
                            }
                        }
                        .padding(14)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .petal(RoundedRectangle(cornerRadius: 16))
                    }

                    VStack(alignment: .leading, spacing: 4) {
                        Text("审批单：\(challenge.approvalId)")
                        Text("计划摘要：\(challenge.planDigest.prefix(24))…")
                        Text("状态基线：\(challenge.baseStateHash.prefix(24))…")
                    }
                    .font(.system(size: 12, design: .monospaced))
                    .foregroundStyle(ambient.ink3)

                    HStack(spacing: 12) {
                        Button(action: onCancel) {
                            Text("取消")
                                .airCallout()
                                .foregroundStyle(ambient.ink2)
                                .frame(maxWidth: .infinity, minHeight: 48)
                                .petal(Capsule())
                        }
                        .disabled(signingInProgress)
                        .buttonStyle(AirPress())

                        Button(action: onConfirm) {
                            HStack(spacing: 6) {
                                Image(systemName: "faceid")
                                Text(signingInProgress ? "正在硬件签名…" : "验证并 P-256 签名")
                                    .fontWeight(.medium)
                            }
                            .airCallout()
                            .foregroundStyle(.white)
                            .frame(maxWidth: .infinity, minHeight: 48)
                            .background(Capsule().fill(isR3 ? Air.danger : Air.sky600))
                        }
                        .disabled(signingInProgress)
                        .buttonStyle(AirPress())
                    }
                    .padding(.top, 8)
                }
                .padding(20)
            }
            .background(ambient.paper.ignoresSafeArea())
            .navigationBarTitleDisplayMode(.inline)
        }
        .interactiveDismissDisabled(signingInProgress)
    }
}
