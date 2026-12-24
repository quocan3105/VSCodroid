'use strict';
/** Reads what a build leaves behind (.elf, .hex, .bin) into pieces of memory to write. */
const fs = require('fs');

function fromElf(b) {
    if (b[4] !== 1 || b[5] !== 1) throw new Error('This ELF file is not for a 32-bit little endian chip.');
    const at = b.readUInt32LE(28);
    const size = b.readUInt16LE(42);
    const count = b.readUInt16LE(44);
    const segments = [];
    for (let i = 0; i < count; i++) {
        const p = at + i * size;
        const length = b.readUInt32LE(p + 16);
        // PT_LOAD with bytes in the file, at the physical address: .data is stored in flash and runs in RAM.
        if (b.readUInt32LE(p) !== 1 || length === 0) continue;
        const offset = b.readUInt32LE(p + 4);
        segments.push({ address: b.readUInt32LE(p + 12), data: b.subarray(offset, offset + length) });
    }
    return segments;
}

function fromHex(text) {
    const segments = [];
    let base = 0;
    let last = null;
    let ended = false;
    text.split(/\r?\n/).forEach((line, n) => {
        if (!line.trim() || ended) return;
        const bad = (why) => new Error(`Line ${n + 1} of the hex file: ${why}`);
        if (!/^:([0-9a-f]{2}){5,}$/i.test(line.trim())) throw bad('not a record');
        const r = Buffer.from(line.trim().slice(1), 'hex');
        if (r.length !== r[0] + 5) throw bad('wrong length');
        if (r.reduce((a, c) => a + c, 0) & 0xff) throw bad('wrong checksum');
        const data = r.subarray(4, 4 + r[0]);
        const type = r[3];
        if (type === 0) {
            const address = base + r.readUInt16BE(1);
            if (last && last.address + last.length === address) { last.parts.push(data); last.length += data.length; }
            else { last = { address, parts: [data], length: data.length }; segments.push(last); }
        } else if (type === 1) ended = true;
        else if (type === 2) base = data.readUInt16BE(0) * 16;
        else if (type === 4) base = data.readUInt16BE(0) * 65536;
        else if (type !== 3 && type !== 5) throw bad(`unknown record ${type}`);
    });
    if (!ended) throw new Error('The hex file is cut short: it has no end record.');
    return segments.map((s) => ({ address: s.address, data: Buffer.concat(s.parts) }));
}

/** `[{address, data}]` in order of address, touching pieces joined. */
function loadFirmware(path, binAddress = 0x08000000) {
    const bytes = fs.readFileSync(path);
    let segments;
    if (bytes.length >= 52 && bytes.readUInt32BE(0) === 0x7f454c46) segments = fromElf(bytes);
    else if (/\.(hex|ihex|ihx)$/i.test(path)) segments = fromHex(bytes.toString('latin1'));
    else segments = [{ address: binAddress, data: bytes }];
    segments = segments.filter((s) => s.data.length).sort((a, b) => a.address - b.address);
    if (!segments.length) throw new Error(`${path} holds nothing to flash.`);
    const joined = [];
    for (const s of segments) {
        const before = joined[joined.length - 1];
        const end = before && before.address + before.data.length;
        if (before && s.address < end) throw new Error(`${path} writes 0x${s.address.toString(16)} twice.`);
        // A gap of padding between sections is filled rather than written around, as an erased flash reads.
        if (before && s.address - end < 64) before.data = Buffer.concat([before.data, Buffer.alloc(s.address - end, 0xff), s.data]);
        else joined.push({ address: s.address, data: s.data });
    }
    return joined;
}

module.exports = { loadFirmware, fromHex, fromElf };
