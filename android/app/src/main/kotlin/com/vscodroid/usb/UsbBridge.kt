package com.vscodroid.usb

import android.content.Context
import android.content.pm.PackageManager
import android.net.LocalServerSocket
import android.net.LocalSocket
import android.net.LocalSocketAddress
import android.os.Process
import android.system.Os
import android.system.OsConstants
import com.vscodroid.util.Environment
import com.vscodroid.util.Logger
import java.io.Closeable
import java.io.File
import java.io.IOException

/**
 * Lets the programs this app runs use the USB port, which is how a chip gets flashed.
 *
 * Android gives an app no `/dev/ttyUSB0` and no `/dev/bus/usb`: a device is reached
 * through [android.hardware.usb.UsbManager], from Java, after the person allows it. The
 * flashing tools are Node programs, so this carries their transfers across on a private
 * socket. Everything that knows a chip lives on their side
 * (`assets/extensions/vscodroid.vscodroid-embedded-*`); this side moves bytes.
 *
 * A socket file in the app's own storage rather than a loopback port, because any app on
 * the device can connect to a port. The peer's uid is checked as well, which costs nothing
 * and does not depend on a directory's mode.
 *
 * Idle, it is one thread waiting in accept.
 */
internal class UsbBridge(private val context: Context) : Closeable {
    private var server: LocalServerSocket? = null
    private var bound: LocalSocket? = null

    @Synchronized
    fun start() {
        if (server != null) return
        if (!context.packageManager.hasSystemFeature(PackageManager.FEATURE_USB_HOST)) {
            Logger.i(TAG, "This device cannot be a USB host")
            return
        }
        try {
            val path = File(Environment.getUsbSocketPath(context))
            path.parentFile?.mkdirs()
            path.delete()
            val socket = LocalSocket()
            socket.bind(LocalSocketAddress(path.absolutePath, LocalSocketAddress.Namespace.FILESYSTEM))
            Os.chmod(path.absolutePath, OWNER_ONLY)
            val listener = LocalServerSocket(socket.fileDescriptor)
            bound = socket
            server = listener
            val backend = AndroidUsbBackend(context.applicationContext)
            Thread(null, { accept(listener, backend) }, "VSCodroid usb bridge", 128 * 1024L).apply {
                isDaemon = true
                start()
            }
        } catch (failure: Exception) {
            // Flashing is lost, the editor is not.
            Logger.w(TAG, "The USB bridge did not start", failure)
            close()
        }
    }

    private fun accept(listener: LocalServerSocket, backend: UsbBackend) {
        while (true) {
            val client = try { listener.accept() } catch (_: IOException) { return }
            val own = try { client.peerCredentials.uid == Process.myUid() } catch (_: IOException) { false }
            if (!own) {
                runCatching { client.close() }
                continue
            }
            try {
                Thread(null, {
                    client.use { UsbSession(it.inputStream, it.outputStream, backend).serve() }
                }, "VSCodroid usb client", 128 * 1024L).apply { isDaemon = true }.start()
            } catch (_: OutOfMemoryError) {
                runCatching { client.close() }
            }
        }
    }

    @Synchronized
    override fun close() {
        // Shut down first: closing alone does not wake the thread waiting in accept.
        server?.let { runCatching { Os.shutdown(it.fileDescriptor, OsConstants.SHUT_RDWR) } }
        runCatching { server?.close() }
        runCatching { bound?.close() }
        server = null
        bound = null
    }

    private companion object {
        const val TAG = "UsbBridge"
        const val OWNER_ONLY = 384 // 0600
    }
}
