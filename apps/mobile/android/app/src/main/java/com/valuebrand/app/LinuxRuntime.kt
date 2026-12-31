package com.valuebrand.app

import java.io.File
import java.io.InputStream
import java.nio.file.Files
import java.security.MessageDigest
import java.util.concurrent.CancellationException
import java.util.concurrent.TimeUnit
import org.json.JSONObject

internal data class LinuxTask(val tool: String, val operation: String, val input: String) {
    private val shell = setOf("wc -l", "wc -w", "wc -c", "sort", "sort -u", "uniq", "head", "tail")
    private val python = mapOf(
        "sum" to "sum(values)", "min" to "min(values)", "max" to "max(values)",
        "mean" to "sum(values) / len(values)", "sorted" to "sorted(values)",
    )

    init {
        require(input.toByteArray().size <= 16384 && '\u0000' !in input)
        when (tool) {
            "linux_shell" -> require(operation in shell)
            "linux_python" -> {
                require(operation in python)
                val numbers = input.trim().split(Regex("\\s+"))
                require(numbers.size in 1..512 && numbers.all {
                    it.matches(Regex("[-+]?[0-9]{1,15}(\\.[0-9]{1,12})?"))
                })
            }
            else -> error("Unsupported Linux tool")
        }
    }

    // Only a constant from the allowlist enters the command. User text stays in the one-use workspace.
    fun command(): List<String> {
        if (tool == "linux_shell") return listOf(
            "/bin/busybox", "sh", "-c", "exec /bin/busybox $operation < /work/input.txt",
        )
        return listOf(
            "/usr/bin/python3.12", "-I", "-B", "-S", "-X", "utf8", "-c",
            "values = list(map(float, open('/work/input.txt').read().split()))\nprint(" + python.getValue(operation) + ")",
        )
    }
}

internal data class LinuxStatus(
    val packaged: Boolean,
    val reason: String,
    val requiredBytes: Long = 0,
    val availableBytes: Long = 0,
    val enabled: Boolean = false,
    val shell: Boolean = false,
    val python: Boolean = false,
) {
    fun json() = JSONObject().put("packaged", packaged).put("reason", reason)
        .put("requiredBytes", requiredBytes).put("availableBytes", availableBytes)
        .put("enabled", enabled).put("shell", shell).put("python", python).put("install", false)
}

internal class LinuxRuntime(
    private val home: File,
    private val libraries: File,
    private val open: (String) -> InputStream,
    private val available: () -> Long,
    private val execute: (ProcessBuilder) -> Process = { it.start() },
) {
    private val root = File(home, "root")
    private val work = File(home, "work")
    private val marker = File(home, "enabled")
    private val proot = File(libraries, "libproot.so")
    private val loader = File(libraries, "libproot-loader.so")
    private val loader32 = File(libraries, "libproot-loader32.so")
    private val manifest by lazy { open("manifest.json").bufferedReader().use { it.readText() } }
    private val files by lazy {
        val rows = JSONObject(manifest).getJSONArray("files")
        List(rows.length()) { index ->
            val file = rows.getJSONObject(index)
            val path = file.requiredString("path")
            require(path.split('/').all { it.matches(Regex("[A-Za-z0-9_][A-Za-z0-9_.-]*")) })
            Entry(path, file.number("bytes"), file.requiredString("sha256"))
        }.also { require(it.isNotEmpty()) }
    }
    private data class Entry(val path: String, val bytes: Long, val sha256: String)
    private val reserve = 8L * 1024 * 1024
    private var verified: LinuxStatus? = null

    private fun digest(bytes: ByteArray) = MessageDigest.getInstance("SHA-256").digest(bytes)
        .joinToString("") { "%02x".format(it) }

    private fun identity(generation: String) = generation + ":" + digest(manifest.toByteArray())

    fun disable() {
        verified = null
        if (marker.exists()) check(marker.delete())
        check(home.deleteRecursively())
    }

    private fun valid(entry: Entry, target: File): Boolean = target.isFile && target.length() == entry.bytes &&
        target.canonicalFile == target.absoluteFile && digest(target.readBytes()) == entry.sha256

    private fun install(checkActive: () -> Unit) {
        disable()
        for (entry in files) {
            checkActive()
            val target = File(root, entry.path)
            target.parentFile!!.mkdirs()
            open("root/" + entry.path).use { input -> target.outputStream().use { input.copyTo(it) } }
            check(valid(entry, target))
            if (entry.path.contains("bin/")) check(target.setExecutable(true, true))
        }
        check(File(root, "work").mkdir())
        // CPython locates exec_prefix by looking for this directory even with no native modules.
        check(File(root, "usr/lib/python3.12/lib-dynload").mkdirs())
    }

    fun inspect(generation: String, enable: Boolean, checkActive: () -> Unit): LinuxStatus {
        checkActive()
        val free = available()
        if (!listOf(proot, loader, loader32).all { it.isFile && it.canExecute() }) {
            return LinuxStatus(true, "missing_runtime", availableBytes = free)
        }
        val key = identity(generation)
        val enabled = marker.isFile && marker.readText() == key
        if (!enabled && home.exists()) disable()
        val required = reserve + if (enabled) 0L else files.sumOf { it.bytes + 16384L }
        val status = LinuxStatus(true, "disabled", required, free, enabled)
        if (free < required) return status.copy(reason = "low_storage")
        if (!enabled && !enable) return status
        if (enabled) verified?.let { return it.copy(availableBytes = free) }
        try {
            if (enabled) {
                check(work.deleteRecursively())
                Files.deleteIfExists(File(home, "stdout").toPath())
                check(files.all { valid(it, File(root, it.path)) })
            } else install(checkActive)
            val shell = probe(LinuxTask("linux_shell", "wc -c", "abc"), "3", checkActive)
            val python = probe(LinuxTask("linux_python", "sum", "17 25"), "42.0", checkActive)
            checkActive()
            if (available() < reserve) {
                if (!enabled) disable()
                return status.copy(reason = "low_storage", availableBytes = available())
            }
            if (!shell && !python) {
                disable()
                return status.copy(enabled = false, reason = "probe_failed")
            }
            if (!enabled) {
                val next = File(home, "enabling")
                next.writeText(key)
                check(next.renameTo(marker))
            }
            checkActive()
            return LinuxStatus(true, "ready", reserve, available(), true, shell, python).also { verified = it }
        } catch (error: CancellationException) {
            if (!enabled) disable()
            throw error
        } catch (_: Exception) {
            disable()
            checkActive()
            return status.copy(enabled = false, reason = if (available() < required) "low_storage" else "probe_failed")
        }
    }

    fun run(generation: String, task: LinuxTask, checkActive: () -> Unit): String {
        val state = inspect(generation, false, checkActive)
        check(if (task.tool == "linux_shell") state.shell else state.python)
        try {
            return command(task, checkActive)
        } catch (error: Exception) {
            verified = null
            throw error
        }
    }

    private fun probe(task: LinuxTask, expected: String, checkActive: () -> Unit): Boolean = try {
        command(task, checkActive).trim() == expected
    } catch (error: CancellationException) {
        throw error
    } catch (_: Exception) {
        checkActive()
        false
    }

    private fun command(task: LinuxTask, checkActive: () -> Unit): String {
        checkActive()
        check(work.mkdir())
        val output = File(home, "stdout")
        try {
            File(work, "input.txt").writeText(task.input)
            val builder = ProcessBuilder(listOf(
                proot.path, "--kill-on-exit", "-r", root.path, "-b", work.path + ":/work", "-w", "/work",
            ) + task.command()).directory(work).redirectOutput(output).redirectError(File("/dev/null"))
            builder.environment().apply {
                clear()
                put("PATH", "/bin:/usr/bin")
                put("HOME", "/work")
                put("LC_ALL", "C")
                put("PROOT_TMP_DIR", work.path)
                put("PROOT_NO_MOUNTINFO", "1")
                put("PROOT_LOADER", loader.path)
                put("PROOT_LOADER_32", loader32.path)
                put("PROOT_READONLY_PATHS", root.path + ":" + work.path)
            }
            checkActive()
            val process = execute(builder)
            try {
                process.outputStream.close()
                val start = System.nanoTime()
                while (!process.waitFor(50, TimeUnit.MILLISECONDS)) {
                    checkActive()
                    check(System.nanoTime() - start < 10_000_000_000L)
                }
                checkActive()
                check(process.exitValue() == 0 && output.length() <= 32768)
                return output.readText()
            } finally {
                if (process.isAlive) process.destroyForcibly().waitFor(1, TimeUnit.SECONDS)
            }
        } finally {
            Files.deleteIfExists(output.toPath())
            check(work.deleteRecursively())
        }
    }
}
