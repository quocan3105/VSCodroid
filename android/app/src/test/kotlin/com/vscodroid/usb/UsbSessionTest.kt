package com.vscodroid.usb

import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertArrayEquals
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTimeoutPreemptively
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import java.io.DataInputStream
import java.io.DataOutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.ByteBuffer
import java.time.Duration
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

/**
 * One client of the USB bridge, over a real socket and with devices made here.
 *
 * What Android itself does with a transfer is not reachable from a JVM test; what is
 * held here is everything between the socket and that call: the frames, which transfers
 * may overlap, and that nothing is left open behind a client that dies.
 */
class UsbSessionTest {

    private class FakeHandle : UsbHandle {
        val calls = ConcurrentLinkedQueue<String>()
        val closed = CountDownLatch(1)
        val streams = CountDownLatch(1)
        var mayStream = CountDownLatch(0)
        val inData = LinkedBlockingQueue<ByteArray>()
        private val packets = LinkedBlockingQueue<ByteArray>()
        @Volatile var transfersAtClose = -1
        @Volatile var running = 0

        fun arrive(vararg bytes: Int) = packets.put(ByteArray(bytes.size) { bytes[it].toByte() })

        override fun claim(interfaceId: Int): Boolean { calls += "claim $interfaceId"; return interfaceId == 0 }
        override fun release(interfaceId: Int): Boolean = true
        override fun setAlternate(interfaceId: Int, alternate: Int): Boolean = true

        override fun control(
            requestType: Int, request: Int, value: Int, index: Int, data: ByteArray, timeoutMs: Int,
        ): Int {
            calls += "control $requestType $request $value $index ${data.toList()}"
            if (requestType and 0x80 != 0) data.indices.forEach { data[it] = (it + 1).toByte() }
            return data.size
        }

        override fun bulk(endpoint: Int, data: ByteArray, timeoutMs: Int): Int {
            synchronized(this) { running++ }
            try {
                if (endpoint and 0x80 == 0) { calls += "out ${data.toList()}"; return data.size }
                val got = inData.poll(timeoutMs.toLong(), TimeUnit.MILLISECONDS) ?: return UsbStatus.TIMEOUT
                got.copyInto(data)
                return got.size
            } finally {
                synchronized(this) { running-- }
            }
        }

        @Volatile private var stopping = false

        override fun stream(endpoint: Int, sink: (ByteArray, Int) -> Unit): Int {
            streams.countDown()
            mayStream.await()
            while (true) {
                val packet = if (stopping) return UsbStatus.IO else packets.take()
                if (packet.isEmpty()) return UsbStatus.IO
                sink(packet, packet.size)
            }
        }

        override fun stopStream() { stopping = true; packets.put(ByteArray(0)) }
        override fun rearm() { stopping = false; packets.clear() }
        override fun close() { transfersAtClose = running; closed.countDown() }
    }

    private class Reply(val id: Int, val status: Int, val payload: ByteArray)

    private val handle = FakeHandle()
    private var denied = false
    private lateinit var client: Socket
    private lateinit var output: DataOutputStream
    private lateinit var input: DataInputStream
    private lateinit var session: Thread

    @BeforeEach
    fun connect() {
        val backend = object : UsbBackend {
            override fun list() = """[{"name":"/dev/bus/usb/001/002"}]"""
            override fun open(name: String): UsbHandle {
                if (denied) throw UsbFailure(UsbStatus.DENIED, "no")
                assertEquals("probe", name)
                return handle
            }
        }
        ServerSocket(0, 1, InetAddress.getLoopbackAddress()).use { listener ->
            client = Socket(listener.inetAddress, listener.localPort)
            val served = listener.accept()
            session = Thread {
                served.use { UsbSession(it.getInputStream(), it.getOutputStream(), backend).serve() }
            }.apply { start() }
        }
        output = DataOutputStream(client.getOutputStream())
        input = DataInputStream(client.getInputStream())
    }

    @AfterEach
    fun hangUp() = client.close()

    private fun send(id: Int, op: Int, payload: ByteArray = ByteArray(0)) {
        output.writeInt(5 + payload.size); output.writeInt(id); output.writeByte(op); output.write(payload)
        output.flush()
    }

    private fun body(size: Int, fill: ByteBuffer.() -> Unit): ByteArray =
        ByteBuffer.allocate(size).apply(fill).array()

    private fun receive(): Reply {
        val length = input.readInt()
        val id = input.readInt()
        val status = input.readInt()
        return Reply(id, status, ByteArray(length - 8).also(input::readFully))
    }

    private fun open(): Int { send(1, UsbOp.OPEN, "probe".toByteArray()); return receive().status }

    private fun bulkIn(handle: Int, timeout: Int, length: Int) =
        body(13) { putInt(handle).put(0x81.toByte()).putInt(timeout).putInt(length) }

    private fun <T> bounded(work: () -> T): T = assertTimeoutPreemptively(Duration.ofSeconds(10), work)

    @Test
    fun `a client learns the version and the devices`() = bounded {
        send(7, UsbOp.HELLO)
        receive().let { assertEquals(7, it.id); assertEquals(USB_BRIDGE_VERSION, it.status) }
        send(8, UsbOp.LIST)
        assertTrue(receive().payload.decodeToString().contains("/dev/bus/usb/001/002"))
    }

    @Test
    fun `transfers carry their arguments and bytes both ways`() = bounded {
        val h = open()
        send(2, UsbOp.CLAIM, body(8) { putInt(h).putInt(0) })
        assertEquals(UsbStatus.OK, receive().status)
        send(3, UsbOp.CLAIM, body(8) { putInt(h).putInt(9) })
        assertEquals(UsbStatus.IO, receive().status)

        send(4, UsbOp.CONTROL, body(20) {
            putInt(h).put(0x41).put(0x1e).putShort(0xBEEF.toShort()).putShort(2).putInt(100).putInt(2).put(5).put(6)
        })
        assertEquals(2, receive().status)
        assertTrue("control 65 30 48879 2 [5, 6]" in handle.calls)

        send(5, UsbOp.CONTROL, body(18) {
            putInt(h).put(0xC0.toByte()).put(1).putShort(0).putShort(0).putInt(100).putInt(3)
        })
        receive().let { assertEquals(3, it.status); assertArrayEquals(byteArrayOf(1, 2, 3), it.payload) }
    }

    @Test
    fun `a write goes out while a read on the same device is waiting`() = bounded {
        val h = open()
        send(2, UsbOp.BULK, bulkIn(h, 5000, 64))
        send(3, UsbOp.BULK, body(14) { putInt(h).put(2).putInt(1000).putInt(1).put(42) })
        receive().let { assertEquals(3, it.id, "the write waited for the read"); assertEquals(1, it.status) }
        handle.inData.put(byteArrayOf(9, 8))
        receive().let { assertEquals(2, it.id); assertArrayEquals(byteArrayOf(9, 8), it.payload) }
    }

    @Test
    fun `a stream delivers every packet in order until it is stopped`() = bounded {
        val h = open()
        send(2, UsbOp.STREAM_START, body(5) { putInt(h).put(0x81.toByte()) })
        assertEquals(UsbStatus.OK, receive().status)
        repeat(100) { handle.arrive(it, it + 1) }
        repeat(100) { n -> assertArrayEquals(byteArrayOf(n.toByte(), (n + 1).toByte()), receive().payload) }

        send(3, UsbOp.STREAM_START, body(5) { putInt(h).put(0x81.toByte()) })
        assertEquals(UsbStatus.BUSY, receive().status)

        send(4, UsbOp.STREAM_STOP, body(4) { putInt(h) })
        val last = listOf(receive(), receive()).associateBy { it.id }
        assertEquals(UsbStatus.OK, last.getValue(4).status)
        assertEquals(UsbStatus.IO, last.getValue(2).status)
    }

    @Test
    fun `a refusal says why and the session goes on`() = bounded {
        denied = true
        send(1, UsbOp.OPEN, "probe".toByteArray())
        receive().let { assertEquals(UsbStatus.DENIED, it.status); assertEquals("no", it.payload.decodeToString()) }
        send(2, UsbOp.BULK, bulkIn(5, 10, 1))
        assertEquals(UsbStatus.BAD_REQUEST, receive().status)
        send(3, UsbOp.BULK, byteArrayOf(0, 0))
        assertEquals(UsbStatus.BAD_REQUEST, receive().status)
        send(4, 99)
        assertEquals(UsbStatus.BAD_REQUEST, receive().status)
        send(5, UsbOp.HELLO)
        assertEquals(USB_BRIDGE_VERSION, receive().status)
    }

    @Test
    fun `a device is not closed under a transfer that is still running`() = bounded {
        val h = open()
        send(2, UsbOp.BULK, bulkIn(h, 400, 64))
        while (handle.running == 0) Thread.sleep(1)
        send(3, UsbOp.CLOSE, body(4) { putInt(h) })
        assertEquals(setOf(2, 3), setOf(receive().id, receive().id))
        assertEquals(0, handle.transfersAtClose)
    }

    @Test
    fun `a client that dies leaves nothing open`() = bounded {
        val h = open()
        send(2, UsbOp.STREAM_START, body(5) { putInt(h).put(0x81.toByte()) })
        receive()
        client.close()
        assertTrue(handle.closed.await(5, TimeUnit.SECONDS), "the device stayed open")
        session.join(5000)
        assertTrue(!session.isAlive)
    }

    @Test
    fun `a stream that is stopped before it began does not begin, and the next one does`() = bounded {
        handle.mayStream = CountDownLatch(1)
        val h = open()
        send(2, UsbOp.STREAM_START, body(5) { putInt(h).put(0x81.toByte()) })
        receive()
        handle.streams.await()
        send(3, UsbOp.STREAM_STOP, body(4) { putInt(h) })
        assertEquals(3, receive().id)
        handle.mayStream.countDown()
        receive().let { assertEquals(2, it.id); assertEquals(UsbStatus.IO, it.status) }
        // Given up only once the lane has finished with the first one.
        var status: Int
        do { send(4, UsbOp.STREAM_START, body(5) { putInt(h).put(0x81.toByte()) }); status = receive().status }
        while (status == UsbStatus.BUSY)
        assertEquals(UsbStatus.OK, status)
        handle.arrive(3)
        assertArrayEquals(byteArrayOf(3), receive().payload)
    }

    @Test
    fun `a frame of an impossible length ends the session`() = bounded {
        output.writeInt(MAX_FRAME + 1); output.flush()
        assertEquals(-1, client.getInputStream().read())
    }
}
