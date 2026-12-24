'use strict';
/**
 * An ST-LINK/V2, V2-1 or V3 driven over SWD: memory, core registers and reset.
 *
 * Only commands the V2 firmware has had since J15 are needed, because the cheap clones
 * most boards are flashed with carry old ones. The core's registers are reached through
 * its debug registers in memory rather than with the probe's own commands, which leaves
 * one path to get right.
 */
const VID = 0x0483;
/** Product id: name, OUT and IN endpoint of the debug interface. */
const PROBES = {
    0x3748: ['ST-LINK/V2', 0x02, 0x81],
    0x374a: ['ST-LINK/V2-1', 0x01, 0x81],
    0x374b: ['ST-LINK/V2-1', 0x01, 0x81],
    0x3752: ['ST-LINK/V2-1', 0x01, 0x81],
    0x374e: ['STLINK-V3', 0x01, 0x81],
    0x374f: ['STLINK-V3', 0x01, 0x81],
    0x3753: ['STLINK-V3', 0x01, 0x81],
    0x3754: ['STLINK-V3', 0x01, 0x81],
    0x3755: ['STLINK-V3', 0x01, 0x81],
    0x3757: ['STLINK-V3', 0x01, 0x81],
};
const DEBUG = 0xf2;
const OK = 0x80;
const WAITS = new Set([0x10, 0x14]);
const FAULTS = {
    0x01: 'the probe reports an unknown error', 0x05: 'no chip answers', 0x09: 'no chip answers',
    0x0a: 'unaligned access', 0x11: 'memory access refused', 0x12: 'memory access failed',
    0x13: 'bad parity on the wire', 0x15: 'debug port fault', 0x16: 'no answer on SWDIO',
    0x17: 'bad parity on the wire', 0x18: 'memory access refused', 0x19: 'memory access refused',
    0x1d: 'the chip has no such access port',
};
/** SWD clock in kHz and the divisor a V2 takes for it, fastest first. */
const V2_CLOCKS = [[4000, 0], [1800, 1], [1200, 2], [950, 3], [480, 7], [240, 15], [125, 31], [100, 40], [50, 79]];

const REG = {
    CPUID: 0xe000ed00, AIRCR: 0xe000ed0c, DHCSR: 0xe000edf0, DCRSR: 0xe000edf4,
    DCRDR: 0xe000edf8, DEMCR: 0xe000edfc, DFSR: 0xe000ed30,
};
const DBGKEY = 0xa05f0000;
const S_HALT = 1 << 17;
const S_REGRDY = 1 << 16;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const u32 = (...words) => { const b = Buffer.alloc(words.length * 4); words.forEach((w, i) => b.writeUInt32LE(w >>> 0, i * 4)); return b; };

const isStLink = (info) => info.vid === VID && info.pid in PROBES;

class StLink {
    static async open(bridge, info) {
        const device = await bridge.open(info);
        try {
            await device.claim(0);
            const probe = new StLink(device, info);
            await probe.start();
            return probe;
        } catch (error) {
            await device.close();
            throw error;
        }
    }

    constructor(device, info) {
        this.device = device;
        [this.name, this.out, this.in] = PROBES[info.pid];
    }

    /** One command: 16 bytes out, then the answer in or the data out. */
    async command(bytes, { read = 0, write } = {}) {
        const head = Buffer.alloc(16);
        Buffer.from(bytes).copy(head);
        await this.device.bulkOut(this.out, head);
        if (write) await this.device.bulkOut(this.out, write, 5000);
        if (!read) return null;
        const parts = [];
        for (let left = read; left > 0;) {
            const part = await this.device.bulkIn(this.in, left, 5000);
            parts.push(part);
            left -= part.length;
            if (!part.length) throw new Error('The ST-LINK stopped answering. Unplug it and plug it in again.');
        }
        return Buffer.concat(parts);
    }

    async start() {
        const v = (await this.command([0xf1], { read: 6 })).readUInt16BE(0);
        this.hardware = v >> 12;
        this.firmware = (v >> 6) & 0x3f;
        if (this.hardware >= 3) this.firmware = (await this.command([0xfb], { read: 12 }))[2];
        if (this.hardware < 2 || (this.hardware === 2 && this.firmware < 15)) {
            throw new Error(`The firmware of this ST-LINK (V${this.hardware}J${this.firmware}) is too old. Update it once from a PC with STM32CubeProgrammer.`);
        }
        await this.leaveMode();
        const volts = await this.command([0xf7], { read: 8 });
        const reference = volts.readUInt32LE(0);
        this.voltage = reference ? (2 * volts.readUInt32LE(4) * 1.2) / reference : null;
    }

    async leaveMode() {
        const mode = (await this.command([0xf5], { read: 2 }))[0];
        if (mode === 0) await this.command([0xf3, 0x07]);
        else if (mode === 2) await this.command([DEBUG, 0x21]);
        else if (mode === 3) await this.command([0xf4, 0x01]);
    }

    check(status, doing) {
        if (status === OK) return;
        const error = new Error(`${doing}: ${FAULTS[status] || `ST-LINK error 0x${status.toString(16)}`}`);
        error.stlink = status;
        throw error;
    }

    async debug(doing, bytes, read = 2) {
        const answer = await this.command([DEBUG, ...bytes], { read });
        this.check(answer.readUInt16LE(0) & 0xff, doing);
        return answer;
    }

    async setClock(khz) {
        if (this.hardware >= 3) {
            const got = await this.debug('Setting the SWD clock', [0x61, 0, 0, ...u32(khz)], 8);
            return got.readUInt32LE(4);
        }
        if (this.firmware < 20) return null;
        const [actual, divisor] = V2_CLOCKS.find(([k]) => k <= khz) || V2_CLOCKS[V2_CLOCKS.length - 1];
        await this.debug('Setting the SWD clock', [0x43, divisor, 0]);
        return actual;
    }

    enterSwd() { return this.debug('Connecting to the chip', [0x30, 0xa3]); }
    setReset(low) { return this.debug('Driving NRST', [0x3c, low ? 0 : 1]); }

    async lastStatus(doing) {
        const status = (await this.command([DEBUG, 0x3e], { read: 12 })).readUInt16LE(0) & 0xff;
        this.check(status, doing);
    }

    async access(op, address, length, options, doing) {
        for (let attempt = 0; ; attempt++) {
            const answer = await this.command([DEBUG, op, ...u32(address), length & 0xff, length >> 8], options);
            try {
                await this.lastStatus(doing);
                return answer;
            } catch (error) {
                // A flash that is still busy makes the bus wait; the probe passes that on.
                if (!WAITS.has(error.stlink) || attempt >= 20) throw error;
                await sleep(1 << Math.min(attempt, 5));
            }
        }
    }

    async read(address, length) {
        const start = address & ~3;
        const end = (address + length + 3) & ~3;
        const parts = [];
        for (let at = start >>> 0; at < end >>> 0; at += 1024) {
            const n = Math.min(1024, (end >>> 0) - at);
            parts.push(await this.access(0x07, at, n, { read: n }, `Reading 0x${at.toString(16)}`));
        }
        return Buffer.concat(parts).subarray(address & 3, (address & 3) + length);
    }

    /** `data` in whole words, at a word address. */
    async write(address, data) {
        for (let at = 0; at < data.length; at += 1024) {
            const part = data.subarray(at, at + 1024);
            await this.access(0x08, address + at, part.length, { write: part }, `Writing 0x${(address + at).toString(16)}`);
        }
    }

    async readWord(address) { return (await this.read(address, 4)).readUInt32LE(0); }
    writeWord(address, value) { return this.write(address, u32(value)); }

    async readCore(register) {
        await this.writeWord(REG.DCRSR, register);
        await this.registerReady();
        return this.readWord(REG.DCRDR);
    }

    async writeCore(register, value) {
        await this.writeWord(REG.DCRDR, value);
        await this.writeWord(REG.DCRSR, register | 0x10000);
        await this.registerReady();
    }

    async registerReady() {
        for (let i = 0; i < 100; i++) if ((await this.readWord(REG.DHCSR)) & S_REGRDY) return;
        throw new Error('The core does not give up its registers.');
    }

    async isHalted() { return ((await this.readWord(REG.DHCSR)) & S_HALT) !== 0; }

    async waitHalted(timeout, doing) {
        const deadline = Date.now() + timeout;
        while (!(await this.isHalted())) {
            if (Date.now() > deadline) throw new Error(`${doing}: the chip did not stop in time.`);
        }
    }

    /**
     * Stops the core at its first instruction.
     *
     * A firmware that sleeps, or that took the SWD pins for something else, does not
     * answer the plain way; it is then held in reset while the debugger attaches, which
     * needs the probe's RST wire.
     */
    async connect() {
        const attach = async () => {
            await this.enterSwd();
            await this.writeWord(REG.DHCSR, DBGKEY | 1);
            return this.readWord(REG.CPUID);
        };
        let cpu;
        try {
            cpu = await attach();
        } catch {
            await this.setReset(true).catch(() => {});
            try {
                cpu = await attach();
            } catch (error) {
                await this.setReset(false).catch(() => {});
                throw new Error(`No STM32 answers (${error.message}). Check SWDIO, SWCLK, GND and the board's power. If the firmware on it sleeps or uses the SWD pins, wire RST as well.`);
            }
            await this.writeWord(REG.DEMCR, 0x01000001);
            await this.setReset(false);
            await this.waitHalted(1000, 'Connecting under reset');
            this.core = (cpu >>> 4) & 0xfff;
            return;
        }
        this.core = (cpu >>> 4) & 0xfff;
        await this.resetHalted();
    }

    async resetHalted() {
        await this.writeWord(REG.DHCSR, DBGKEY | 3);
        await this.writeWord(REG.DEMCR, 0x01000001); // stop at the reset vector
        await this.writeWord(REG.AIRCR, 0x05fa0004);
        await sleep(20);
        await this.waitHalted(1000, 'Resetting the chip');
        await this.writeWord(REG.DFSR, 0x1f);
    }

    /** Runs the code at `pc` until it stops at a breakpoint, and returns R2. */
    async call(pc, registers, timeout, doing) {
        for (const [i, value] of registers.entries()) await this.writeCore(i, value);
        await this.writeCore(15, pc);
        await this.writeCore(16, 0x01000000); // Thumb
        // Interrupts off while it runs. In two writes: the mask may only change while halted.
        await this.writeWord(REG.DHCSR, DBGKEY | 0xb);
        await this.writeWord(REG.DHCSR, DBGKEY | 0x9);
        await this.waitHalted(timeout, doing);
        return this.readCore(2);
    }

    /** Lets the new firmware start as after a power on, with no debugger holding it. */
    async resetAndRun() {
        await this.writeWord(REG.DHCSR, DBGKEY | 3);
        await this.writeWord(REG.DEMCR, 0);
        await this.writeWord(REG.AIRCR, 0x05fa0004);
        await sleep(20);
        // Not every core leaves the halt by the reset alone.
        await this.writeWord(REG.DHCSR, DBGKEY | 1);
        await this.writeWord(REG.DHCSR, DBGKEY | 0);
    }

    async close() {
        await this.leaveMode().catch(() => {});
        await this.device.close();
    }
}

module.exports = { StLink, isStLink, PROBES, REG, V2_CLOCKS };
