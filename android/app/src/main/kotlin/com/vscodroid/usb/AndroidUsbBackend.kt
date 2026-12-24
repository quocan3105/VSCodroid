package com.vscodroid.usb

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.hardware.usb.UsbConstants
import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbDeviceConnection
import android.hardware.usb.UsbEndpoint
import android.hardware.usb.UsbInterface
import android.hardware.usb.UsbManager
import android.hardware.usb.UsbRequest
import androidx.core.app.PendingIntentCompat
import androidx.core.content.ContextCompat
import com.vscodroid.util.Logger
import org.json.JSONArray
import org.json.JSONObject
import java.nio.ByteBuffer
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

private const val TAG = "UsbBridge"

/** How long the permission question may stand before the tool that asked is told no. */
private const val PERMISSION_WAIT_SECONDS = 60L

/** Reads kept queued while a serial port is streamed: 32 packets ride out a pause of the reader. */
private const val STREAM_REQUESTS = 32

/** The USB devices Android lets this app use. */
internal class AndroidUsbBackend(private val context: Context) : UsbBackend {
    private val manager = context.getSystemService(UsbManager::class.java)
    private val asking = Any()

    override fun list(): String {
        val devices = JSONArray()
        manager.deviceList.values.sortedBy { it.deviceName }.forEach { devices.put(describe(it)) }
        return devices.toString()
    }

    private fun describe(device: UsbDevice): JSONObject {
        val allowed = manager.hasPermission(device)
        val interfaces = JSONArray()
        for (i in 0 until device.interfaceCount) {
            val face = device.getInterface(i)
            val endpoints = JSONArray()
            for (e in 0 until face.endpointCount) {
                val endpoint = face.getEndpoint(e)
                endpoints.put(
                    JSONObject().put("address", endpoint.address).put("type", endpoint.type)
                        .put("packet", endpoint.maxPacketSize)
                )
            }
            interfaces.put(
                JSONObject().put("id", face.id).put("alt", face.alternateSetting).put("name", face.name)
                    .put("class", face.interfaceClass).put("subclass", face.interfaceSubclass)
                    .put("protocol", face.interfaceProtocol).put("endpoints", endpoints)
            )
        }
        // The serial number is refused with a SecurityException until the person allows the device.
        val serial = if (allowed) runCatching { device.serialNumber }.getOrNull() else null
        return JSONObject().put("name", device.deviceName).put("vid", device.vendorId)
            .put("pid", device.productId).put("version", device.version)
            .put("manufacturer", device.manufacturerName).put("product", device.productName)
            .put("serial", serial).put("allowed", allowed).put("interfaces", interfaces)
    }

    override fun open(name: String): UsbHandle {
        val device = manager.deviceList[name]
            ?: throw UsbFailure(UsbStatus.NO_DEVICE, "The device is no longer attached")
        if (!manager.hasPermission(device) && !ask(device)) {
            throw UsbFailure(UsbStatus.DENIED, "Permission for the USB device was not given")
        }
        val connection = manager.openDevice(device)
            ?: throw UsbFailure(UsbStatus.IO, "Android could not open the device")
        return AndroidUsbHandle(device, connection)
    }

    /** Puts Android's own question to the person and waits for the answer. One at a time. */
    private fun ask(device: UsbDevice): Boolean = synchronized(asking) {
        if (manager.hasPermission(device)) return true
        val answered = CountDownLatch(1)
        val action = "${context.packageName}.USB_PERMISSION"
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(context: Context, intent: Intent) = answered.countDown()
        }
        ContextCompat.registerReceiver(
            context, receiver, IntentFilter(action), ContextCompat.RECEIVER_NOT_EXPORTED,
        )
        try {
            // Mutable, because the system writes the answer into it; explicit, as Android 14 requires then.
            val reply = PendingIntentCompat.getBroadcast(
                context, 0, Intent(action).setPackage(context.packageName),
                PendingIntent.FLAG_UPDATE_CURRENT, true,
            )
            manager.requestPermission(device, reply)
            answered.await(PERMISSION_WAIT_SECONDS, TimeUnit.SECONDS)
        } finally {
            context.unregisterReceiver(receiver)
        }
        // Read back rather than taken from the broadcast, which any holder of the intent could fill in.
        manager.hasPermission(device)
    }
}

private class AndroidUsbHandle(
    private val device: UsbDevice,
    private val connection: UsbDeviceConnection,
) : UsbHandle {
    private val claimed = HashMap<Int, UsbInterface>()
    private val streamLock = Any()
    private var streaming: List<UsbRequest>? = null
    @Volatile private var stopping = false

    private fun faces(id: Int): List<UsbInterface> =
        (0 until device.interfaceCount).map(device::getInterface).filter { it.id == id }

    override fun claim(interfaceId: Int): Boolean {
        val face = faces(interfaceId).firstOrNull() ?: return false
        // Forced, so a serial driver of the kernel's own gives the port up.
        if (!connection.claimInterface(face, true)) return false
        synchronized(claimed) { claimed[interfaceId] = face }
        return true
    }

    override fun release(interfaceId: Int): Boolean {
        val face = synchronized(claimed) { claimed.remove(interfaceId) } ?: return false
        return connection.releaseInterface(face)
    }

    override fun setAlternate(interfaceId: Int, alternate: Int): Boolean {
        val face = faces(interfaceId).firstOrNull { it.alternateSetting == alternate } ?: return false
        if (!connection.setInterface(face)) return false
        synchronized(claimed) { claimed[interfaceId] = face }
        return true
    }

    private fun endpoint(address: Int): UsbEndpoint = synchronized(claimed) {
        claimed.values.firstNotNullOfOrNull { face ->
            (0 until face.endpointCount).map(face::getEndpoint).firstOrNull { it.address == address }
        }
    } ?: throw UsbFailure(UsbStatus.BAD_REQUEST, "No claimed endpoint 0x${address.toString(16)}")

    override fun control(
        requestType: Int, request: Int, value: Int, index: Int, data: ByteArray, timeoutMs: Int,
    ): Int = timed(timeoutMs) {
        connection.controlTransfer(requestType, request, value, index, data, data.size, timeoutMs)
    }

    override fun bulk(endpoint: Int, data: ByteArray, timeoutMs: Int): Int {
        val pipe = endpoint(endpoint)
        return timed(timeoutMs) { connection.bulkTransfer(pipe, data, data.size, timeoutMs) }
    }

    /** Android answers -1 for every failure; one that took the whole timeout was the timeout. */
    private inline fun timed(timeoutMs: Int, transfer: () -> Int): Int {
        val start = System.nanoTime()
        val moved = transfer()
        if (moved >= 0) return moved
        val took = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start)
        return if (took >= timeoutMs - 1) UsbStatus.TIMEOUT else UsbStatus.IO
    }

    /**
     * A serial port, read through queued requests of one packet each.
     *
     * Not `bulkTransfer` with a timeout: the kernel drops what a timed out read had
     * already received, which at high baud rates loses bytes in the middle of a boot log
     * or a flash reply. One packet each, because a USB serial chip ends a burst that is an
     * exact multiple of the packet size without a short packet, and a longer request would
     * hold those bytes back until the chip had something more to say.
     */
    override fun stream(endpoint: Int, sink: (ByteArray, Int) -> Unit): Int {
        val pipe = endpoint(endpoint)
        if (pipe.type != UsbConstants.USB_ENDPOINT_XFER_BULK && pipe.type != UsbConstants.USB_ENDPOINT_XFER_INT) {
            throw UsbFailure(UsbStatus.BAD_REQUEST, "Not a bulk or interrupt endpoint")
        }
        val size = pipe.maxPacketSize
        val requests = List(STREAM_REQUESTS) { UsbRequest() }
        val scratch = ByteArray(size)
        var queued = 0
        try {
            for (request in requests) {
                if (!request.initialize(connection, pipe)) return UsbStatus.IO
                val buffer = ByteBuffer.allocateDirect(size)
                request.clientData = buffer
                if (!request.queue(buffer)) return UsbStatus.IO
                queued++
            }
            synchronized(streamLock) {
                streaming = requests
                if (stopping) requests.forEach { it.cancel() }
            }
            var end = UsbStatus.OK
            while (queued > 0) {
                val done = connection.requestWait() ?: return UsbStatus.NO_DEVICE
                queued--
                val buffer = done.clientData as? ByteBuffer ?: continue
                val count = buffer.position()
                if (count > 0 && end == UsbStatus.OK) {
                    buffer.flip()
                    buffer.get(scratch, 0, count)
                    try {
                        sink(scratch, count)
                    } catch (_: java.io.IOException) {
                        // The client is gone. The rest are cancelled and waited for, so that
                        // none is still in the kernel's hands when the connection closes.
                        end = UsbStatus.IO
                        stopStream()
                    }
                }
                if (stopping) continue
                buffer.clear()
                if (done.queue(buffer)) queued++ else { end = UsbStatus.NO_DEVICE; stopStream() }
            }
            return if (end != UsbStatus.OK) end else UsbStatus.IO
        } finally {
            synchronized(streamLock) { streaming = null }
            requests.forEach { runCatching { it.close() } }
        }
    }

    // The same lock as the end of [stream], so a request is never cancelled after its close.
    override fun stopStream() = synchronized(streamLock) {
        stopping = true
        streaming?.forEach { runCatching { it.cancel() } } ?: Unit
    }

    override fun rearm() { stopping = false }

    override fun close() {
        synchronized(claimed) {
            claimed.values.forEach { runCatching { connection.releaseInterface(it) } }
            claimed.clear()
        }
        connection.close()
        Logger.i(TAG, "Closed ${device.deviceName}")
    }
}
