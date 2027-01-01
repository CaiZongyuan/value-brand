import Capacitor
import Foundation
import UIKit

@objc(DocumentsPlugin)
final class DocumentsPlugin: CAPPlugin, CAPBridgedPlugin, UIDocumentPickerDelegate {
    let identifier = "DocumentsPlugin"
    let jsName = "ValueBrandDocuments"
    let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "saveAttachment", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "saveAttachmentFromUrl", returnType: CAPPluginReturnPromise),
    ]
    private static let directory = FileManager.default.temporaryDirectory.appendingPathComponent("VivianExport")
    private var pending: CAPPluginCall?
    private var activeTask: URLSessionDownloadTask?
    private weak var picker: UIDocumentPickerViewController?

    static func clearTemporaryFiles() {
        try? FileManager.default.removeItem(at: directory)
    }

    private static func sanitizeFilename(_ raw: String?) -> String? {
        let trimmed = (raw ?? "")
            .replacingOccurrences(of: "\0", with: "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              trimmed != ".",
              trimmed != "..",
              !trimmed.contains("/"),
              !trimmed.contains("\\"),
              trimmed.rangeOfCharacter(from: .controlCharacters) == nil else {
            return nil
        }
        return trimmed
    }

    private static func validDownloadURL(_ raw: String?) -> URL? {
        guard let text = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              let components = URLComponents(string: text),
              let scheme = components.scheme?.lowercased(),
              let host = components.host?.lowercased(), !host.isEmpty,
              components.user == nil, components.password == nil,
              scheme == "https" || (scheme == "http" && (host == "127.0.0.1" || host == "localhost")),
              let url = components.url else {
            return nil
        }
        return url
    }

    private static func extractHeaders(_ call: CAPPluginCall) -> [String: String]? {
        guard let raw = call.getObject("headers") else { return [:] }
        var headers: [String: String] = [:]
        for (key, value) in raw {
            guard let stringValue = value as? String else { continue }
            guard !key.isEmpty,
                  !key.contains("\r"), !key.contains("\n"), !key.contains("\0"),
                  !stringValue.contains("\r"), !stringValue.contains("\n"), !stringValue.contains("\0") else {
                return nil
            }
            headers[key] = stringValue
        }
        return headers
    }

    @objc func saveAttachmentFromUrl(_ call: CAPPluginCall) {
        guard let generation = SessionStore.current?.generation else {
            return call.reject("请重新登录后下载")
        }
        guard let url = Self.validDownloadURL(call.getString("url")) else {
            return call.reject("无效的附件下载地址")
        }
        guard let name = Self.sanitizeFilename(call.getString("filename") ?? call.getString("name")) else {
            return call.reject("请使用简短的文件名，去掉路径和特殊字符。")
        }
        guard let headers = Self.extractHeaders(call) else {
            return call.reject("无效的请求头")
        }

        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 120)
        request.httpMethod = "GET"
        request.httpShouldHandleCookies = false
        request.setValue("no-store", forHTTPHeaderField: "Cache-Control")
        for (key, value) in headers {
            request.setValue(value, forHTTPHeaderField: key)
        }

        DispatchQueue.main.async {
            guard self.pending == nil, self.activeTask == nil,
                  let host = self.bridge?.viewController, host.presentedViewController == nil else {
                return call.reject("请先结束上一次保存")
            }
            guard SessionStore.current?.generation == generation else {
                return call.reject("请重新下载附件")
            }
            self.pending = call

            // Stream directly to disk off the main thread via URLSession.shared.downloadTask.
            let task = URLSession.shared.downloadTask(with: request) { [weak self] tempURL, response, error in
                guard let self else { return }
                let failOnMain: (String) -> Void = { message in
                    DispatchQueue.main.async {
                        guard self.pending === call else { return }
                        self.activeTask = nil
                        self.pending = nil
                        Self.clearTemporaryFiles()
                        call.reject(message)
                    }
                }
                if let err = error as NSError?, err.code == NSURLErrorCancelled {
                    return
                }
                if error != nil {
                    return failOnMain("附件下载失败，请检查网络后重试")
                }
                guard let http = response as? HTTPURLResponse else {
                    return failOnMain("附件下载失败，请稍后重试")
                }
                guard (200...299).contains(http.statusCode) else {
                    if http.statusCode == 401 || http.statusCode == 403 {
                        return failOnMain("登录已过期或无权读取，请重新登录后下载")
                    }
                    if http.statusCode == 404 || http.statusCode == 410 {
                        return failOnMain("附件不存在或已过期")
                    }
                    return failOnMain("附件下载失败（HTTP \(http.statusCode)）")
                }
                guard SessionStore.current?.generation == generation else {
                    return failOnMain("请重新下载附件")
                }
                guard let tempURL else {
                    return failOnMain("附件内容缺失")
                }

                let file = Self.directory.appendingPathComponent(name)
                do {
                    try FileManager.default.createDirectory(at: Self.directory, withIntermediateDirectories: true)
                    if FileManager.default.fileExists(atPath: file.path) {
                        try FileManager.default.removeItem(at: file)
                    }
                    try FileManager.default.moveItem(at: tempURL, to: file)
                    try? FileManager.default.setAttributes(
                        [.protectionKey: FileProtectionType.complete],
                        ofItemAtPath: file.path
                    )
                } catch {
                    return failOnMain("附件保存失败，请检查存储空间和写入权限")
                }

                DispatchQueue.main.async {
                    self.activeTask = nil
                    guard self.pending === call else {
                        Self.clearTemporaryFiles()
                        return
                    }
                    guard SessionStore.current?.generation == generation,
                          let host = self.bridge?.viewController, host.presentedViewController == nil else {
                        self.pending = nil
                        Self.clearTemporaryFiles()
                        return call.reject("请重新下载附件")
                    }
                    let picker = UIDocumentPickerViewController(forExporting: [file], asCopy: true)
                    picker.delegate = self
                    self.picker = picker
                    host.present(picker, animated: true)
                }
            }
            self.activeTask = task
            task.resume()
        }
    }

    @objc func saveAttachment(_ call: CAPPluginCall) {
        guard let generation = SessionStore.current?.generation else { return call.reject("请重新登录后下载") }
        guard let encoded = call.getString("data") else {
            return call.reject("附件内容缺失")
        }
        guard let name = Self.sanitizeFilename(call.getString("name")) else {
            return call.reject("请使用简短的文件名，去掉路径和特殊字符。")
        }
        // Decode Base64 and stage small in-memory blobs off the main thread.
        DispatchQueue.global(qos: .userInitiated).async {
            guard let data = Data(base64Encoded: encoded) else {
                return call.reject("附件内容缺失")
            }
            DispatchQueue.main.async {
                guard self.pending == nil, self.activeTask == nil,
                      let host = self.bridge?.viewController, host.presentedViewController == nil else {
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
    }

    @MainActor func cancelExport() {
        activeTask?.cancel()
        activeTask = nil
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
        activeTask = nil
        picker = nil
        Self.clearTemporaryFiles()
        call.resolve()
    }
}
