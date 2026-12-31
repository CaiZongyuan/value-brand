package com.valuebrand.app

import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.util.concurrent.CancellationException
import java.util.concurrent.TimeUnit
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class LinuxRuntimeTest {
    @get:Rule val temp = TemporaryFolder()
    private lateinit var home: File
    private lateinit var libs: File
    private var available = 64L * 1024 * 1024
    private var guest = "abc"
    private var path = "bin/busybox"
    private var shell = true
    private var python = true
    private var started = 0
    private var blocked = false
    private var killed = false
    private val task = LinuxTask("linux_shell", "sort", "b\na\n")

    @Before fun setup() {
        home = File(temp.root.canonicalFile, "linux")
        libs = temp.newFolder("libraries")
        for (name in listOf("libproot.so", "libproot-loader.so", "libproot-loader32.so")) {
            File(libs, name).apply { writeText("binary"); setExecutable(true) }
        }
    }

    private fun runtime() = LinuxRuntime(home, libs, { asset ->
        val file = JSONObject().put("path", path).put("bytes", 3)
            .put("sha256", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
        val manifest = JSONObject().put("files", JSONArray().put(file)).toString()
        (if (asset == "manifest.json") manifest else guest).byteInputStream()
    }, { available }) { builder ->
        started++
        val argv = builder.command()
        val sandbox = File(home, "work")
        assertEquals(1, argv.count { it == "-b" })
        assertEquals(sandbox.path + ":/work", argv[argv.indexOf("-b") + 1])
        assertFalse(argv.contains("/proc"))
        assertFalse(argv.contains("/dev"))
        assertFalse(builder.environment().containsKey("USERPROFILE"))
        assertTrue(builder.environment().getValue("PROOT_READONLY_PATHS").endsWith(":" + sandbox.path))
        val content = File(sandbox, "input.txt").readText()
        assertFalse(argv.contains(content))
        val text = when {
            argv.contains("/usr/bin/python3.12") -> if (python) "42.0\n" else "missing"
            content == "abc" -> if (shell) "3\n" else "missing"
            else -> "a\nb\n"
        }
        builder.redirectOutput().file().writeText(text)
        object : Process() {
            override fun getOutputStream(): OutputStream = OutputStream.nullOutputStream()
            override fun getInputStream(): InputStream = InputStream.nullInputStream()
            override fun getErrorStream(): InputStream = InputStream.nullInputStream()
            override fun waitFor() = 0
            override fun waitFor(timeout: Long, unit: TimeUnit) = !blocked || killed
            override fun isAlive() = blocked && !killed
            override fun exitValue() = 0
            override fun destroy() { killed = true }
        }
    }

    @Test fun missingLoaderOrLowStorageNeverStartsTheRuntime() {
        val linux = runtime()
        available = 1024
        assertEquals("low_storage", linux.inspect("alice", true) {}.reason)
        assertFalse(home.exists())
        available = 64L * 1024 * 1024
        File(libs, "libproot-loader32.so").delete()
        assertEquals("missing_runtime", linux.inspect("alice", true) {}.reason)
        assertEquals(0, started)
    }

    @Test fun failedOrInterruptedExtractionCanBeRetriedWithoutChangingOrdinaryData() {
        val saved = temp.newFile("saved.json").apply { writeText("kyoto") }
        val linux = runtime()
        guest = "bad"
        assertEquals("probe_failed", linux.inspect("alice", true) {}.reason)
        assertFalse(home.exists())
        guest = "abc"
        assertThrows(CancellationException::class.java) {
            linux.inspect("alice", true) { if (home.exists()) throw CancellationException() }
        }
        assertFalse(home.exists())
        assertTrue(linux.inspect("alice", true) {}.enabled)
        linux.disable()
        assertEquals("kyoto", saved.readText())
        assertFalse(home.exists())
        assertThrows(IllegalStateException::class.java) { linux.run("alice", task) {} }
    }

    @Test fun checksBothProgramsAfterRestartAndNeverBorrowsAnotherSession() {
        val linux = runtime()
        assertEquals("disabled", linux.inspect("alice", false) {}.reason)
        assertEquals(0, started)
        python = false
        val state = linux.inspect("alice", true) {}
        assertTrue(state.shell)
        assertFalse(state.python)
        assertFalse(state.json().getBoolean("install"))
        assertThrows(IllegalStateException::class.java) { linux.run("alice", LinuxTask("linux_python", "sum", "2 3")) {} }
        assertEquals("a\nb\n", linux.run("alice", task) {})
        assertEquals(3, started)
        assertFalse(File(home, "work").exists())
        assertFalse(File(home, "stdout").exists())
        File(home, "work").mkdir()
        File(home, "work/input.txt").writeText("abandoned")
        shell = false
        python = true
        val restored = runtime().inspect("alice", false) {}
        assertTrue(restored.python)
        assertFalse(restored.shell)
        assertEquals(5, started)
        assertFalse(File(home, "work").exists())
        assertFalse(linux.inspect("bob", false) {}.enabled)
        assertThrows(IllegalStateException::class.java) { linux.run("bob", task) {} }
    }

    @Test fun aSuccessfulProcessWithWrongOutputCannotAdvertiseTools() {
        shell = false
        python = false
        assertEquals("probe_failed", runtime().inspect("alice", true) {}.reason)
        assertFalse(home.exists())
    }

    @Test fun abortReleasesTheProcessAndClearsInputAndOutput() {
        val linux = runtime()
        linux.inspect("alice", true) {}
        blocked = true
        assertThrows(CancellationException::class.java) {
            linux.run("alice", task) { if (started > 2) throw CancellationException() }
        }
        assertTrue(killed)
        assertFalse(File(home, "work").exists())
        assertFalse(File(home, "stdout").exists())
    }

    @Test fun rejectsPathsCommandsAndPackageInstallation() {
        for (op in listOf("cat ../saved.json", "wc -c; pwd", "sort < /proc/self/environ", "apk add")) {
            assertThrows(IllegalArgumentException::class.java) { LinuxTask("linux_shell", op, "") }
        }
        assertThrows(IllegalArgumentException::class.java) { LinuxTask("linux_python", "sum", "open('/proc')") }
        assertThrows(IllegalArgumentException::class.java) { LinuxTask("linux_shell", "sort", "茶".repeat(6000)) }
        assertThrows(IllegalStateException::class.java) { LinuxTask("linux_install", "pip", "") }
        path = "../owned"
        assertThrows(IllegalArgumentException::class.java) { runtime().inspect("alice", true) {} }
        assertFalse(File(temp.root, "owned").exists())
    }
}
