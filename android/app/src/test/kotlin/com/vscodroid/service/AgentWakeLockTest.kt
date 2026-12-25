package com.vscodroid.service

import android.os.PowerManager
import com.vscodroid.util.Logger
import io.mockk.Runs
import io.mockk.every
import io.mockk.just
import io.mockk.mockk
import io.mockk.mockkObject
import io.mockk.unmockkAll
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.json.JSONObject
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.io.File

/**
 * The device is kept awake while an agent works, for [AGENT_HOLD_MS] after its last work, and not otherwise.
 *
 * What a wake lock does to a sleeping device is Android's part and is not tested here.
 */
class AgentWakeLockTest {

    @TempDir
    lateinit var dir: File

    private val lock = mockk<PowerManager.WakeLock>()
    private var held = false

    /** What was asked of the lock: the timeout of each acquire, and -1 for a release. */
    private val calls = mutableListOf<Long>()
    private lateinit var snapshot: File
    private lateinit var settings: File
    private lateinit var awake: AgentWakeLock

    private val now = 1_700_000_000_000L
    private val minute = 60_000L

    @BeforeEach
    fun setUp() {
        mockkObject(Logger)
        every { Logger.i(any(), any()) } just Runs
        every { Logger.w(any(), any()) } just Runs
        every { lock.isHeld } answers { held }
        every { lock.acquire(any<Long>()) } answers { held = true; calls += firstArg<Long>() }
        every { lock.release() } answers { held = false; calls += -1L }
        snapshot = File(dir, PROCESS_SNAPSHOT_NAME)
        settings = File(dir, "settings.json")
        awake = AgentWakeLock(snapshot, settings, lock)
    }

    @AfterEach
    fun tearDown() = unmockkAll()

    private fun workedAt(time: Long) = snapshot.writeText("""{"timestamp":$time,"total":4,"agentWorkAt":$time,"tree":[]}""")

    @Test
    fun `the hold ends ten minutes after the work`() {
        assertEquals(10 * minute, agentHoldMs(now, now))
        assertEquals(1L, agentHoldMs(now - 10 * minute + 1, now))
        assertEquals(0L, agentHoldMs(now - 10 * minute, now))
        assertEquals(0L, agentHoldMs(0L, now))
        assertEquals(0L, agentHoldMs(0L, 5 * minute), "no work at all, on a device whose clock starts at 1970")
        assertEquals(0L, agentHoldMs(now + 1, now), "the clock was set back")
    }

    @Test
    fun `work takes the lock for the time left and new work renews it`() {
        workedAt(now - minute)
        awake.check(serving = true, now = now)
        awake.check(serving = true, now = now + 15_000)
        assertEquals(listOf(9 * minute), calls, "the same work asked for the lock twice")

        workedAt(now + 20_000)
        awake.check(serving = true, now = now + 30_000)
        assertEquals(listOf(9 * minute, 10 * minute - 10_000), calls)
    }

    @Test
    fun `the lock is given back when the work is ten minutes old`() {
        workedAt(now)
        awake.check(serving = true, now = now)
        awake.check(serving = true, now = now + 10 * minute)
        awake.check(serving = true, now = now + 11 * minute)
        assertEquals(listOf(10 * minute, -1L), calls)
    }

    @Test
    fun `work after a lock that ran out takes it again`() {
        workedAt(now)
        awake.check(serving = true, now = now)
        held = false // Its timeout, which the system applies.
        awake.check(serving = true, now = now + 5 * minute)
        assertEquals(listOf(10 * minute, 5 * minute), calls)
    }

    @Test
    fun `a stopped server gives the lock back`() {
        workedAt(now)
        awake.check(serving = true, now = now)
        awake.check(serving = false, now = now + 15_000)
        assertEquals(listOf(10 * minute, -1L), calls)
    }

    @Test
    fun `turning the setting off gives the lock back and keeps it back`() {
        workedAt(now)
        awake.check(serving = true, now = now)
        settings.writeText("{\n    \"$AGENT_AWAKE_KEY\": false\n}\n")
        awake.check(serving = true, now = now + 15_000)
        workedAt(now + 20_000)
        awake.check(serving = true, now = now + 30_000)
        assertEquals(listOf(10 * minute, -1L), calls)
    }

    @Test
    fun `without a snapshot that names work nothing is held`() {
        awake.check(serving = true, now = now)
        for (text in listOf("", "{", "[]", "{}", """{"timestamp":$now}""", """{"agentWorkAt":0}""", """{"agentWorkAt":null}""")) {
            snapshot.writeText(text)
            awake.check(serving = true, now = now)
        }
        assertEquals(emptyList<Long>(), calls)
    }

    @Test
    fun `only a live false turns it off`() {
        val key = AGENT_AWAKE_KEY
        assertTrue(agentAwakeWanted(null))
        assertTrue(agentAwakeWanted("{}"))
        assertTrue(agentAwakeWanted("{\n  \"$key\": true\n}"))
        assertTrue(agentAwakeWanted("{\n  // \"$key\": false\n}"))
        assertTrue(agentAwakeWanted("{\n  /*\n  \"$key\": false\n  */\n}"))
        assertTrue(agentAwakeWanted("{\n  \"$key\": \"false\"\n}"))
        assertTrue(agentAwakeWanted("{\n  \"${key}Not\": false\n}"))
        assertFalse(agentAwakeWanted("{\n  \"$key\": false\n}"))
        assertFalse(agentAwakeWanted("{\r\n\t\"a\": 1,\r\n\t\"$key\" : false,\r\n}"))
    }

    @Test
    fun `the end of the service gives the lock back`() = runBlocking {
        workedAt(System.currentTimeMillis())
        val watching = launch { awake.watch { true } }
        withTimeout(10_000) { while (!held) delay(10) }
        watching.cancelAndJoin()
        assertEquals(-1L, calls.last())
        assertFalse(held)
    }

    @Test
    fun `a failed look does not end the watch`() = runBlocking {
        workedAt(System.currentTimeMillis())
        var asked = 0
        val watching = launch { awake.watch { asked++; error("no answer") } }
        withTimeout(10_000) { while (asked == 0) delay(10) }
        delay(50)
        assertTrue(watching.isActive)
        watching.cancelAndJoin()
        assertEquals(emptyList<Long>(), calls)
    }

    @Test
    fun `the process monitor writes the file and the field that are read here`() {
        val monitor = File("src/main/assets/process-monitor.js").readText()
        assertTrue(monitor.contains("path.join(tmpDir, '$PROCESS_SNAPSHOT_NAME')"))
        assertTrue(Regex("""const snapshot = \{[^}]*\bagentWorkAt,""").containsMatchIn(monitor))
    }

    /** The monitor dates a burst that stands alone back, so that little of the hold is left for it. */
    @Test
    fun `a burst that stands alone holds the device for two minutes`() {
        val monitor = File("src/main/assets/process-monitor.js").readText()
        val age = Regex("""const LONE_WORK_AGE_MS = (\d+) \* 60_000;""").find(monitor)!!.groupValues[1].toLong() * minute
        assertEquals(2 * minute, agentHoldMs(now - age, now), "USER_GUIDE.md names two minutes")
    }

    @Test
    fun `the setting is offered under the key that is read, on and for the machine`() {
        val extension = File("src/main/assets/extensions").listFiles().orEmpty()
            .single { it.name.startsWith("vscodroid.vscodroid-process-monitor-") }
        val declared = JSONObject(File(extension, "package.json").readText())
            .getJSONObject("contributes").getJSONObject("configuration").getJSONObject("properties")
            .getJSONObject(AGENT_AWAKE_KEY)
        assertEquals("boolean", declared.getString("type"))
        assertTrue(declared.getBoolean("default"))
        assertEquals("machine", declared.getString("scope"), "any other scope is written where Kotlin cannot read it")
    }
}
