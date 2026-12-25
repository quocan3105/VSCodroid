'use strict';
/** Flashes ESP32 family chips with Espressif's own esptool-js, over the USB bridge. */
const path = require('path');
const { pathToFileURL } = require('url');
const { SerialPort, serialPorts } = require('./serial');

const ESPRESSIF = 0x303a;
const JTAG_SERIAL = 0x1001;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
 * An S3 or C3 on its own USB. The reset into the ROM can take the chip off the bus, and what
 * comes back is another device to Android, so it is done before esptool opens the port. Gives
 * the port to go on with. A sketch with USB of its own
 * (TinyUSB) has other numbers, and restarts into the ROM when it is opened at 1200 baud.
 */
async function intoRom(bridge, entry) {
    const known = new Set(serialPorts(await bridge.list()).map((p) => p.id));
    const usual = entry.info.pid === JTAG_SERIAL;
    const port = new SerialPort(bridge, entry);
    const lines = async (dtr, rts, ms) => { await port.setSignals({ dataTerminalReady: dtr, requestToSend: rts }); await sleep(ms); };
    await port.open({ baudRate: usual ? 115200 : 1200 });
    try {
        await lines(false, false, 100);
        if (usual) {
            await lines(true, false, 100); // the boot pin
            await lines(true, true, 0); // not through (0, 0), which would be an ordinary start
            await lines(false, true, 100); // reset
            await lines(false, false, 0);
        }
    } catch (error) {
        // It may be gone before it has said yes.
        if (error.name !== 'UsbError' && !/closed/.test(error.message)) throw error;
    } finally { await port.close().catch(() => {}); }
    let left = false;
    for (const start = Date.now(); Date.now() - start < 6000; await sleep(100)) {
        const now = serialPorts(await bridge.list());
        const fresh = now.find((p) => !known.has(p.id) && p.info.vid === ESPRESSIF);
        if (fresh) { await sleep(300); return fresh; }
        if (!now.some((p) => p.id === entry.id)) left = true;
        else if (!left && Date.now() - start > 1200) return entry;
    }
    throw new Error('The board did not come back after the reset. Hold BOOT, press RESET, let go of BOOT, and upload again.');
}

/** Until the chip is there again with its program, so that the monitor finds it. A program may have no USB. */
async function comeBack(bridge, entry) {
    await sleep(500);
    for (const end = Date.now() + 4000; Date.now() < end; await sleep(100)) {
        if (serialPorts(await bridge.list()).some((p) => p.info.vid === ESPRESSIF || p.id === entry.id)) return;
    }
}

/**
 * `files` is `[{address, data}]`. `baud` is what the flashing runs at; the ROM is always
 * met at 115200 first.
 */
async function flashEsp({ bridge, entry, files, baud = 460800, eraseAll = false, flash = {}, log = () => {}, progress = () => {}, chip }) {
    const { ESPLoader, Transport } = await load();
    const native = entry.info.vid === ESPRESSIF;
    if (native) {
        log('Restarting the chip into its bootloader');
        entry = await intoRom(bridge, entry);
    }
    const port = new SerialPort(bridge, entry);
    const transport = new Transport(port, false);
    const loader = new ESPLoader({ transport, baudrate: baud, romBaudrate: 115200, terminal: new Quiet(log), debugLogging: false });
    // An S2 or S3 inherits from the ESP32 the question for its revision, and with it the ESP32's
    // registers, which it does not have. The answer is only shown.
    const detect = loader.detectChip.bind(loader);
    loader.detectChip = async (...args) => {
        await detect(...args);
        if (loader.chip.CHIP_NAME !== 'ESP32' && !Object.hasOwn(Object.getPrototypeOf(loader.chip), 'getChipRevision')) loader.chip.getChipRevision = undefined;
    };
    try {
        const name = await loader.main(native ? 'no_reset' : 'default_reset');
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
        // What is written is written, even if the chip leaves the bus before it has said so.
        await loader.after('hard_reset').catch((error) => { if (!native) throw error; });
        return name;
    } finally {
        await transport.disconnect().catch(() => {});
        await port.close().catch(() => {});
        if (native) await comeBack(bridge, entry);
    }
}

module.exports = { flashEsp };
