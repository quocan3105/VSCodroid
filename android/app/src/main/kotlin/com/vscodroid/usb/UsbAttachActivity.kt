package com.vscodroid.usb

import android.app.Activity
import android.os.Bundle

/**
 * What Android opens when a known programmer or serial adapter is plugged in.
 *
 * It shows nothing and does nothing. Being the app the person picks for the device is
 * what grants the permission, and "always open" makes that stand, so a board that is
 * unplugged and put back is flashed without another question. The filter is
 * `res/xml/usb_programmers.xml`.
 */
class UsbAttachActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        finish()
    }
}
