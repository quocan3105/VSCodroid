package com.vscodroid.usb

import java.io.DataInputStream
import java.io.EOFException
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.nio.ByteBuffer

/**
 * The wire format between the USB bridge and the tools that flash chips.
 *
 * A request is `u32 length, u32 id, u8 op, payload`, a reply is
 * `u32 length, u32 id, i32 status, payload`, all big endian, with `length`
 * counting everything after itself. A status of zero or more is a success and,
 * for a transfer, the number of bytes moved. The client is
 * `lib/bridge.js` of the bundled embedded extension, and
 * `scripts/test-embedded.js` holds the two to the same numbers.
 */
internal object UsbOp {
    const val HELLO = 0
    const val LIST = 1
    const val OPEN = 2
    const val CLOSE = 3
    const val CLAIM = 4
    const val RELEASE = 5
    const val SET_ALT = 6
    const val CONTROL = 7
    const val BULK = 8
    const val STREAM_START = 9
    const val STREAM_STOP = 10
}

internal object UsbStatus {
    const val OK = 0
    const val IO = -1
    const val TIMEOUT = -2
    const val NO_DEVICE = -3
    const val DENIED = -4
    const val BAD_REQUEST = -5
    const val BUSY = -6
}

/** What [UsbOp.HELLO] answers, so a client can refuse a bridge it does not know. */
internal const val USB_BRIDGE_VERSION = 1

/** The longest frame either side sends. A transfer is at most [MAX_TRANSFER]. */
internal const val MAX_FRAME = 256 * 1024
internal const val MAX_TRANSFER = 128 * 1024

/** The longest one transfer may block, which bounds how long a close can wait for it. */
internal const val MAX_TIMEOUT_MS = 30_000

internal class UsbRequestFrame(val id: Int, val op: Int, val payload: ByteBuffer)

/** Reads the next request, or null when the client hung up between two of them. */
internal fun readRequest(input: DataInputStream): UsbRequestFrame? {
    val length = try { input.readInt() } catch (_: EOFException) { return null }
    if (length < 5 || length > MAX_FRAME) throw IOException("USB bridge frame of $length bytes")
    val body = ByteArray(length)
    input.readFully(body)
    val buffer = ByteBuffer.wrap(body)
    val id = buffer.int
    val op = buffer.get().toInt() and 0xff
    return UsbRequestFrame(id, op, buffer.slice())
}

/** Writes replies whole, one at a time, from whichever thread has one. */
internal class ReplyWriter(private val output: OutputStream) {
    private val lock = Any()

    fun send(id: Int, status: Int, payload: ByteArray = EMPTY, count: Int = payload.size) {
        val frame = ByteBuffer.allocate(12 + count)
        frame.putInt(8 + count).putInt(id).putInt(status).put(payload, 0, count)
        synchronized(lock) {
            output.write(frame.array())
            output.flush()
        }
    }

    private companion object { val EMPTY = ByteArray(0) }
}

internal fun requests(input: InputStream): DataInputStream = DataInputStream(input.buffered(MAX_TRANSFER / 4))
