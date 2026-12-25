package com.vscodroid

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.io.File

/**
 * That a long absence does not end the extensions of a page that is still connected.
 *
 * The reload past five minutes ends the extension host, so an agent at work on the project was cut
 * off by its user reading something in another app. `scripts/test-connection-watch.js` runs the
 * script that answers for the page; what is checked here is what the app makes of the answer, and
 * that the script and the question are wired in.
 */
class ConnectionVerdictTest {

    private val activity = File("src/main/kotlin/com/vscodroid/MainActivity.kt")

    /** The body of the function at [declaration], without its comment lines. */
    private fun code(declaration: String): String {
        assertTrue(activity.isFile) { "MainActivity.kt not found at ${activity.absolutePath}" }
        val lines = activity.readLines()
        val start = lines.indexOfFirst { it.contains(declaration) }
        assertTrue(start >= 0) { "$declaration is gone from MainActivity.kt" }
        val end = lines.withIndex().first { (i, l) -> i > start && l == "    }" }.index
        return lines.subList(start, end + 1)
            .filterNot { val t = it.trimStart(); t.startsWith("//") || t.startsWith("*") }
            .joinToString("\n")
    }

    @Test
    fun `a page that says it is alive is kept, however late`() {
        assertEquals(ConnectionVerdict.KEEP, connectionVerdict("\"alive\"", 1))
        assertEquals(ConnectionVerdict.KEEP, connectionVerdict("\"alive\"", CONNECTION_ASKS))
    }

    @Test
    fun `a page that waits is asked again, and reloaded in the end`() {
        assertEquals(ConnectionVerdict.ASK_AGAIN, connectionVerdict("\"wait\"", 1))
        assertEquals(ConnectionVerdict.ASK_AGAIN, connectionVerdict("\"wait\"", CONNECTION_ASKS - 1))
        assertEquals(ConnectionVerdict.RELOAD, connectionVerdict("\"wait\"", CONNECTION_ASKS))
    }

    @Test
    fun `the page is asked for longer than the server takes to speak`() {
        // The server speaks every five seconds, so a page asked for less than that would be
        // reloaded although its connection had come back.
        assertTrue((CONNECTION_ASKS - 1) * CONNECTION_ASK_EVERY_MS > 5_000L)
    }

    @Test
    fun `every other answer reloads, as before the page was asked`() {
        for (answer in listOf(null, "null", "\"none\"", "\"lost\"", "alive", "")) {
            assertEquals(ConnectionVerdict.RELOAD, connectionVerdict(answer, 1), "for $answer")
        }
    }

    @Test
    fun `a page without the hook answers none`() {
        assertEquals(
            "window.__vscodroidConnection ? window.__vscodroidConnection(true) : 'none'",
            connectionAliveProbe(first = true),
        )
        assertTrue(connectionWatchScript().contains("window.__vscodroidConnection = function(first)"))
    }

    @Test
    fun `the forced reload is asked for, not made`() {
        val resume = code("private fun handleResumeFromBackground()")
        assertTrue(resume.contains("reloadUnlessConnected(bgMs)"))
        assertFalse(resume.contains(".reload()"), "the resume path reloads the page without asking it")
    }

    @Test
    fun `an absence nothing came of is judged again at the next return`() {
        val resume = code("private fun handleResumeFromBackground()")
        assertTrue(resume.contains("maxOf(SystemClock.elapsedRealtime() - ts, unprovenAbsenceMs)"))
        assertTrue(resume.indexOf("unprovenAbsenceMs = bgMs") in 0 until resume.indexOf("reloadUnlessConnected(bgMs)"))
    }

    @Test
    fun `a page that never answers is reloaded, and a sign-in or picker is not`() {
        val ask = code("private fun reloadUnlessConnected(")
        assertTrue(ask.contains("postDelayed({ decide(null) }, CONNECTION_ANSWER_MS)"))
        val spared = ask.indexOf("if (signInIsPending() || fileChooserIsPending() || savePickerIsPending()) return")
        assertTrue(spared in 0 until ask.indexOf("wv.reload()"))
    }

    @Test
    fun `the script is there before the first page loads`() {
        val setup = code("private fun setupWebView()")
        val added = setup.indexOf("addConnectionWatchScript(wv)")
        assertTrue(added in 0 until setup.indexOf("wv.loadData(")) {
            "a document-start script runs only in pages that start loading after it was added"
        }
    }
}
