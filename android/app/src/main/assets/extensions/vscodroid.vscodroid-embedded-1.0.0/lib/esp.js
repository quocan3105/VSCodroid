'use strict';
/** Flashes ESP32 family chips with Espressif's own esptool-js, over the USB bridge. */
const path = require('path');
const { pathToFileURL } = require('url');
const { SerialPort } = require('./serial');

const load = () => import(pathToFileURL(path.join(__dirname, '..', 'vendor', 'esptool-js', 'esptool.mjs')).href);

class Quiet {
    constructor(log) { this.log = log; this.part = ''; }
    clean() {}
    write(text) { this.part += text; }
    writeLine(text) {
        const line = this.part + text;
        this.part = '';
        // Each block is reported by the progress bar.
        if (!/^(Writing at|debug:)/i.test(line) && line.trim()) this.log(line.trimEnd());
    }
}

/**
 * `files` is `[{address, data}]`. `baud` is what the flashing runs at; the ROM is always
 * met at 115200 first.
 */
async function flashEsp({ bridge, entry, files, baud = 460800, eraseAll = false, flash = {}, log = () => {}, progress = () => {}, chip }) {
    const { ESPLoader, Transport } = await load();
    const port = new SerialPort(bridge, entry);
    const transport = new Transport(port, false);
    const loader = new ESPLoader({ transport, baudrate: baud, romBaudrate: 115200, terminal: new Quiet(log), debugLogging: false });
    try {
        const name = await loader.main('default_reset');
        const plain = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
        if (chip && plain(loader.chip.CHIP_NAME) !== plain(chip)) {
            throw new Error(`The board has an ${loader.chip.CHIP_NAME}, the firmware is for an ${chip}.`);
        }
        const total = files.reduce((n, f) => n + f.data.length, 0);
        const before = files.map((_, i) => files.slice(0, i).reduce((n, f) => n + f.data.length, 0));
        if (files.length) {
            await loader.writeFlash({
                fileArray: files.map((f) => ({ address: f.address, data: new Uint8Array(f.data) })),
                flashMode: flash.mode || 'keep', flashFreq: flash.freq || 'keep', flashSize: flash.size || 'keep',
                eraseAll, compress: true,
                reportProgress: (i, written, size) => progress(before[i] + Math.round((files[i].data.length * written) / (size || 1)), total),
            });
        } else if (eraseAll) await loader.eraseFlash();
        await loader.after('hard_reset');
        return name;
    } finally {
        await transport.disconnect().catch(() => {});
        await port.close().catch(() => {});
    }
}

module.exports = { flashEsp };
