'use strict';
/**
 * Writes the flash of an STM32 over SWD.
 *
 * Three flash controllers cover the families listed in CHIPS. A chip that is not listed
 * is refused by name rather than guessed at: its flash is laid out some other way, and
 * the ROM bootloader (`--dfu`, `--uart`) flashes every family there is.
 */
const LOADERS = require('./stm32-loaders');

const KEYS = [0x45670123, 0xcdef89ab];
const RAM = 0x20000000;
const CODE_ROOM = 0x40;
const FLASH = 0x08000000;
const K = 1024;

const even = (size) => (flashKb) => Array.from({ length: Math.ceil((flashKb * K) / size) }, () => size);

/** 16K 16K 16K 16K 64K 128K ..., repeated for the second bank of a 1M or 2M part that has one. */
function sectors(first, bankKb) {
    return (flashKb) => {
        const out = [];
        for (let bank = 0; bank < flashKb; bank += bankKb) {
            let left = Math.min(flashKb - bank, bankKb) * K;
            for (const size of [first, first, first, first, first * 4]) if (left >= size) { out.push(size); left -= size; }
            for (; left > 0; left -= first * 8) out.push(Math.min(left, first * 8));
        }
        return out;
    };
}

/** STM32F0, F1, F3: pages, written by the half word. */
const F1 = {
    base: 0x40022000, key: 0x04, status: 0x0c, control: 0x10, address: 0x14,
    busy: 1 << 0, errors: (1 << 2) | (1 << 4), lock: 1 << 7,
    program: () => 1 << 0, unit: () => 2, loader: () => 'halfword',
    async eraseSector(c, index, address) {
        await c.set('control', 1 << 1);
        await c.set('address', address);
        await c.set('control', (1 << 1) | (1 << 6));
    },
    async eraseAll(c) {
        await c.set('control', 1 << 2);
        await c.set('control', (1 << 2) | (1 << 6));
    },
};

/** STM32F2, F4, F7: large sectors, written by the word at 2.7 V and up. */
const F4 = {
    base: 0x40023c00, key: 0x04, status: 0x0c, control: 0x10,
    busy: 1 << 16, errors: 0xf2, lock: 1 << 31,
    program: (volts) => (1 << 0) | (volts >= 2.7 ? 2 << 8 : 1 << 8),
    unit: (volts) => (volts >= 2.7 ? 4 : 2),
    loader: (volts) => (volts >= 2.7 ? 'word' : 'halfword'),
    async eraseSector(c, index) {
        const number = c.chip.banks && index > 11 ? index + 4 : index; // the second bank starts at 16
        const psize = c.volts >= 2.7 ? 2 << 8 : 1 << 8;
        await c.set('control', (1 << 1) | (number << 3) | psize);
        await c.set('control', (1 << 1) | (number << 3) | psize | (1 << 16));
    },
    async eraseAll(c) {
        const banks = (1 << 2) | (c.chip.banks ? 1 << 15 : 0);
        const psize = c.volts >= 2.7 ? 2 << 8 : 1 << 8;
        await c.set('control', banks | psize);
        await c.set('control', banks | psize | (1 << 16));
    },
};

/** STM32L4, G0, G4, C0: small pages, written by the double word. */
const L4 = {
    base: 0x40022000, key: 0x08, status: 0x10, control: 0x14, option: 0x20,
    busy: (1 << 16) | (1 << 18), errors: 0x3fa, lock: 1 << 31,
    program: () => 1 << 0, unit: () => 8, loader: () => 'doubleword',
    async eraseSector(c, index) {
        const perBank = c.chip.banks ? c.layout.length / 2 : Infinity;
        const page = index >= perBank ? ((index - perBank) << 3) | (1 << 11) : index << 3;
        await c.set('control', (1 << 1) | page);
        await c.set('control', (1 << 1) | page | (1 << 16));
    },
    async eraseAll(c) {
        const banks = (1 << 2) | (c.chip.banks ? 1 << 15 : 0);
        await c.set('control', banks);
        await c.set('control', banks | (1 << 16));
    },
};

const F1_SIZE = 0x1ffff7e0;
const F0_SIZE = 0x1ffff7cc;
const F4_SIZE = 0x1fff7a22;
const F7_SIZE = 0x1ff0f442;
const L4_SIZE = 0x1fff75e0;

/** By DBGMCU device id: name, controller, layout, register with the flash size, RAM in K a loader may use. */
const CHIPS = {
    0x444: ['STM32F03x', F1, even(K), F0_SIZE, 4],
    0x445: ['STM32F04x/F070x6', F1, even(K), F0_SIZE, 6],
    0x440: ['STM32F05x/F030x8', F1, even(K), F0_SIZE, 8],
    0x448: ['STM32F07x', F1, even(2 * K), F0_SIZE, 16],
    0x442: ['STM32F09x/F030xC', F1, even(2 * K), F0_SIZE, 32],
    0x412: ['STM32F103x4/x6', F1, even(K), F1_SIZE, 6],
    0x410: ['STM32F103x8/xB', F1, even(K), F1_SIZE, 20],
    0x414: ['STM32F103xC/xD/xE', F1, even(2 * K), F1_SIZE, 48],
    0x418: ['STM32F105/F107', F1, even(2 * K), F1_SIZE, 64],
    0x420: ['STM32F100x4/x6/x8/xB', F1, even(K), F1_SIZE, 4],
    0x428: ['STM32F100xC/xD/xE', F1, even(2 * K), F1_SIZE, 24],
    0x422: ['STM32F302/F303xB/xC', F1, even(2 * K), F0_SIZE, 24],
    0x438: ['STM32F303x6/x8, F334', F1, even(2 * K), F0_SIZE, 12],
    0x439: ['STM32F301/F302x8', F1, even(2 * K), F0_SIZE, 16],
    0x446: ['STM32F303xD/xE', F1, even(2 * K), F0_SIZE, 64],
    0x432: ['STM32F37x', F1, even(2 * K), F0_SIZE, 16],
    0x411: ['STM32F2xx', F4, sectors(16 * K, 1024), F4_SIZE, 64],
    0x413: ['STM32F405/F407', F4, sectors(16 * K, 1024), F4_SIZE, 112],
    0x419: ['STM32F42x/F43x', F4, sectors(16 * K, 1024), F4_SIZE, 112],
    0x423: ['STM32F401xB/xC', F4, sectors(16 * K, 1024), F4_SIZE, 64],
    0x433: ['STM32F401xD/xE', F4, sectors(16 * K, 1024), F4_SIZE, 96],
    0x458: ['STM32F410', F4, sectors(16 * K, 1024), F4_SIZE, 32],
    0x431: ['STM32F411', F4, sectors(16 * K, 1024), F4_SIZE, 128],
    0x441: ['STM32F412', F4, sectors(16 * K, 1024), F4_SIZE, 128],
    0x463: ['STM32F413/F423', F4, sectors(16 * K, 2048), F4_SIZE, 128],
    0x421: ['STM32F446', F4, sectors(16 * K, 1024), F4_SIZE, 112],
    0x434: ['STM32F469/F479', F4, sectors(16 * K, 1024), F4_SIZE, 128],
    0x449: ['STM32F74x/F75x', F4, sectors(32 * K, 1024), F7_SIZE, 64],
    0x452: ['STM32F72x/F73x', F4, sectors(16 * K, 1024), 0x1ff07a22, 64],
    0x464: ['STM32L41x/L42x', L4, even(2 * K), L4_SIZE, 32],
    0x435: ['STM32L43x/L44x', L4, even(2 * K), L4_SIZE, 48],
    0x462: ['STM32L45x/L46x', L4, even(2 * K), L4_SIZE, 64],
    0x443: ['STM32C011', L4, even(2 * K), 0x1fff75a0, 6],
    0x453: ['STM32C031', L4, even(2 * K), 0x1fff75a0, 12],
    0x466: ['STM32G03x/G04x', L4, even(2 * K), L4_SIZE, 8],
    0x456: ['STM32G05x/G06x', L4, even(2 * K), L4_SIZE, 16],
    0x460: ['STM32G07x/G08x', L4, even(2 * K), L4_SIZE, 32],
    0x468: ['STM32G431/G441', L4, even(2 * K), L4_SIZE, 16],
    0x479: ['STM32G491/G4A1', L4, even(2 * K), L4_SIZE, 80],
    0x469: ['STM32G47x/G48x', L4, even(2 * K), L4_SIZE, 80],
    0x415: ['STM32L47x/L48x', L4, even(2 * K), L4_SIZE, 96],
    0x461: ['STM32L49x/L4Ax', L4, even(2 * K), L4_SIZE, 96],
};
/** Parts that note at power on that their flash is empty, and start the bootloader until told otherwise. */
const EMPTY_IN_STATUS = new Set([0x464, 0x435, 0x462]);
const EMPTY_IN_ACCESS = new Set([0x443, 0x453, 0x466, 0x456, 0x460]);
const hex = (n) => `0x${(n >>> 0).toString(16)}`;

class Stm32 {
    /** Reads which chip is on the probe. The core has to be halted already. */
    static async identify(probe) {
        // The M0 and M0+ keep the id somewhere else than every larger core.
        const small = probe.core === 0xc20 || probe.core === 0xc60;
        const id = (await probe.readWord(small ? 0x40015800 : 0xe0042000).catch(() => 0)) & 0xfff;
        if (!CHIPS[id]) {
            throw new Error(`This STM32 (device id ${hex(id)}) cannot be flashed over SWD here. Use its ROM bootloader: droidflash stm32 --dfu, or --uart.`);
        }
        const [name, controller, layout, sizeAt, ramKb] = CHIPS[id];
        let flashKb = (await probe.read(sizeAt, 2)).readUInt16LE(0);
        if (!flashKb || flashKb === 0xffff) throw new Error(`${name} does not say how much flash it has.`);
        const chip = { id, name, controller, ramKb, flashKb, banks: false };
        const self = new Stm32(probe, chip);
        if (id === 0x469) {
            // Two banks of 2K pages, or one of 4K, by an option bit.
            if ((await self.get('option')) & (1 << 22)) chip.banks = true;
            else { self.layout = even(4 * K)(flashKb); return self; }
        }
        if (id === 0x415 || id === 0x461) chip.banks = flashKb === 1024 || ((await self.get('option')) & (1 << 21)) !== 0;
        if (id === 0x419 || id === 0x434) {
            chip.banks = flashKb > 1024;
            if (flashKb === 1024 && (await probe.readWord(0x40023c14)) & (1 << 30)) {
                throw new Error(`${name} is set to two banks of 512K, which is not supported here.`);
            }
        }
        self.layout = layout(flashKb);
        return self;
    }

    constructor(probe, chip) {
        this.probe = probe;
        this.chip = chip;
        this.flash = chip.controller;
        // A clone that has no voltage divider reads nothing; the boards they sit on are 3.3 V.
        this.volts = probe.voltage > 1.5 ? probe.voltage : 3.3;
    }

    get(register) { return this.probe.readWord(this.flash.base + this.flash[register]); }
    set(register, value) { return this.probe.writeWord(this.flash.base + this.flash[register], value); }

    async unlock() {
        const locked = async () => ((await this.get('control')) & this.flash.lock) !== 0;
        if (await locked()) for (const key of KEYS) await this.set('key', key);
        if (await locked()) throw new Error('The flash stays locked. Power the board off and on, then try again.');
        await this.set('status', this.flash.errors);
    }

    async ready(doing, timeout) {
        const deadline = Date.now() + timeout;
        let status = await this.get('status');
        while (status & this.flash.busy) {
            if (Date.now() > deadline) throw new Error(`${doing}: the flash is still busy.`);
            await new Promise((resolve) => setTimeout(resolve, 2));
            status = await this.get('status');
        }
        if (status & this.flash.errors) {
            await this.set('status', this.flash.errors);
            throw new Error(`${doing}: the flash reports ${hex(status & this.flash.errors)}. The sector may be write protected.`);
        }
    }

    /** The sectors that `segments` touch, as `{index, address, size}`. */
    sectorsFor(segments) {
        const out = [];
        let address = FLASH;
        this.layout.forEach((size, index) => {
            const from = address;
            if (segments.some((s) => s.address < from + size && s.address + s.data.length > from)) out.push({ index, address: from, size });
            address += size;
        });
        const end = address;
        for (const s of segments) {
            if (s.address < FLASH || s.address + s.data.length > end) {
                throw new Error(`The firmware writes ${hex(s.address)} to ${hex(s.address + s.data.length)}, outside the ${this.chip.flashKb}K flash of the ${this.chip.name}. Is it built for another chip?`);
            }
        }
        return out;
    }

    async erase(list, progress = () => {}) {
        await this.unlock();
        await this.ready('Before erasing', 1000);
        for (const [n, sector] of list.entries()) {
            await this.flash.eraseSector(this, sector.index, sector.address);
            await this.ready(`Erasing ${hex(sector.address)}`, 8000);
            progress(n + 1, list.length);
        }
        await this.set('control', 0);
    }

    async eraseAll() {
        await this.unlock();
        await this.flash.eraseAll(this);
        await this.ready('Erasing the chip', 60000);
        await this.set('control', 0);
    }

    async program(segments, progress = () => {}) {
        const { flash, volts, probe } = this;
        const unit = flash.unit(volts);
        const loader = Buffer.from(LOADERS[flash.loader(volts)], 'hex');
        const room = Math.min(this.chip.ramKb * K - CODE_ROOM - 512, 16 * K) & ~7;
        const buffer = RAM + CODE_ROOM;
        const total = segments.reduce((n, s) => n + s.data.length, 0);
        let done = 0;

        await probe.write(RAM, loader);
        if (!(await probe.read(RAM, loader.length)).equals(loader)) throw new Error('The RAM of the chip does not hold what is written to it.');
        await this.unlock();
        await this.set('control', flash.program(volts));
        for (const segment of segments) {
            // Whole units, with the bytes around an odd edge left as an erased flash reads.
            const lead = segment.address % unit;
            const length = Math.ceil((lead + segment.data.length) / unit) * unit;
            const data = Buffer.alloc(length, 0xff);
            segment.data.copy(data, lead);
            for (let at = 0; at < length; at += room) {
                const part = data.subarray(at, at + room);
                // RAM is written by the word, and a half word loader may end on half of one.
                await probe.write(buffer, part.length % 4 ? Buffer.concat([part, Buffer.alloc(2)]) : part);
                const to = segment.address - lead + at;
                const left = await probe.call(RAM, [
                    buffer, to, part.length / unit, flash.base + flash.status, flash.busy, flash.errors,
                ], 2000 + part.length, `Writing ${hex(to)}`);
                if (left !== 0) {
                    await this.ready(`Writing ${hex(to + part.length - left * unit)}`, 1000);
                    throw new Error(`Writing ${hex(to)}: ${left} units were not written.`);
                }
                done += Math.min(part.length, segment.data.length);
                progress(Math.min(done, total), total);
            }
        }
        await this.ready('After writing', 1000);
        await this.set('control', 0);
        if (EMPTY_IN_STATUS.has(this.chip.id) && (await this.get('status')) & (1 << 17)) await this.set('status', 1 << 17);
        if (EMPTY_IN_ACCESS.has(this.chip.id)) {
            const access = await probe.readWord(flash.base);
            if (access & (1 << 16)) await probe.writeWord(flash.base, access & ~(1 << 16));
        }
        await this.set('control', flash.lock);
    }

    async verify(segments, progress = () => {}) {
        const total = segments.reduce((n, s) => n + s.data.length, 0);
        let done = 0;
        for (const { address, data } of segments) {
            for (let at = 0; at < data.length; at += 16 * K) {
                const want = data.subarray(at, at + 16 * K);
                const got = await this.probe.read(address + at, want.length);
                if (!got.equals(want)) {
                    const wrong = want.findIndex((b, i) => b !== got[i]);
                    throw new Error(`The flash does not hold the firmware: ${hex(address + at + wrong)} reads ${hex(got[wrong])}, not ${hex(want[wrong])}.`);
                }
                done += want.length;
                progress(done, total);
            }
        }
    }
}

module.exports = { Stm32, CHIPS, FLASH };
