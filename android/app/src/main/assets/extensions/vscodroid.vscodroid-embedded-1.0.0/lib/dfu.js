'use strict';
/**
 * The USB bootloader in the ROM of most STM32s: DFU with ST's extensions (AN3156).
 *
 * Reached by starting the chip with BOOT0 high and its own USB port on the cable, so a
 * board without an ST-LINK is flashed with nothing but that.
 */
const OUT = 0x21;
const IN = 0xa1;
const DNLOAD = 1;
const GETSTATUS = 3;
const CLRSTATUS = 4;
const ABORT = 6;
const STATE = { IDLE: 2, DNBUSY: 4, DNLOAD_IDLE: 5, MANIFEST: 7, UPLOAD_IDLE: 9, ERROR: 10 };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const hex = (n) => `0x${(n >>> 0).toString(16)}`;

const faces = (info) => info.interfaces.filter((f) => f.class === 0xfe && f.subclass === 1 && f.protocol === 2);
const isDfu = (info) => faces(info).length > 0;

/** `@Internal Flash  /0x08000000/04*016Kg,01*064Kg,07*128Kg` as a list of `{address, size}`. */
function parseLayout(name) {
    const [, start, list] = /\/0x([0-9a-f]+)\/([^/]+)/i.exec(name || '') || [];
    if (!start) return null;
    const out = [];
    let address = parseInt(start, 16);
    for (const [, count, size, unit] of list.matchAll(/(\d+)\*(\d+)([ KM])?[a-g]/g)) {
        const bytes = Number(size) * ({ K: 1024, M: 1048576 }[unit] || 1);
        for (let i = 0; i < Number(count); i++) { out.push({ address, size: bytes }); address += bytes; }
    }
    return out.length ? out : null;
}

class Dfu {
    static async open(bridge, info) {
        const face = faces(info).find((f) => /flash/i.test(f.name || '')) || faces(info)[0];
        const device = await bridge.open(info);
        try {
            await device.claim(face.id);
            await device.setAlternate(face.id, face.alt).catch((e) => { if (face.alt) throw e; });
            const self = new Dfu(device, face, parseLayout(face.name));
            await self.start();
            return self;
        } catch (error) {
            await device.close();
            throw error;
        }
    }

    constructor(device, face, layout) {
        this.device = device;
        this.face = face;
        this.layout = layout;
        this.block = 2048;
    }

    async start() {
        // The DFU descriptor, type 0x21, closes the configuration and holds the block size.
        const c = await this.device.controlIn(0, 6, 0x0200, 0, 512).catch(() => Buffer.alloc(0));
        for (let at = 0; at + 9 <= c.length && c[at]; at += c[at]) if (c[at + 1] === 0x21) this.block = c.readUInt16LE(at + 5);
        if (!this.layout) throw new Error('The bootloader does not say how its flash is laid out.');
        let status = await this.status();
        if (status.state === STATE.ERROR) { await this.device.controlOut(OUT, CLRSTATUS, 0, this.face.id); status = await this.status(); }
        if (status.state !== STATE.IDLE) await this.device.controlOut(OUT, ABORT, 0, this.face.id);
    }

    async status() {
        const b = await this.device.controlIn(IN, GETSTATUS, 0, this.face.id, 6, 5000);
        return { status: b[0], wait: b.readUIntLE(1, 3), state: b[4] };
    }

    /** Sends one block and waits the time the bootloader asks for. */
    async download(number, data, doing, timeout = 5000) {
        await this.device.controlOut(OUT, DNLOAD, number, this.face.id, data, timeout);
        let s = await this.status();
        const deadline = Date.now() + timeout + 30000;
        while (s.state === STATE.DNBUSY) {
            if (Date.now() > deadline) throw new Error(`${doing}: the bootloader is still busy.`);
            await sleep(s.wait);
            s = await this.status();
        }
        if (s.status !== 0 || s.state === STATE.ERROR) {
            await this.device.controlOut(OUT, CLRSTATUS, 0, this.face.id).catch(() => {});
            throw new Error(`${doing}: the bootloader refused (status ${s.status}). The chip may be read protected.`);
        }
    }

    addressed(command, address, doing) {
        const data = Buffer.alloc(5);
        data[0] = command;
        data.writeUInt32LE(address, 1);
        return this.download(0, data, doing);
    }

    async write(segments, progress = () => {}) {
        const touched = this.layout.filter((p) => segments.some((s) => s.address < p.address + p.size && s.address + s.data.length > p.address));
        for (const s of segments) {
            const inside = this.layout.reduce((n, p) => n + Math.max(0, Math.min(p.address + p.size, s.address + s.data.length) - Math.max(p.address, s.address)), 0);
            if (inside !== s.data.length) throw new Error(`The firmware writes to ${hex(s.address)}, outside this chip's flash.`);
        }
        for (const [i, page] of touched.entries()) {
            await this.addressed(0x41, page.address, `Erasing ${hex(page.address)}`);
            progress('Erasing', i + 1, touched.length);
        }
        const total = segments.reduce((n, s) => n + s.data.length, 0);
        let done = 0;
        for (const { address, data } of segments) {
            await this.addressed(0x21, address, 'Setting the address');
            for (let at = 0, number = 2; at < data.length; at += this.block, number++) {
                const part = data.subarray(at, at + this.block);
                // AN3156 counts a block's place in lengths of the block itself, so a short last
                // one has to be the first after its own address.
                if (part.length < this.block && at) {
                    await this.addressed(0x21, address + at, 'Setting the address');
                    number = 2;
                }
                await this.download(number, part, `Writing ${hex(address + at)}`);
                done += part.length;
                progress('Writing', done, total);
            }
        }
    }

    /** Leaves the bootloader for the firmware at `address`. */
    async startFirmware(address) {
        await this.addressed(0x21, address, 'Setting the address');
        await this.device.controlOut(OUT, DNLOAD, 0, this.face.id);
        // The chip restarts on this request, so it is often the last thing it hears.
        await this.status().catch(() => {});
    }

    close() { return this.device.close(); }
}

module.exports = { Dfu, isDfu, parseLayout };
