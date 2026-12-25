package com.vscodroid.service

import android.content.Context
import android.os.PowerManager
import com.vscodroid.setup.commentsBlanked
import com.vscodroid.util.Environment
import com.vscodroid.util.Logger
import kotlinx.coroutines.delay
import org.json.JSONObject
import java.io.File

/**
 * Keeps the processor running while an AI agent works, so that the work goes on
 * with the screen off.
 *
 * The foreground service keeps the process from being ended, and does nothing
 * against sleep: with the screen off and no charger the device suspends, and an
 * agent in the middle of a task stops where it is until something else wakes it.
 *
 * The process monitor, which runs inside the editor server, sees the agents and
 * their processor time and writes when one last did real work (`agentWorkAt` in
 * its snapshot, see `trackAgentWork` in `process-monitor.js`). This side reads
 * that and holds a partial wake lock until [AGENT_HOLD_MS] after it. The screen is
 * free to go off. An agent that waits for the person does no work, so the lock
 * runs out by itself; the timeout given to the system says the same, and ends it
 * also when this process hangs.
 *
 * The person can turn it off with [AGENT_AWAKE_KEY].
 */
internal class AgentWakeLock(
    private val snapshot: File,
    private val settings: File,
    private val lock: PowerManager.WakeLock,
) {
    constructor(context: Context) : this(
        File(context.cacheDir, "tmp/$PROCESS_SNAPSHOT_NAME"),
        File(Environment.getMachineSettingsPath(context)),
        context.getSystemService(PowerManager::class.java)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "vscodroid:agents")
            // One release ends it, however often it was renewed.
            .apply { setReferenceCounted(false) },
    )

    /** The work the lock was last taken for. */
    private var heldFor = 0L

    /** Looks every [AGENT_CHECK_MS] until cancelled, and lets go of the lock on the way out. */
    suspend fun watch(serving: () -> Boolean) {
        try {
            while (true) {
                try {
                    check(serving(), System.currentTimeMillis())
                } catch (e: Exception) {
                    // The device may sleep then, which is what it did before this existed.
                    Logger.w(TAG, "Could not look at the agents: ${e.message}")
                }
                delay(AGENT_CHECK_MS)
            }
        } finally {
            if (lock.isHeld) lock.release()
        }
    }

    fun check(serving: Boolean, now: Long) {
        val workAt = if (serving) agentWorkAt(textOf(snapshot)) else 0L
        val left = agentHoldMs(workAt, now)
        if (left > 0 && agentAwakeWanted(textOf(settings))) {
            if (workAt == heldFor && lock.isHeld) return
            if (!lock.isHeld) Logger.i(TAG, "An agent is working, keeping the device awake")
            // Taken again while it is held, which starts its timeout over.
            lock.acquire(left)
            heldFor = workAt
        } else if (lock.isHeld) {
            Logger.i(TAG, "No agent at work, the device may sleep")
            lock.release()
        }
    }

    private fun textOf(file: File): String? = if (file.isFile) file.readText() else null

    private companion object {
        const val TAG = "AgentWakeLock"
    }
}

/** The snapshot the process monitor writes into TMPDIR, which is `cacheDir/tmp`. */
internal const val PROCESS_SNAPSHOT_NAME = "vscodroid-processes.json"

/**
 * How long after an agent's last work the device is kept awake.
 *
 * It covers the time in which an agent waits for the model, which costs next to
 * no processor time and so is not seen as work.
 */
internal const val AGENT_HOLD_MS = 10 * 60_000L

/** How often the snapshot is read. The monitor writes one every 10 seconds. */
internal const val AGENT_CHECK_MS = 15_000L

/**
 * The `settings.json` key that turns this off. Declared a second time in the
 * bundled process-monitor extension, which puts it in the Settings editor;
 * `AgentWakeLockTest` holds the two together.
 */
internal const val AGENT_AWAKE_KEY = "vscodroid.agents.keepAwake"

/** When an agent last did real work, or 0 without a snapshot that says so. */
internal fun agentWorkAt(snapshot: String?): Long = try {
    if (snapshot == null) 0L else JSONObject(snapshot).optLong("agentWorkAt", 0L)
} catch (_: org.json.JSONException) {
    0L
}

/** The time left of the hold for work seen at [workAt]. A time still to come means the clock was set back. */
internal fun agentHoldMs(workAt: Long, now: Long): Long =
    if (workAt > 0 && now - workAt in 0 until AGENT_HOLD_MS) AGENT_HOLD_MS - (now - workAt) else 0L

/**
 * Whether the person left [AGENT_AWAKE_KEY] on, which it is until a `false` is written there.
 *
 * Read from the text and not parsed, by the same rules as `heapOverrideFromSettings`, which says why.
 */
internal fun agentAwakeWanted(settings: String?): Boolean =
    settings == null || !AGENT_AWAKE_OFF.containsMatchIn(commentsBlanked(settings))

private val AGENT_AWAKE_OFF = Regex("""(?m)^\s*"${Regex.escape(AGENT_AWAKE_KEY)}"\s*:\s*false\b""")
