import Capacitor
import UIKit

@objc(DocumentsPlugin)
final class DocumentsPlugin: CAPPlugin, CAPBridgedPlugin, UIDocumentPickerDelegate {
    let identifier = "DocumentsPlugin"
    let jsName = "ValueBrandDocuments"
    let pluginMethods: [CAPPluginMethod] = [CAPPluginMethod(name: "saveAttachment", returnType: CAPPluginReturnPromise)]
    private static let directory = FileManager.default.temporaryDirectory.appendingPathComponent("VivianExport")
    private var pending: CAPPluginCall?
    private weak var picker: UIDocumentPickerViewController?

    static func clearTemporaryFiles() {
        try? FileManager.default.removeItem(at: directory)
    }

    @objc func saveAttachment(_ call: CAPPluginCall) {
        guard let generation = SessionStore.current?.generation else { return call.reject("请重新登录后下载") }
        guard let encoded = call.getString("data"), let data = Data(base64Encoded: encoded) else {
            return call.reject("附件内容缺失")
        }
        let name = call.getString("name") ?? ""
        guard !["", ".", ".."].contains(name), !name.contains("/"), !name.contains("\\"), !name.contains("\0") else {
            return call.reject("请使用简短的文件名，去掉路径和特殊字符。")
        }
        DispatchQueue.main.async {
            guard self.pending == nil, let host = self.bridge?.viewController, host.presentedViewController == nil else {
                return call.reject("请先结束上一次保存")
            }
            guard SessionStore.current?.generation == generation else { return call.reject("请重新下载附件") }
            let file = Self.directory.appendingPathComponent(name)
            do {
                try FileManager.default.createDirectory(at: Self.directory, withIntermediateDirectories: true)
                try data.write(to: file, options: [.atomic, .completeFileProtection])
            } catch {
                Self.clearTemporaryFiles()
                return call.reject("附件保存失败，请检查存储空间和写入权限")
            }
            let picker = UIDocumentPickerViewController(forExporting: [file], asCopy: true)
            picker.delegate = self
            self.pending = call
            self.picker = picker
            host.present(picker, animated: true)
        }
    }

    @MainActor func cancelExport() {
        picker?.dismiss(animated: false)
        finish()
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        if controller === picker { finish() }
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        if controller === picker { finish() }
    }

    private func finish() {
        guard let call = pending else { return }
        pending = nil
        picker = nil
        Self.clearTemporaryFiles()
        call.resolve()
    }
}
