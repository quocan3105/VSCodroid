'use strict';
/**
 * USB serial ports without /dev/ttyUSB: CDC ACM, CP210x, CH34x and FTDI.
 *
 * Android has no serial API, and an app may not open the kernel's tty, so the few
 * control requests each chip wants are sent from here.
 */
const { UsbError, STATUS } = require('./bridge');

const VENDOR_OUT = 0x40;
const IFACE_VENDOR_OUT = 0x41;
const CLASS_IFACE_OUT = 0x21;
const PARITY = { none: 0, odd: 1, even: 2 };
const bulk = (face, dir) => face.endpoints.find((e) => e.type === 2 && (e.address & 0x80) === dir);
const dataFace = (info, cls) => info.interfaces.find((f) => (cls === undefined || f.class === cls) && bulk(f, 0x80) && bulk(f, 0));
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const clean = (packet) => packet;

/** The USB class for modems, which STM32 virtual ports, ST-LINK, CH9102, CH343 and Espressif's own port follow. */
const cdc = {
    label: 'CDC',
    ports(info) {
        return info.interfaces.filter((f) => f.class === 2 && f.subclass === 2 && f.alt === 0).map((control) => {
            const data = info.interfaces.find((f) => f.class === 10 && f.id > control.id && bulk(f, 0x80) && bulk(f, 0));
            return data && { control: control.id, face: data };
        }).filter(Boolean);
    },
    async open(d, port) { await d.claim(port.control); await d.claim(port.face.id); },
    async configure(d, port, o) {
        const line = Buffer.concat([u32(o.baudRate), Buffer.from([o.stopBits === 2 ? 2 : 0, PARITY[o.parity], o.dataBits])]);
        await d.controlOut(CLASS_IFACE_OUT, 0x20, 0, port.control, line);
    },
    async signals(d, port, s) {
        await d.controlOut(CLASS_IFACE_OUT, 0x22, (s.dtr ? 1 : 0) | (s.rts ? 2 : 0), port.control);
    },
    clean,
};

const cp210x = {
    label: 'CP210x',
    ports: (info) => info.interfaces.filter((f) => bulk(f, 0x80) && bulk(f, 0)).map((face) => ({ face })),
    async open(d, port) {
        await d.claim(port.face.id);
        await d.controlOut(IFACE_VENDOR_OUT, 0x00, 1, port.face.id); // IFC_ENABLE
    },
    async configure(d, port, o) {
        await d.controlOut(IFACE_VENDOR_OUT, 0x1e, 0, port.face.id, u32(o.baudRate));
        await d.controlOut(IFACE_VENDOR_OUT, 0x03, (o.dataBits << 8) | (PARITY[o.parity] << 4) | (o.stopBits === 2 ? 2 : 0), port.face.id);
    },
    async signals(d, port, s) {
        // The high byte says which lines to change: both, always.
        await d.controlOut(IFACE_VENDOR_OUT, 0x07, 0x0300 | (s.dtr ? 1 : 0) | (s.rts ? 2 : 0), port.face.id);
    },
    async shut(d, port) { await d.controlOut(IFACE_VENDOR_OUT, 0x00, 0, port.face.id); },
    clean,
};

const ch34x = {
    label: 'CH34x',
    ports: (info) => [dataFace(info, 0xff)].filter(Boolean).map((face) => ({ face })),
    async open(d, port) {
        await d.claim(port.face.id);
        port.version = (await d.controlIn(VENDOR_OUT, 0x5f, 0, 0, 2))[0];
        await d.controlOut(VENDOR_OUT, 0xa1, 0, 0);
    },
    async configure(d, port, o) {
        // The divisor against the chip's 48 MHz clock, as the Linux driver of the CH341 works it out.
        let factor = Math.floor(1532620800 / o.baudRate);
        let divisor = 3;
        while (factor > 0xfff0 && divisor > 0) { factor >>= 3; divisor--; }
        if (factor > 0xfff0 || factor < 1) throw new Error(`The CH34x cannot run at ${o.baudRate} baud`);
        factor = 0x10000 - factor;
        // The formula lands beside this one rate, and it is the one people flash at.
        if (o.baudRate === 921600) { factor = 0xf300; divisor = 7; }
        // Without bit 7 the chip holds an answer back until 32 bytes of it are there.
        if (port.version > 0x27) divisor |= 0x80;
        await d.controlOut(VENDOR_OUT, 0x9a, 0x1312, (factor & 0xff00) | divisor);
        await d.controlOut(VENDOR_OUT, 0x9a, 0x0f2c, factor & 0xff);
        const lcr = 0xc0 | (o.dataBits - 5) | (o.stopBits === 2 ? 0x04 : 0) | { none: 0, odd: 0x08, even: 0x18 }[o.parity];
        await d.controlOut(VENDOR_OUT, 0x9a, 0x2518, lcr);
    },
    async signals(d, port, s) {
        await d.controlOut(VENDOR_OUT, 0xa4, ~((s.dtr ? 0x20 : 0) | (s.rts ? 0x40 : 0)) & 0xffff, 0);
    },
    clean,
};

/** The FTDI divisor: 14 bits of whole part, and an eighth's index in the bits above. */
function ftdiDivisor(baud, highSpeed) {
    const fast = highSpeed && baud >= 1200;
    const clock = fast ? 12000000 : 3000000;
    if (baud > clock) throw new Error(`The FTDI chip cannot run at ${baud} baud`);
    let eighths = Math.round((clock * 8) / baud);
    // Between one and two only one and a half exists.
    if (eighths < 16) eighths = eighths >= 14 ? 16 : eighths >= 10 ? 12 : 8;
    let divisor = (eighths >> 3) | ([0, 3, 2, 4, 1, 5, 6, 7][eighths & 7] << 14);
    if (eighths === 8) divisor = 0;
    if (eighths === 12) divisor = 1;
    return fast ? divisor | 0x20000 : divisor;
}

const ftdi = {
    label: 'FTDI',
    ports: (info) => info.interfaces.filter((f) => bulk(f, 0x80) && bulk(f, 0)).map((face) => ({ face, number: face.id + 1 })),
    async open(d, port) {
        await d.claim(port.face.id);
        await d.controlOut(VENDOR_OUT, 0x00, 0, port.number);
        await d.controlOut(VENDOR_OUT, 0x09, 2, port.number); // 2 ms latency, for the many short answers of a flash tool
    },
    async configure(d, port, o) {
        const highSpeed = bulk(port.face, 0x80).packet === 512;
        const several = highSpeed || d.info.interfaces.length > 1;
        const divisor = ftdiDivisor(o.baudRate, highSpeed);
        const high = divisor >>> 16;
        await d.controlOut(VENDOR_OUT, 0x03, divisor & 0xffff, several ? (high << 8) | port.number : high);
        await d.controlOut(VENDOR_OUT, 0x04, o.dataBits | (PARITY[o.parity] << 8) | ((o.stopBits === 2 ? 2 : 0) << 11), port.number);
    },
    async signals(d, port, s) {
        await d.controlOut(VENDOR_OUT, 0x01, 0x0300 | (s.dtr ? 1 : 0) | (s.rts ? 2 : 0), port.number);
    },
    // Every packet opens with two bytes of modem status.
    clean: (packet) => packet.subarray(2),
};

function driverFor(info) {
    if (info.vid === 0x10c4 && dataFace(info, 0xff)) return cp210x;
    if (info.vid === 0x0403) return ftdi;
    if (cdc.ports(info).length) return cdc;
    if (info.vid === 0x1a86) return ch34x;
    return null;
}

/** The serial ports of the devices in `list`, an ST-LINK's own included. */
function serialPorts(list) {
    return list.flatMap((info) => {
        const driver = driverFor(info);
        if (!driver) return [];
        return driver.ports(info).map((port, index, all) => ({
            info, driver, port, id: all.length > 1 ? `${info.name}#${index}` : info.name,
            label: `${info.product || driver.label} (${driver.label})`,
        }));
    });
}

class SerialPort {
    constructor(bridge, entry) {
        this.bridge = bridge;
        this.entry = entry;
        this.device = null;
        this.lines = { dtr: false, rts: false };
        this.options = null;
        this.listeners = new Set();
        this.onLost = null;
        this.web = null;
        this.order = Promise.resolve();
    }

    async open(options = {}) {
        if (this.device) throw new Error('The serial port is already open');
        const { driver, port, info } = this.entry;
        this.options = { baudRate: 115200, dataBits: 8, stopBits: 1, parity: 'none' };
        for (const key of Object.keys(this.options)) if (options[key] !== undefined) this.options[key] = options[key];
        const device = await this.bridge.open(info);
        try {
            await driver.open(device, port);
            await driver.configure(device, port, this.options);
            this.device = device;
            this.stop = await device.stream(bulk(port.face, 0x80).address, (packet) => {
                const data = driver.clean(packet);
                if (data.length) for (const listener of this.listeners) listener(data);
            }, (error) => { if (this.onLost) this.onLost(error); if (this.web) this.web.fail(error); });
        } catch (error) {
            this.device = null;
            await device.close();
            throw error;
        }
        // esptool-js reads the port through the streams of the Web Serial API.
        this.web = webStreams(this);
        this.readable = this.web.readable;
        this.writable = this.web.writable;
    }

    /** One control request at a time: a chip's answers to two that cross are not in order. */
    inOrder(work) {
        const next = this.order.then(() => {
            if (!this.device) throw new UsbError(STATUS.NO_DEVICE, 'the serial port is closed');
            return work();
        });
        this.order = next.catch(() => {});
        return next;
    }

    configure(options) {
        return this.inOrder(async () => {
            const next = { ...this.options, ...options };
            await this.entry.driver.configure(this.device, this.entry.port, next);
            this.options = next;
        });
    }

    setBaudRate(baudRate) { return this.configure({ baudRate }); }

    setSignals(signals) {
        return this.inOrder(async () => {
            const { dataTerminalReady: dtr, requestToSend: rts } = signals;
            if (dtr !== undefined) this.lines.dtr = dtr;
            if (rts !== undefined) this.lines.rts = rts;
            if (dtr !== undefined || rts !== undefined) await this.entry.driver.signals(this.device, this.entry.port, this.lines);
        });
    }

    getInfo() { return { usbVendorId: this.entry.info.vid, usbProductId: this.entry.info.pid }; }

    async write(data) {
        if (!this.device) throw new UsbError(STATUS.NO_DEVICE, 'the serial port is closed');
        await this.device.bulkOut(bulk(this.entry.port.face, 0).address, Buffer.from(data), 5000);
    }

    async close() {
        const { device } = this;
        if (!device) return;
        await this.order;
        this.device = null;
        await this.stop();
        if (this.entry.driver.shut) await this.entry.driver.shut(device, this.entry.port).catch(() => {});
        await device.close();
        this.web = null;
        this.readable = null;
        this.writable = null;
    }
}

function webStreams(port) {
    let listener;
    let sink;
    return {
        readable: new ReadableStream({
            start(controller) {
                sink = controller;
                listener = (data) => controller.enqueue(new Uint8Array(data));
                port.listeners.add(listener);
            },
            cancel() { port.listeners.delete(listener); },
        }, { highWaterMark: Infinity }),
        writable: new WritableStream({ write: (chunk) => port.write(chunk) }),
        fail(error) { try { sink.error(error); } catch { /* already closed */ } },
    };
}

/** Reads a port the way a request and answer protocol wants to: so many bytes, by a deadline. */
class ByteReader {
    constructor(port) {
        this.port = port;
        this.data = Buffer.alloc(0);
        this.wake = null;
        this.lost = null;
        this.listener = (chunk) => { this.data = Buffer.concat([this.data, chunk]); if (this.wake) this.wake(); };
        port.listeners.add(this.listener);
        port.onLost = (error) => { this.lost = error; if (this.wake) this.wake(); };
    }

    /** `length` bytes, or null when they do not come within `timeout` ms. */
    async read(length, timeout) {
        const deadline = Date.now() + timeout;
        while (this.data.length < length) {
            if (this.lost) throw this.lost;
            const left = deadline - Date.now();
            if (left <= 0) return null;
            await new Promise((resolve) => {
                const timer = setTimeout(resolve, left);
                this.wake = () => { clearTimeout(timer); resolve(); };
            });
            this.wake = null;
        }
        const out = this.data.subarray(0, length);
        this.data = this.data.subarray(length);
        return out;
    }

    clear() { this.data = Buffer.alloc(0); }
    stop() { this.port.listeners.delete(this.listener); }
}

module.exports = { serialPorts, SerialPort, ByteReader, ftdiDivisor };
