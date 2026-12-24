package com.vscodroid.usb

import java.io.Closeable
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.nio.ByteBuffer
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.SynchronousQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantReadWriteLock
import kotlin.concurrent.read
import kotlin.concurrent.write

/** Thrown by a [UsbBackend] with the status the client is to be told. */
internal class UsbFailure(val status: Int, message: String) : IOException(message)

/** The devices, behind an interface so that a JVM test can stand in for Android. */
internal interface UsbBackend {
    /** A JSON array of the attached devices. */
    fun list(): String

    /** Opens the device called [name], asking the person first when that is needed. */
    fun open(name: String): UsbHandle
}

internal interface UsbHandle : Closeable {
    fun claim(interfaceId: Int): Boolean
    fun release(interfaceId: Int): Boolean
    fun setAlternate(interfaceId: Int, alternate: Int): Boolean

    /** The bytes moved, or a negative [UsbStatus]. */
    fun control(requestType: Int, request: Int, value: Int, index: Int, data: ByteArray, timeoutMs: Int): Int
    fun bulk(endpoint: Int, data: ByteArray, timeoutMs: Int): Int

    /**
     * Reads [endpoint] until [stopStream] or the device goes, handing each packet to [sink].
     * Blocks for as long as it runs and returns the status it ended with.
     */
    fun stream(endpoint: Int, sink: (ByteArray, Int) -> Unit): Int

    /** Ends the stream that runs, or the one about to: it holds until [rearm]. */
    fun stopStream()

    /** Lets the next [stream] run after a [stopStream]. */
    fun rearm()
}

/**
 * One client of the bridge.
 *
 * Transfers on different endpoints run at the same time, because a read that waits
 * for a chip to answer must not hold up the write it is the answer to; transfers on
 * one endpoint run in the order they were asked for. Whatever the client still holds
 * open when it goes is closed here, so a flash tool that is killed half way leaves
 * the probe free for the next run.
 */
internal class UsbSession(
    input: InputStream,
    output: OutputStream,
    private val backend: UsbBackend,
) {
    private val requests = requests(input)
    private val replies = ReplyWriter(output)
    private val handles = HashMap<Int, Held>()
    private var nextHandle = 1
    private val lanes = HashMap<Long, Lane>()
    // Grows with what is in flight and shrinks to nothing: an idle session is one thread.
    private val workers = ThreadPoolExecutor(
        0, MAX_WORKERS, 10, TimeUnit.SECONDS, SynchronousQueue(),
        { task -> Thread(null, task, "VSCodroid usb transfer", 128 * 1024L).apply { isDaemon = true } },
    )

    private class Held(val handle: UsbHandle) {
        // Transfers hold the read side, close the write side, so a connection is never
        // closed under a transfer that is still using its descriptor.
        val inUse = ReentrantReadWriteLock()
        @Volatile var closed = false
        // Both under this object's own monitor.
        var streaming = false
        var closing = false
    }

    private class Lane {
        val waiting = ArrayDeque<() -> Unit>()
        var running = false
    }

    /** Serves the client until it hangs up. */
    fun serve() {
        try {
            while (true) {
                val request = readRequest(requests) ?: return
                try {
                    dispatch(request)
                } catch (failure: UsbFailure) {
                    refuse(request.id, failure.status, failure.message)
                } catch (_: java.nio.BufferUnderflowException) {
                    refuse(request.id, UsbStatus.BAD_REQUEST, "The request is too short")
                }
            }
        } catch (_: IOException) {
            // The client is gone, or sent something that is not a frame. Either way it is over.
        } finally {
            closeAll()
        }
    }

    private fun refuse(id: Int, status: Int, why: String?) =
        replies.send(id, status, why.orEmpty().toByteArray())

    private fun dispatch(request: UsbRequestFrame) {
        val id = request.id
        val p = request.payload
        when (request.op) {
            UsbOp.HELLO -> replies.send(id, USB_BRIDGE_VERSION)
            UsbOp.LIST -> run(id) { replies.send(id, UsbStatus.OK, backend.list().toByteArray()) }
            UsbOp.OPEN -> {
                val name = ByteArray(p.remaining()).also { p.get(it) }.decodeToString()
                // Off the reading thread: the permission question can stand for a minute.
                run(id) { replies.send(id, keep(backend.open(name))) }
            }
            UsbOp.CLOSE -> {
                val number = p.int
                val held = synchronized(handles) { handles.remove(number) }
                    ?: throw UsbFailure(UsbStatus.BAD_REQUEST, "No such handle")
                run(id) { shut(held); replies.send(id, UsbStatus.OK) }
            }
            UsbOp.CLAIM -> { val held = held(p.int); val i = p.int; onLane(id, held, -1) { answer(id, it.claim(i)) } }
            UsbOp.RELEASE -> { val held = held(p.int); val i = p.int; onLane(id, held, -1) { answer(id, it.release(i)) } }
            UsbOp.SET_ALT -> {
                val held = held(p.int)
                val i = p.int
                val alternate = p.int
                onLane(id, held, -1) { answer(id, it.setAlternate(i, alternate)) }
            }
            UsbOp.CONTROL -> control(id, p)
            UsbOp.BULK -> bulk(id, p)
            UsbOp.STREAM_START -> stream(id, p)
            UsbOp.STREAM_STOP -> {
                val held = held(p.int)
                synchronized(held) { if (held.streaming) held.handle.stopStream() }
                replies.send(id, UsbStatus.OK)
            }
            else -> throw UsbFailure(UsbStatus.BAD_REQUEST, "Unknown operation ${request.op}")
        }
    }

    private fun control(id: Int, p: ByteBuffer) {
        val held = held(p.int)
        val type = p.get().toInt() and 0xff
        val request = p.get().toInt() and 0xff
        val value = p.short.toInt() and 0xffff
        val index = p.short.toInt() and 0xffff
        val timeout = timeout(p.int)
        val length = length(p.int)
        val inbound = type and 0x80 != 0
        val data = payload(p, length, inbound)
        onLane(id, held, 0) { transferred(id, it.control(type, request, value, index, data, timeout), data, inbound) }
    }

    private fun bulk(id: Int, p: ByteBuffer) {
        val held = held(p.int)
        val endpoint = p.get().toInt() and 0xff
        val timeout = timeout(p.int)
        val length = length(p.int)
        val inbound = endpoint and 0x80 != 0
        val data = payload(p, length, inbound)
        onLane(id, held, endpoint) { transferred(id, it.bulk(endpoint, data, timeout), data, inbound) }
    }

    private fun stream(id: Int, p: ByteBuffer) {
        val held = held(p.int)
        val endpoint = p.get().toInt() and 0xff
        if (endpoint and 0x80 == 0) throw UsbFailure(UsbStatus.BAD_REQUEST, "Only an IN endpoint can be streamed")
        synchronized(held) {
            if (held.streaming) throw UsbFailure(UsbStatus.BUSY, "The device is already being streamed")
            held.streaming = true
        }
        try {
            onLane(id, held, endpoint) { handle ->
                try {
                    replies.send(id, UsbStatus.OK)
                    val end = handle.stream(endpoint) { bytes, count -> replies.send(id, count, bytes, count) }
                    replies.send(id, if (end < 0) end else UsbStatus.NO_DEVICE)
                } finally {
                    synchronized(held) {
                        held.streaming = false
                        if (!held.closing) handle.rearm()
                    }
                }
            }
        } catch (failure: UsbFailure) {
            synchronized(held) { held.streaming = false }
            throw failure
        }
    }

    private fun held(number: Int): Held =
        synchronized(handles) { handles[number] } ?: throw UsbFailure(UsbStatus.BAD_REQUEST, "No such handle")

    private fun keep(handle: UsbHandle): Int = synchronized(handles) {
        if (ended) { handle.close(); throw UsbFailure(UsbStatus.IO, "The client has gone") }
        val number = nextHandle++
        handles[number] = Held(handle)
        number
    }

    private fun answer(id: Int, done: Boolean) =
        replies.send(id, if (done) UsbStatus.OK else UsbStatus.IO)

    private fun transferred(id: Int, moved: Int, data: ByteArray, inbound: Boolean) {
        if (inbound && moved > 0) replies.send(id, moved, data, moved) else replies.send(id, moved)
    }

    private fun payload(p: ByteBuffer, length: Int, inbound: Boolean): ByteArray {
        val data = ByteArray(length)
        if (!inbound) p.get(data)
        return data
    }

    private fun timeout(asked: Int): Int = asked.coerceIn(1, MAX_TIMEOUT_MS)

    private fun length(asked: Int): Int =
        if (asked in 0..MAX_TRANSFER) asked
        else throw UsbFailure(UsbStatus.BAD_REQUEST, "A transfer of $asked bytes")

    /** Queues [work] behind what [held]'s [endpoint] is already doing. */
    private fun onLane(id: Int, held: Held, endpoint: Int, work: (UsbHandle) -> Unit) {
        val key = (System.identityHashCode(held).toLong() shl 16) or (endpoint and 0xffff).toLong()
        val task = {
            held.inUse.read {
                if (held.closed) refuse(id, UsbStatus.NO_DEVICE, "The device is closed") else work(held.handle)
            }
        }
        val lane: Lane
        synchronized(lanes) {
            lane = lanes.getOrPut(key) { Lane() }
            lane.waiting.addLast(guarded(id, task))
            if (lane.running) return
            lane.running = true
        }
        start(id, onRefused = { synchronized(lanes) { lanes.remove(key) } }) {
            while (true) {
                val next = synchronized(lanes) {
                    lane.waiting.removeFirstOrNull() ?: run { lane.running = false; lanes.remove(key); null }
                } ?: break
                next()
            }
        }
    }

    private fun run(id: Int, work: () -> Unit) = start(id, {}, guarded(id, work))

    private fun start(id: Int, onRefused: () -> Unit, work: () -> Unit) {
        try {
            workers.execute(work)
        } catch (_: RejectedExecutionException) {
            onRefused()
            throw UsbFailure(UsbStatus.BUSY, "Too many transfers at once")
        } catch (_: OutOfMemoryError) {
            onRefused()
            throw UsbFailure(UsbStatus.BUSY, "No memory for another transfer")
        }
    }

    /** Turns whatever [work] throws into a reply: an exception on a worker would end the app. */
    private fun guarded(id: Int, work: () -> Unit): () -> Unit = {
        try {
            work()
        } catch (failure: UsbFailure) {
            quietly { refuse(id, failure.status, failure.message) }
        } catch (failure: Exception) {
            quietly { refuse(id, UsbStatus.IO, failure.message) }
        }
    }

    private inline fun quietly(send: () -> Unit) = try { send() } catch (_: IOException) { }

    private fun shut(held: Held) {
        // Before the write side is asked for, and for good: a stream that has not begun yet
        // would otherwise begin after the stop and hold the read side for ever.
        synchronized(held) {
            held.closing = true
            held.handle.stopStream()
        }
        held.inUse.write {
            if (held.closed) return
            held.closed = true
            held.handle.close()
        }
    }

    private var ended = false

    private fun closeAll() {
        val left = synchronized(handles) {
            ended = true
            handles.values.toList().also { handles.clear() }
        }
        left.forEach { runCatching { shut(it) } }
        workers.shutdown()
    }

    private companion object { const val MAX_WORKERS = 12 }
}
