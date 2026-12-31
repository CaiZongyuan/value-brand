import Capacitor
import Darwin
import Foundation

@objc(LinuxPlugin)
final class LinuxPlugin: CAPPlugin, CAPBridgedPlugin {
    let identifier = "LinuxPlugin"
    let jsName = "FiolyLinux"
    let pluginMethods: [CAPPluginMethod] = ["status", "enable", "disable", "cancel", "run"].map {
        CAPPluginMethod(name: $0, returnType: CAPPluginReturnPromise)
    }

    @objc func status(_ call: CAPPluginCall) {
        let free = try? FileManager.default.attributesOfFileSystem(forPath: NSHomeDirectory())[.systemFreeSize] as? NSNumber
        var packaged = false
        var reason = "not_packaged"
        #if DEBUG && FIOLY_ISH
        #if arch(arm64)
        let assets = ["alpine-rootfs.zip", "libvdso.so.elf"].allSatisfy {
            Bundle.main.url(forResource: $0, withExtension: nil, subdirectory: "MobileLinux") != nil
        }
        if let image = dlopen(nil, RTLD_LAZY) {
            defer { dlclose(image) }
            packaged = assets && ["mount_root", "become_first_process", "do_execve", "fakefs"].allSatisfy {
                dlsym(image, $0) != nil
            }
        }
        // Linking the kernel doesn't verify guest teardown, file isolation or distribution eligibility.
        reason = packaged ? "distribution" : "missing_runtime"
        #else
        reason = "unsupported_abi"
        #endif
        #endif
        call.resolve([
            "packaged": packaged, "enabled": false, "reason": reason, "requiredBytes": 0,
            "availableBytes": free?.intValue ?? 0, "shell": false, "python": false, "install": false,
        ])
    }

    @objc func enable(_ call: CAPPluginCall) { call.reject("iSH unavailable", "UNAVAILABLE") }
    @objc func run(_ call: CAPPluginCall) { call.reject("iSH unavailable", "UNAVAILABLE") }
    @objc func disable(_ call: CAPPluginCall) { call.resolve() }
    @objc func cancel(_ call: CAPPluginCall) { call.resolve() }
}
