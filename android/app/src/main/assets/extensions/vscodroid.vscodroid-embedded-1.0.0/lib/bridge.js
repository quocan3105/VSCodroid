'use strict';
/**
 * The client of com.vscodroid.usb.UsbBridge: USB transfers over a private socket.
 *
 * Request: u32 length, u32 id, u8 op, payload. Reply: u32 length, u32 id, i32 status,
 * payload. Big endian, `length` counting everything after itself. The numbers are the
 * ones in UsbFrames.kt.
 */
const net = require('net');

const VERSION = 1;
const OP = {
    HELLO: 0, LIST: 1, OPEN: 2, CLOSE: 3, CLAIM: 4, RELEASE: 5, SET_ALT: 6,
    CONTROL: 7, BULK: 8, STREAM_START: 9, STREAM_STOP: 10,
};
const STATUS = { IO: -1, TIMEOUT: -2, NO_DEVICE: -3, DENIED: -4, BAD_REQUEST: -5, BUSY: -6 };
const REASONS = {
    [STATUS.IO]: 'the USB transfer failed',
    [STATUS.TIMEOUT]: 'the device did not answer in time',
    [STATUS.NO_DEVICE]: 'the device was unplugged',
    [STATUS.DENIED]: 'permission for the USB device was not given',
    [STATUS.BAD_REQUEST]: 'the USB bridge refused the request',
    [STATUS.BUSY]: 'the USB bridge is busy',
};
const CHUNK = 16 * 1024;

class UsbError extends Error {
    constructor(status, detail, doing) {
        const why = detail || REASONS[status] || `USB error ${status}`;
        super(doing ? `${doing}: ${why}` : why);
        this.name = 'UsbError';
        this.status = status;
    }
}

function socketPath() {
    const path = process.env.VSCODROID_USB_SOCKET;
    if (!path) throw new Error('This version of VSCodroid has no USB bridge (VSCODROID_USB_SOCKET is not set).');
    return path;
}

class Bridge {
    static async connect(path = socketPath()) {
        const socket = net.createConnection(path);
        await new Promise((resolve, reject) => {
            socket.once('connect', resolve);
            socket.once('error', (e) => reject(new Error(`The USB bridge is not running (${e.code || e.message}). Restart VSCodroid.`)));
        });
        const bridge = new Bridge(socket);
        const { status } = await bridge.request(OP.HELLO);
        if (status !== VERSION) {
            bridge.close();
            throw new Error(`The USB bridge speaks version ${status}, this tool ${VERSION}.`);
        }
        return bridge;
    }

    constructor(socket) {
        this.socket = socket;
        this.nextId = 1;
        this.waiting = new Map();
        this.streams = new Map();
        this.parts = [];
        this.have = 0;
        socket.on('data', (chunk) => this.received(chunk));
        socket.on('error', () => {});
        socket.on('close', () => this.ended());
    }

    received(chunk) {
        this.parts.push(chunk);
        this.have += chunk.length;
        if (this.have < 4) return;
        let data = this.parts.length === 1 ? this.parts[0] : Buffer.concat(this.parts);
        while (data.length >= 4) {
            const length = data.readUInt32BE(0);
            if (data.length < 4 + length) break;
            const frame = data.subarray(4, 4 + length);
            data = data.subarray(4 + length);
            this.reply(frame.readUInt32BE(0), frame.readInt32BE(4), frame.subarray(8));
        }
        this.parts = data.length ? [data] : [];
        this.have = data.length;
    }

    reply(id, status, payload) {
        const stream = this.streams.get(id);
        if (stream && stream.started) {
            if (status >= 0) stream.onData(payload);
            else { this.streams.delete(id); stream.onEnd(status); }
            return;
        }
        const waiter = this.waiting.get(id);
        if (!waiter) return;
        this.waiting.delete(id);
        if (stream) { if (status >= 0) stream.started = true; else this.streams.delete(id); }
        waiter({ status, payload });
    }

    ended() {
        for (const waiter of this.waiting.values()) waiter({ status: STATUS.NO_DEVICE, payload: Buffer.from('the USB bridge closed') });
        this.waiting.clear();
        const streams = [...this.streams.values()];
        this.streams.clear();
        for (const stream of streams) if (stream.started) stream.onEnd(STATUS.NO_DEVICE);
    }

    request(op, payload = Buffer.alloc(0), stream) {
        const id = this.nextId++;
        const head = Buffer.alloc(9);
        head.writeUInt32BE(5 + payload.length, 0);
        head.writeUInt32BE(id, 4);
        head[8] = op;
        return new Promise((resolve) => {
            if (this.socket.destroyed) {
                resolve({ status: STATUS.NO_DEVICE, payload: Buffer.from('the USB bridge closed') });
                return;
            }
            this.waiting.set(id, resolve);
            if (stream) this.streams.set(id, stream);
            this.socket.write(Buffer.concat([head, payload]));
        });
    }

    async ask(doing, op, payload, stream) {
        const { status, payload: body } = await this.request(op, payload, stream);
        if (status < 0) throw new UsbError(status, body.toString(), doing);
        return { status, body };
    }

    async list() {
        return JSON.parse((await this.ask('Listing USB devices', OP.LIST)).body.toString());
    }

    async open(info) {
        const { status } = await this.ask('Opening the USB device', OP.OPEN, Buffer.from(info.name));
        return new Device(this, status, info);
    }

    close() { this.socket.destroy(); }
}

const numbers = (...words) => {
    const b = Buffer.alloc(words.length * 4);
    words.forEach((w, i) => b.writeInt32BE(w, i * 4));
    return b;
};

class Device {
    constructor(bridge, handle, info) {
        this.bridge = bridge;
        this.handle = handle;
        this.info = info;
    }

    claim(id) { return this.bridge.ask(`Claiming USB interface ${id}`, OP.CLAIM, numbers(this.handle, id)); }
    release(id) { return this.bridge.request(OP.RELEASE, numbers(this.handle, id)); }
    setAlternate(id, alt) { return this.bridge.ask('Selecting the USB setting', OP.SET_ALT, numbers(this.handle, id, alt)); }

    async control(type, request, value, index, data, timeout) {
        const inbound = (type & 0x80) !== 0;
        const length = inbound ? data : data.length;
        const head = Buffer.alloc(18);
        head.writeInt32BE(this.handle, 0);
        head[4] = type;
        head[5] = request;
        head.writeUInt16BE(value, 6);
        head.writeUInt16BE(index, 8);
        head.writeInt32BE(timeout, 10);
        head.writeInt32BE(length, 14);
        const { status, body } = await this.bridge.ask(`USB control request 0x${request.toString(16)}`, OP.CONTROL,
            inbound ? head : Buffer.concat([head, Buffer.from(data)]));
        return inbound ? body : status;
    }

    controlIn(type, request, value, index, length, timeout = 1000) {
        return this.control(type | 0x80, request, value, index, length, timeout);
    }

    controlOut(type, request, value, index, data = Buffer.alloc(0), timeout = 1000) {
        return this.control(type, request, value, index, data, timeout);
    }

    bulkHead(endpoint, timeout, length) {
        const head = Buffer.alloc(13);
        head.writeInt32BE(this.handle, 0);
        head[4] = endpoint;
        head.writeInt32BE(timeout, 5);
        head.writeInt32BE(length, 9);
        return head;
    }

    async bulkIn(endpoint, length, timeout = 1000) {
        const { body } = await this.bridge.ask('USB read', OP.BULK, this.bulkHead(endpoint, timeout, length));
        return body;
    }

    async bulkOut(endpoint, data, timeout = 1000) {
        for (let at = 0; at < data.length;) {
            const part = Buffer.from(data.subarray(at, at + CHUNK));
            const { status } = await this.bridge.ask('USB write', OP.BULK,
                Buffer.concat([this.bulkHead(endpoint, timeout, part.length), part]));
            if (status === 0) throw new UsbError(STATUS.IO, 'the device took no data', 'USB write');
            at += status;
        }
    }

    /** Calls `onData` for every packet until the returned function is called, or `onEnd` when the device goes. */
    async stream(endpoint, onData, onEnd = () => {}) {
        const head = Buffer.alloc(5);
        head.writeInt32BE(this.handle, 0);
        head[4] = endpoint;
        let ended;
        const over = new Promise((resolve) => { ended = resolve; });
        let stopped = false;
        const stream = { started: false, onData: (d) => { if (!stopped) onData(d); }, onEnd: (s) => { ended(); if (!stopped) onEnd(new UsbError(s)); } };
        await this.bridge.ask('Reading from the USB device', OP.STREAM_START, head, stream);
        return async () => {
            if (stopped) return;
            stopped = true;
            await this.bridge.request(OP.STREAM_STOP, numbers(this.handle));
            await over;
        };
    }

    close() { return this.bridge.request(OP.CLOSE, numbers(this.handle)); }
}

module.exports = { Bridge, UsbError, STATUS, OP, VERSION, socketPath };
