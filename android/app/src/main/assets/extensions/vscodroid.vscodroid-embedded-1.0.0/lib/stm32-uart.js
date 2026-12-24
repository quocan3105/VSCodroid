'use strict';
/**
 * The serial bootloader in the ROM of every STM32 (AN3155), over any USB serial adapter.
 *
 * The chip has to be in it already: BOOT0 high, then reset. With RTS on NRST and DTR on
 * BOOT0, or the other way round, `--boot` does that too.
 */
const { ByteReader } = require('./serial');

const ACK = 0x79;
const NACK = 0x1f;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const xor = (bytes) => bytes.reduce((a, b) => a ^ b, 0);
const hex = (n) => `0x${(n >>> 0).toString(16)}`;

class Stm32Uart {
    constructor(port) {
        this.port = port;
        this.reader = new ByteReader(port);
    }

    async ack(doing, timeout = 1000) {
        const answer = await this.reader.read(1, timeout);
        if (!answer) throw new Error(`${doing}: no answer.`);
        if (answer[0] !== ACK) throw new Error(`${doing}: ${answer[0] === NACK ? 'refused. The chip may be read or write protected' : `unexpected byte ${hex(answer[0])}`}.`);
    }

    async connect() {
        for (let attempt = 0; attempt < 8; attempt++) {
            this.reader.clear();
            await this.port.write([0x7f]);
            const answer = await this.reader.read(1, 300);
            // A NACK means the bootloader had its first byte already and took this one for a command.
            if (answer && (answer[0] === ACK || answer[0] === NACK)) return this.describe();
        }
        throw new Error('The STM32 serial bootloader does not answer. Set BOOT0 to 1, press reset, and check that TX and RX are crossed.');
    }

    async command(code, doing) {
        await this.port.write([code, code ^ 0xff]);
        await this.ack(doing);
    }

    async describe() {
        await this.command(0x00, 'Reading the commands');
        const count = (await this.reader.read(1, 1000))[0];
        const list = await this.reader.read(count + 1, 1000);
        await this.ack('Reading the commands');
        this.version = `${list[0] >> 4}.${list[0] & 15}`;
        this.commands = new Set(list.subarray(1));
        await this.command(0x02, 'Reading the chip id');
        const length = (await this.reader.read(1, 1000))[0] + 1;
        this.id = (await this.reader.read(length, 1000)).readUInt16BE(0);
        await this.ack('Reading the chip id');
    }

    async withData(bytes, doing, timeout) {
        await this.port.write([...bytes, xor(bytes)]);
        await this.ack(doing, timeout);
    }

    address(address, doing) {
        const b = Buffer.alloc(4);
        b.writeUInt32BE(address);
        return this.withData([...b], doing);
    }

    async eraseAll() {
        if (this.commands.has(0x44)) {
            await this.command(0x44, 'Erasing');
            await this.port.write([0xff, 0xff, 0x00]);
        } else {
            await this.command(0x43, 'Erasing');
            await this.port.write([0xff, 0x00]);
        }
        await this.ack('Erasing', 60000);
    }

    async write(segments, progress = () => {}) {
        const total = segments.reduce((n, s) => n + s.data.length, 0);
        let done = 0;
        for (const { address, data } of segments) {
            for (let at = 0; at < data.length; at += 256) {
                const doing = `Writing ${hex(address + at)}`;
                const part = data.subarray(at, at + 256);
                const padded = part.length % 4 ? Buffer.concat([part, Buffer.alloc(4 - (part.length % 4), 0xff)]) : part;
                await this.command(0x31, doing);
                await this.address(address + at, doing);
                await this.withData([padded.length - 1, ...padded], doing, 2000);
                done += part.length;
                progress(done, total);
            }
        }
    }

    async verify(segments, progress = () => {}) {
        const total = segments.reduce((n, s) => n + s.data.length, 0);
        let done = 0;
        for (const { address, data } of segments) {
            for (let at = 0; at < data.length; at += 256) {
                const doing = `Reading ${hex(address + at)}`;
                const want = data.subarray(at, at + 256);
                await this.command(0x11, doing);
                await this.address(address + at, doing);
                await this.port.write([want.length - 1, (want.length - 1) ^ 0xff]);
                await this.ack(doing);
                const got = await this.reader.read(want.length, 2000);
                if (!got) throw new Error(`${doing}: the answer was cut short.`);
                if (!got.equals(want)) throw new Error(`The flash does not hold the firmware at ${hex(address + at)}.`);
                done += want.length;
                progress(done, total);
            }
        }
    }

    async go(address) {
        await this.command(0x21, 'Starting the firmware');
        await this.address(address, 'Starting the firmware');
    }
}

/** Puts the chip into its bootloader, or out of it, when the adapter's lines are wired for it. */
async function boot(port, wiring, bootloader) {
    // Both lines are active low at the header, so "set" pulls the pin down.
    const [reset, boot0] = wiring === 'dtr' ? ['dataTerminalReady', 'requestToSend'] : ['requestToSend', 'dataTerminalReady'];
    await port.setSignals({ [boot0]: !bootloader, [reset]: true });
    await sleep(100);
    await port.setSignals({ [reset]: false });
    await sleep(150);
}

module.exports = { Stm32Uart, boot };
