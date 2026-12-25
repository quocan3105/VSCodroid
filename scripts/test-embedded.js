#!/usr/bin/env node
'use strict';
/**
 * Flashes the simulated bench of scripts/embedded/simulator.py with the real tool.
 *
 *     node scripts/test-embedded.js [part of a test's name]
 *
 * Needs python3 with unicorn (pip install unicorn). Every case runs `droidflash` as a
 * process of its own, as the app does, and then asks the bench what is in the flash.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const readline = require('readline');

const ROOT = path.join(__dirname, '..');
const EXTENSIONS = path.join(ROOT, 'android/app/src/main/assets/extensions');
const EXTENSION = path.join(EXTENSIONS, fs.readdirSync(EXTENSIONS).find((n) => n.startsWith('vscodroid.vscodroid-embedded-')));
const CLI = path.join(EXTENSION, 'cli.js');
const { fromHex, fromElf, loadFirmware } = require(path.join(EXTENSION, 'lib/firmware'));
const { ftdiDivisor } = require(path.join(EXTENSION, 'lib/serial'));
const { parseLayout } = require(path.join(EXTENSION, 'lib/dfu'));
const { parse, leading, flashJob } = require(path.join(EXTENSION, 'lib/pio'));
const { split, parseAnswer, translate, printed } = require(path.join(EXTENSION, 'lib/clangd'));

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'droidflash-'));
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));
const tests = [];
const test = (name, run) => tests.push({ name, run });

/** Bytes that look like a firmware: a vector table the chip will start, then noise. */
function firmware(length, seed = 1) {
    const data = Buffer.alloc(length);
    let x = seed;
    for (let i = 0; i < length; i++) { x = (Math.imul(x, 1103515245) + 12345) >>> 0; data[i] = x >>> 16; }
    data.writeUInt32LE(0x20001000, 0);
    data.writeUInt32LE(0x08000101, 4);
    return data;
}
function file(name, data) { const p = path.join(TMP, name); fs.writeFileSync(p, data); return p; }

function toHex(segments) {
    const out = [];
    const record = (type, address, data) => {
        const b = Buffer.concat([Buffer.from([data.length, address >> 8 & 255, address & 255, type]), data]);
        out.push(`:${b.toString('hex')}${(-b.reduce((a, c) => a + c, 0) & 255).toString(16).padStart(2, '0')}`.toUpperCase());
    };
    for (const { address, data } of segments) {
        let high = -1;
        for (let at = 0; at < data.length; at += 16) {
            const a = address + at;
            if (a >>> 16 !== high) { high = a >>> 16; record(4, 0, Buffer.from([high >> 8, high & 255])); }
            record(0, a & 0xffff, data.subarray(at, at + 16));
        }
    }
    record(1, 0, Buffer.alloc(0));
    return `${out.join('\n')}\n`;
}

async function bench(devices, work) {
    const socket = path.join(TMP, `s${Math.random().toString(36).slice(2, 8)}`);
    const sim = spawn('python3', [path.join(__dirname, 'embedded/simulator.py'), socket, JSON.stringify(devices)], { stdio: ['pipe', 'pipe', 'inherit'] });
    const lines = readline.createInterface({ input: sim.stdout })[Symbol.asyncIterator]();
    const next = async () => { const { value, done } = await lines.next(); if (done) throw new Error('the simulator died'); return value; };
    assert.strictEqual(await next(), 'ready');
    const ask = async (question) => { sim.stdin.write(`${question}\n`); return next(); };
    const env = { ...process.env, VSCODROID_USB_SOCKET: socket };
    try {
        await work({
            socket,
            env,
            start: (args) => spawn(process.execPath, [CLI, ...args], { env, cwd: TMP }),
            run: (...args) => run(process.execPath, [CLI, ...args], env),
            report: async () => JSON.parse(await ask('report')),
            read: async (device, at, length) => Buffer.from(await ask(`read ${device} ${at} ${length}`), 'hex'),
        });
    } finally { sim.kill('SIGKILL'); }
}

function run(command, args, env, cwd = TMP) {
    return new Promise((resolve) => {
        const child = spawn(command, args, { env, cwd });
        let output = '';
        child.stdout.on('data', (d) => { output += d; });
        child.stderr.on('data', (d) => { output += d; });
        child.on('close', (code) => resolve({ code, output }));
    });
}
const good = (result) => { assert.strictEqual(result.code, 0, result.output); return result.output; };
const bad = (result, pattern) => { assert.notStrictEqual(result.code, 0, result.output); assert.match(result.output, pattern); };

// ------------------------------------------------------------------ SWD

const chips = [
    ['STM32F407VG', 90001, [0, 1, 2, 3, 4]],
    ['STM32F401CC', 40000, [0, 1, 2]],
    ['STM32F429ZI', 30000, [0, 1]],
    ['STM32F103C8', 20001, Array.from({ length: 20 }, (_, i) => i)],
    ['STM32F030F4', 15000, Array.from({ length: 15 }, (_, i) => i)],
    ['STM32G071RB', 20003, Array.from({ length: 10 }, (_, i) => i)],
    ['STM32G474RE', 30000, Array.from({ length: 15 }, (_, i) => i)],
    ['STM32L432KC', 12345, Array.from({ length: 7 }, (_, i) => i)],
];
for (const [chip, length, sectors] of chips) {
    test(`${chip} is flashed over an ST-LINK, verified and started`, () => bench([{ probe: chip }], async (b) => {
        const data = firmware(length);
        good(await b.run('stm32', file(`${chip}.bin`, data)));
        const [r] = await b.report();
        assert.deepStrictEqual(r.violations, []);
        assert.deepStrictEqual(r.notes, []);
        assert.deepStrictEqual(r.erased, sectors);
        assert.ok((await b.read(0, 0, length)).equals(data));
        assert.strictEqual(r.booted, true);
        assert.strictEqual(r.locked, true);
        assert.strictEqual(r.mode, 1, 'the probe was left in debug mode');
    }));
}

test('the second bank of a 2M chip is reached', () => bench([{ probe: 'STM32F429ZI' }], async (b) => {
    const data = firmware(140000);
    good(await b.run('stm32', file('bank2.hex', toHex([{ address: 0x08100000, data }])), '--no-run'));
    const [r] = await b.report();
    assert.deepStrictEqual(r.violations, []);
    assert.deepStrictEqual(r.erased, [12, 13, 14, 15, 16, 17]);
    assert.ok((await b.read(0, 0x100000, data.length)).equals(data));
}));

test('the second bank of a G4 is reached', () => bench([{ probe: 'STM32G474RE' }], async (b) => {
    const data = firmware(5000);
    good(await b.run('stm32', file('g4.bin', data), '--address', '0x08040000', '--no-run'));
    const [r] = await b.report();
    assert.deepStrictEqual([r.violations, r.erased], [[], [128, 129, 130]]);
    assert.ok((await b.read(0, 0x40000, data.length)).equals(data));
}));

test('a hex file with a gap and odd edges leaves what is between alone', () => bench([{ probe: 'STM32F407VG' }], async (b) => {
    const one = firmware(1001);
    const two = firmware(333, 7);
    good(await b.run('stm32', file('two.hex', toHex([{ address: 0x08000000, data: one }, { address: 0x0800c002, data: two }]))));
    const [r] = await b.report();
    assert.deepStrictEqual([r.violations, r.notes, r.erased], [[], [], [0, 3]]);
    assert.ok((await b.read(0, 0, 1001)).equals(one));
    assert.ok((await b.read(0, 0xc002, 333)).equals(two));
}));

for (const [what, spec] of [
    ['an ST-LINK/V2 clone', { pid: '3748', firmware: 17 }],
    ['an STLINK-V3', { pid: '374e', firmware: 7 }],
    ['a board at 2.4 V, where the flash takes half words', { volts: 2.4 }],
    ['a probe that reads no voltage', { volts: 0 }],
    ['a bus that is often busy', { waits: 7 }],
    ['a firmware that sleeps, with RST wired', { asleep: true }],
]) {
    test(`an STM32F407 is flashed with ${what}`, () => bench([{ probe: 'STM32F407VG', ...spec }], async (b) => {
        const data = firmware(20000);
        good(await b.run('stm32', file('x.bin', data)));
        const [r] = await b.report();
        assert.deepStrictEqual([r.violations, r.notes], [[], []]);
        assert.ok((await b.read(0, 0, data.length)).equals(data));
        assert.strictEqual(r.booted, true);
    }));
}

test('the whole chip is erased when asked, alone and before writing', () => bench([{ probe: 'STM32F103C8' }], async (b) => {
    good(await b.run('erase', 'stm32'));
    assert.ok((await b.read(0, 0, 4096)).every((x) => x === 0xff));
    good(await b.run('stm32', file('e.bin', firmware(3000)), '--erase'));
    assert.deepStrictEqual((await b.report())[0].erased, ['all', 'all']);
}));

test('what cannot work is refused with the reason, and nothing is erased', () => bench([{ probe: 'STM32F103C8' }], async (b) => {
    bad(await b.run('stm32', file('big.bin', firmware(70000))), /outside the 64K flash of the STM32F103/);
    bad(await b.run('stm32', path.join(TMP, 'none.bin')), /ENOENT/);
    bad(await b.run('stm32', file('cut.hex', ':10000000')), /Line 1 of the hex file/);
    bad(await b.run('esp32', '0x1000'), /needs its offset/);
    bad(await b.run('monitor', '--device', 'nothing'), /No serial port matches/);
    assert.deepStrictEqual((await b.report())[0].erased, []);
}));

test('a read protected chip says so', () => bench([{ probe: 'STM32F407VG', protected: true }], async (b) => {
    bad(await b.run('stm32', file('p.bin', firmware(2000))), /memory access refused/);
}));

test('with no board, and with two, the tool says what to do', async () => {
    await bench([], async (b) => {
        assert.match(good(await b.run('list')), /Nothing is plugged in/);
        bad(await b.run('stm32', file('n.bin', firmware(100))), /No ST-LINK is plugged in/);
    });
    await bench([{ probe: 'STM32F103C8' }, { probe: 'STM32F407VG' }], async (b) => {
        bad(await b.run('stm32', file('n.bin', firmware(100))), /More than one ST-LINK[\s\S]*001\/002[\s\S]*001\/003/);
        good(await b.run('stm32', file('n.bin', firmware(100)), '--device', '001/003'));
        assert.deepStrictEqual((await b.report()).map((r) => r.programmed > 0), [false, true]);
    });
});

// ------------------------------------------------------------------ the bootloaders in ROM

test('an STM32 is flashed through its USB bootloader', () => bench([{ dfu: true }], async (b) => {
    const data = firmware(70001);
    good(await b.run('stm32', file('d.bin', data)));
    const [r] = await b.report();
    assert.deepStrictEqual(r.violations, []);
    assert.strictEqual(r.started, 0x08000000);
    assert.ok((await b.read(0, 0, data.length)).equals(data));
}));

for (const serial of ['cp210x', 'ch340', 'ftdi', 'cdc']) {
    test(`an STM32 is flashed through its serial bootloader behind a ${serial}`, () => bench([{ serial, board: 'stm32' }], async (b) => {
        const data = firmware(3001);
        good(await b.run('stm32', file('u.bin', data), '--uart', '--baud', '115200'));
        const [r] = await b.report();
        assert.deepStrictEqual([r.violations, r.started], [[], 0x08000000]);
        assert.ok((await b.read(0, 0, data.length)).equals(data));
    }));
}

// ------------------------------------------------------------------ ESP32

for (const [serial, baud] of [['cp210x', 921600], ['ch340', 921600], ['ch340', 460800], ['ftdi', 921600], ['cdc', 460800]]) {
    test(`an ESP32 behind a ${serial} is flashed at ${baud} baud and restarted`, () => bench([{ serial, board: 'esp32' }], async (b) => {
        const boot = firmware(20000, 3);
        const app = firmware(150000, 4);
        boot[0] = 0xe9;
        const output = good(await b.run('esp32', '0x1000', file('boot.bin', boot), '0x10000', file('app.bin', app), '--baud', String(baud), '--chip', 'esp32'));
        const [r] = await b.report();
        assert.deepStrictEqual(r.violations, [], output);
        assert.ok(r.fast, 'the baud rate was never raised');
        assert.strictEqual(r.mode, 'app', 'the board was left in its bootloader');
        assert.ok((await b.read(0, 0x1000, boot.length)).equals(boot));
        assert.ok((await b.read(0, 0x10000, app.length)).equals(app));
    }));
}

test('a firmware for another ESP32 is refused before anything is written', () => bench([{ serial: 'cp210x', board: 'esp32' }], async (b) => {
    bad(await b.run('esp32', '0x0', file('s3.bin', firmware(5000)), '--chip', 'esp32s3'), /The board has an ESP32, the firmware is for an esp32s3/);
    assert.ok((await b.read(0, 0, 5000)).every((x) => x === 0));
}));

// ------------------------------------------------------------------ the monitor

for (const serial of ['cp210x', 'ch340', 'ftdi', 'cdc']) {
    test(`the monitor reads and writes a board behind a ${serial}`, () => bench([{ serial, board: 'talker' }], async (b) => {
        const child = b.start(['monitor']);
        let output = '';
        child.stdout.on('data', (d) => { output += d; });
        child.stderr.on('data', (d) => { output += d; });
        const until = async (pattern) => { for (let i = 0; i < 200 && !pattern.test(output); i++) await new Promise((r) => setTimeout(r, 25)); assert.match(output, pattern); };
        await until(/tick \d+\r\ntick \d+\r\n/);
        child.stdin.write('hello\n');
        await until(/you said HELLO/);
        const ended = new Promise((r) => { child.on('close', r); });
        child.kill('SIGINT');
        assert.strictEqual(await ended, 0, output);
    }));
}

// ------------------------------------------------------------------ files and arguments

test('a hex file reads back as it was, with every kind of address record', () => {
    const data = firmware(70000);
    assert.deepStrictEqual(fromHex(toHex([{ address: 0x0800fff0, data }])).map((s) => s.address), [0x0800fff0]);
    assert.ok(fromHex(toHex([{ address: 0x0800fff0, data }]))[0].data.equals(data));
    assert.strictEqual(fromHex(':020000021000EC\n:0100000055AA\n:00000001FF\n')[0].address, 0x10000);
    assert.throws(() => fromHex(':0100000055AB\n:00000001FF\n'), /checksum/);
    assert.throws(() => fromHex(':0100000055AA\n'), /cut short/);
});

test('an ELF file gives its load segments at their physical addresses', () => {
    const b = Buffer.alloc(52 + 64 + 8);
    b.writeUInt32BE(0x7f454c46, 0); b[4] = 1; b[5] = 1;
    b.writeUInt32LE(52, 28); b.writeUInt16LE(32, 42); b.writeUInt16LE(2, 44);
    [[1, 116, 0x08000000, 0x08000000, 4], [1, 120, 0x20000000, 0x08000004, 4]].forEach((h, i) => h.forEach((v, j) => b.writeUInt32LE(v, 52 + i * 32 + j * 4)));
    b.write('codedata', 116);
    assert.deepStrictEqual(fromElf(b).map((s) => [s.address, s.data.toString()]), [[0x08000000, 'code'], [0x08000004, 'data']]);
    assert.deepStrictEqual(loadFirmware(file('a.elf', b)).map((s) => s.data.toString()), ['codedata']);
    b[4] = 2;
    assert.throws(() => fromElf(b), /32-bit/);
});

test('FTDI divisors are the ones of the Linux driver', () => {
    // Worked out with ftdi_232bm_baud_base_to_divisor and ftdi_2232h_baud_base_to_divisor.
    for (const [baud, divisor] of [[9600, 0x4138], [115200, 0x001a], [230400, 0x000d], [460800, 0x4006], [921600, 0x8003], [3000000, 0], [2000000, 1]]) {
        assert.strictEqual(ftdiDivisor(baud, false), divisor, String(baud));
    }
    for (const [baud, divisor] of [[115200, 0x2c068], [921600, 0x2000d], [12000000, 0x20000]]) assert.strictEqual(ftdiDivisor(baud, true), divisor, `H ${baud}`);
});

test('the flash layout a bootloader names is read', () => {
    const f4 = parseLayout('@Internal Flash  /0x08000000/04*016Kg,01*064Kg,07*128Kg');
    assert.deepStrictEqual([f4.length, f4[4], f4[11]], [12, { address: 0x08010000, size: 65536 }, { address: 0x080e0000, size: 131072 }]);
    assert.strictEqual(parseLayout('@Internal Flash   /0x08000000/128*0002Kg').length, 128);
    assert.strictEqual(parseLayout('something else'), null);
});

test('pio arguments are understood the way PlatformIO does', () => {
    assert.strictEqual(leading(['--caller', 'vscode', 'run']), 2);
    assert.strictEqual(leading(['-c', 'vscode', '--no-ansi', 'run']), 3);
    assert.deepStrictEqual(parse(['-t', 'upload', '--environment=x', '-v', 'word']), { options: [['-t', 'upload'], ['--environment', 'x'], ['-v']], words: ['word'] });
    const esp = flashJob({ prog_path: '/p/firmware.elf', extra: { application_offset: '0x10000', flash_images: [{ offset: '0x1000', path: '/p/bootloader.bin' }] } }, { platform: 'espressif32', upload_speed: '921600' });
    assert.deepStrictEqual(esp.files, [{ address: 0x1000, path: '/p/bootloader.bin' }, { address: 0x10000, path: '/p/firmware.bin' }]);
    assert.strictEqual(esp.baud, 921600);
    assert.strictEqual(flashJob({ prog_path: '/p/firmware.elf' }, { platform: 'ststm32', upload_protocol: 'dfu' }).how, 'dfu');
    assert.throws(() => flashJob({ prog_path: '/p/firmware.elf' }, { platform: 'atmelavr' }), /not supported on Android/);
});

test('the root filesystem is unpacked with its dates, without hard links, and nowhere else', async () => {
    const at = (...p) => path.join(TMP, 'untar', ...p);
    fs.mkdirSync(at(), { recursive: true });
    const pack = (name, members) => run('python3', ['-c', `
import io, json, sys, tarfile
with tarfile.open(sys.argv[1], "w:gz") as tar:
    for m in json.loads(sys.argv[2]):
        info = tarfile.TarInfo(m["name"])
        info.mtime = 1000000000
        info.type = m.get("type", "0").encode()
        info.linkname = m.get("link", "")
        data = m.get("data", "").encode()
        info.size = len(data)
        tar.addfile(info, io.BytesIO(data))
`, at(name), JSON.stringify(members)], process.env).then(good);
    const unpack = (name) => run('python3', [path.join(EXTENSION, 'lib/untar.py'), at(name), at(`${name}.d`)], process.env);

    await pack('good', [{ name: 'lists/InRelease', data: 'signed' }, { name: 'twin', type: '1', link: 'lists/InRelease' }, { name: 'null', type: '3' }]);
    good(await unpack('good'));
    for (const name of ['lists/InRelease', 'twin']) {
        const { mtimeMs, nlink } = fs.statSync(at('good.d', name));
        assert.deepStrictEqual([mtimeMs, nlink], [1e12, 1], name);
    }
    assert.ok(!fs.existsSync(at('good.d/null')));

    await pack('outside', [{ name: '../escaped', data: 'x' }]);
    await pack('through', [{ name: 'door', type: '2', link: '..' }, { name: 'door/escaped', data: 'x' }]);
    for (const name of ['outside', 'through']) assert.notStrictEqual((await unpack(name)).code, 0, name);
    assert.ok(!fs.existsSync(at('escaped')));
});

test('a download goes on after a busy server and a cut line, and stops at once for a missing file', async () => {
    const [https, http] = [require('https'), require('http')];
    const linux = require(path.join(EXTENSION, 'lib/linux'));
    const whole = firmware(300000);
    const asked = [];
    const server = http.createServer((request, response) => {
        const from = Number((/bytes=(\d+)-/.exec(request.headers.range || '') || [0, 0])[1]);
        asked.push(from);
        if (request.url === '/missing') { response.writeHead(404).end(); return; }
        if (asked.length === 1) { response.writeHead(503).end(); return; }
        response.writeHead(from ? 206 : 200, { 'Content-Length': whole.length - from });
        if (asked.length === 2) response.write(whole.subarray(0, 100000), () => setTimeout(() => response.destroy(), 100));
        else response.end(whole.subarray(from));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const at = (name) => `http://127.0.0.1:${server.address().port}/${name}`;
    const { get } = https;
    https.get = http.get;
    try {
        const file = path.join(TMP, 'download');
        await linux.fetchTo(at('there'), file, whole.length, () => {}, [50, 300]);
        assert.ok(fs.readFileSync(file).equals(whole));
        assert.deepStrictEqual(asked, [0, 0, 100000]);
        await assert.rejects(linux.fetchTo(at('missing'), `${file}-2`, 10, () => {}, [50, 50]), /answered 404/);
        assert.strictEqual(asked.length, 4);
    } finally { https.get = get; server.close(); }
});

test('PlatformIO installs only the compilers that the chip and this system can use', async () => {
    const asked = async (platform, board, packages) => JSON.parse(good(await run('python3', ['-c', `
import json, sys
sys.path.insert(0, sys.argv[1])
import pio_arm64
pio_arm64.exists = lambda wanted: wanted != "~1.70201.0"

class Base:
    name, board, listed = json.loads(sys.argv[2])
    packages = property(lambda self: self.listed)
    def configure_default_packages(self, options, targets): pass
    def board_config(self, board): return {"build.mcu": board}

pio_arm64.patch(Base)
base = Base()
base.configure_default_packages({"board": base.board}, [])
print(json.dumps(base.packages))
`, path.join(EXTENSION, 'lib'), JSON.stringify([platform, board, packages])], { ...process.env, PYTHONDONTWRITEBYTECODE: '1' })));

    const both = { 'toolchain-xtensa-esp-elf': {}, 'toolchain-riscv32-esp': {}, 'tool-esptool': {} };
    const left = async (board) => Object.keys(await asked('espressif32', board, both));
    assert.deepStrictEqual(await left('esp32'), ['toolchain-xtensa-esp-elf', 'tool-esptool']);
    assert.deepStrictEqual(await left('esp32c3'), ['toolchain-riscv32-esp', 'tool-esptool']);
    assert.deepStrictEqual(await left('esp32s3'), Object.keys(both));
    assert.deepStrictEqual(Object.keys(await asked('other', 'esp32', both)), Object.keys(both));

    const gcc = async (version) => (await asked('ststm32', 'stm32f407vgt6', { 'toolchain-gccarmnoneeabi': { version } }))['toolchain-gccarmnoneeabi'].version;
    assert.strictEqual(await gcc('~1.70201.0'), '~1.90301.0');
    assert.strictEqual(await gcc('~1.120301.0'), '~1.120301.0');
});

// As in PlatformIO IDE 3.3.4.
const PIO_BUTTONS = 'class j{async onButtonClick(e){for(const t of e.commands){let e=t.args||[];Array.isArray(e)||(e=[e]);for(let t=0;t<e.length;t++)'
    + 'e[t]=await this._expandArgVariables(e[t]);await r().commands.executeCommand(t.id,...e)}}async _expandArgVariables(e){return e}}';

test('the PlatformIO extension is installed without the one that cannot run here', async () => {
    const at = (name) => path.join(TMP, name);
    const python = (script, ...args) => run('python3', ['-c', script, ...args], process.env);
    good(await python(`
import json, sys, zipfile
with zipfile.ZipFile(sys.argv[1], "w") as z:
    z.writestr("extension/package.json", json.dumps({"name": "ide", "extensionDependencies": ["ms-vscode.cpptools"]}))
    z.writestr("extension/main.js", "code")
    z.writestr("extension/dist/extension.js", 'i=["llvm-vs-code-extensions.vscode-clangd","vscode-openapi"],n=1;' + sys.argv[2])
    z.writestr("extension/node_modules/global-agent/dist/index.js", "exports.bootstrap = () => { throw new Error() }")
`, at('old.vsix'), PIO_BUTTONS));
    good(await run('python3', [path.join(EXTENSION, 'lib/vsix.py'), at('old.vsix'), at('new.vsix')], process.env));
    const read = 'import sys, zipfile; z = zipfile.ZipFile(sys.argv[1]); print(z.read("extension/main.js").decode(), z.read("extension/package.json").decode())';
    const list = good(await python('import sys, zipfile; print(zipfile.ZipFile(sys.argv[1]).read("extension/dist/extension.js").decode())', at('new.vsix')));
    assert.ok(list.startsWith('i=["vscode-openapi"],n=1;'), list);

    // A press of a button before its command is there, two more meanwhile, and one afterwards.
    const [known, ran] = [[], []];
    const vscode = { commands: { getCommands: async () => known, executeCommand: async (...a) => { assert.ok(known.includes(a[0])); ran.push(a.join(' ')); } } };
    const buttons = new Function('r', `${list.slice(list.indexOf(';') + 1)}\nreturn new j();`)(() => vscode);
    const press = () => buttons.onButtonClick({ commands: [{ id: 'pio.build', args: 'now' }] });
    const first = press();
    await Promise.all([press(), press()]);
    assert.deepStrictEqual(ran, []);
    known.push('pio.build');
    await first;
    assert.deepStrictEqual(ran, ['pio.build now']);
    await press();
    assert.strictEqual(ran.length, 2);
    const agent = await python('import sys, zipfile; print(zipfile.ZipFile(sys.argv[1]).read("extension/node_modules/global-agent/dist/index.js").decode())', at('new.vsix'));
    new Function('exports', `${good(agent)}\nexports.bootstrap();`)({});
    const text = good(await python(read, at('new.vsix')));
    assert.ok(text.startsWith('code '));
    assert.deepStrictEqual(JSON.parse(text.slice(5)), { name: 'ide' });
});

test('a command inside Debian starts without the libraries of the app', async () => {
    const at = (...p) => path.join(TMP, 'clean-env', ...p);
    const write = (file, text, mode) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, { mode }); };
    write(at('linux/debian/usr/bin/env'), '');
    write(at('linux/debian/usr/lib/aarch64-linux-gnu/ld-linux-aarch64.so.1'), '');
    write(at('bin/proot'), '#!/bin/sh\nfor a; do echo "$a"; done\n', 0o755);
    fs.mkdirSync(at('projects'));
    const env = { ...process.env, HOME: at('home'), PREFIX: at('usr'), VSCODROID_LINUX_DIR: at('linux'), VSCODROID_PROOT: at('bin/proot'), PROJECTS_DIR: at('projects') };
    const args = good(await run(process.execPath, [CLI, 'linux', 'run', '--', 'make'], env)).trim().split('\n');
    const first = args.indexOf('/usr/bin/env');
    assert.deepStrictEqual(args.slice(first - 3, first + 2),
        ['/usr/lib/ld-linux-aarch64.so.1', '--library-path', '/usr/lib/aarch64-linux-gnu', '/usr/bin/env', '-i']);
    assert.strictEqual(args.at(-1), 'make');
    // New projects of PlatformIO Home go where the editor can open them.
    assert.ok(args.includes(`PLATFORMIO_SETTING_PROJECTS_DIR=${at('projects')}`), args.join('\n'));
    assert.ok(!args.some((a) => /^(LD_PRELOAD|VSCODROID_LISTED)=/.test(a)), args.join('\n'));
});

test('what the hard links of a package lead to stays with PlatformIO, wherever the package is moved', async () => {
    const at = (...p) => path.join(TMP, 'links', ...p);
    const write = (file, text, mode) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, { mode }); };
    write(at('linux/debian/usr/bin/env'), '');
    write(at('bin/proot'), '#!/bin/sh\necho "[$PROOT_L2S_DIR]"\n', 0o755);
    const env = { ...process.env, HOME: at('home'), PREFIX: at('usr'), VSCODROID_LINUX_DIR: at('linux'), VSCODROID_PROOT: at('bin/proot') };
    delete env.PROOT_L2S_DIR;
    const links = at('home/.platformio/.links');
    assert.strictEqual(good(await run(process.execPath, [CLI, 'pio', 'pkg', 'install'], env)).trim(), `[${links}]`);
    assert.ok(fs.statSync(links).isDirectory());
    assert.strictEqual(good(await run(process.execPath, [CLI, 'linux', 'run', '--', 'make'], env)).trim(), '[]');
});

test('the compilers inside Debian load the include cache, and a newer one after an update', async () => {
    const at = (...p) => path.join(TMP, 'include-cache', ...p);
    const write = (file, text, mode) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, { mode }); };
    write(at('linux/debian/usr/bin/env'), '');
    write(at('bin/proot'), '#!/bin/sh\nfor a; do echo "$a"; done\n', 0o755);
    const kept = at('linux/debian/usr/local/lib/libinclude-cache.so');
    write(kept, 'of an older app');
    // The app's own, where this runs in the app.
    const own = path.join(path.dirname(process.execPath), 'libinclude-cache.so');
    const carried = fs.existsSync(own) ? own : at('lib/libinclude-cache.so');
    if (carried !== own) write(carried, 'of this app');
    const env = {
        ...process.env, HOME: at('home'), PREFIX: at('usr'), VSCODROID_LINUX_DIR: at('linux'), VSCODROID_PROOT: at('bin/proot'),
        TERMUX_APP__DATA_DIR: at(), LD_LIBRARY_PATH: [process.env.LD_LIBRARY_PATH, at('lib')].filter(Boolean).join(':'),
    };
    const start = async () => good(await run(process.execPath, [CLI, 'linux', 'run', '--', 'make'], env)).trim().split('\n');
    const args = await start();
    assert.ok(args.includes('LD_PRELOAD=/usr/local/lib/libinclude-cache.so'), args.join('\n'));
    const listed = args.find((a) => a.startsWith('VSCODROID_LISTED=')).split('=')[1].split(':');
    // Not shared storage, where a header is found by another spelling of its name too.
    assert.deepStrictEqual([listed.slice(0, 2), listed.includes(at()), listed.some((p) => /^\/(storage|sdcard)/.test(p))], [['/usr', '/opt'], true, false]);
    assert.ok(fs.readFileSync(kept).equals(fs.readFileSync(carried)));
    const { ino } = fs.statSync(kept);
    await start();
    assert.strictEqual(fs.statSync(kept).ino, ino, 'it is copied only when it is another');
    assert.deepStrictEqual(fs.readdirSync(path.dirname(kept)), ['libinclude-cache.so']);
});

test('a build inside Debian ends with the command or the terminal that started it', async () => {
    const at = (...p) => path.join(TMP, 'ends', ...p);
    const write = (file, text, mode) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, { mode }); };
    write(at('linux/debian/usr/bin/env'), '');
    // As proot does: deaf to every signal that ends a program but one.
    write(at('bin/proot'), `#!/bin/sh
case "$*" in *--help*) exit;; esac
trap '' TERM HUP INT
trap 'kill -9 $!; echo ended; exit 131' QUIT
sleep 20 & echo started; wait
`, 0o755);
    const env = { ...process.env, HOME: at('home'), PREFIX: at('usr'), VSCODROID_LINUX_DIR: at('linux'), VSCODROID_PROOT: at('bin/proot') };
    for (const signal of ['SIGTERM', 'SIGHUP']) {
        const child = spawn(process.execPath, [CLI, 'linux', 'run', '--', 'make'], { env, cwd: TMP });
        let output = '';
        child.stdout.on('data', (d) => { output += d; if (String(d).includes('started')) child.kill(signal); });
        const code = await new Promise((resolve) => child.on('close', resolve));
        assert.deepStrictEqual([output, code], ['started\nended\n', 131], signal);
    }
});

const GCC_SAYS = (target, ...folders) => `Using built-in specs.\nTarget: ${target}\ngcc version 14.2.1 20241119 (x) \n#include "..." search starts here:\n`
    + `#include <...> search starts here:\n${folders.map((f) => ` ${f}\n`).join('')}End of search list.\n# 0 "<stdin>"\n`;

test('a cross compiler\'s command is put into words that clangd knows', () => {
    assert.deepStrictEqual(split(`gcc -DA=\\"x\\" '-DB=c d' "-DE=\\"f g\\"" -Ia\\ b  -c m.c`), ['gcc', '-DA="x"', '-DB=c d', '-DE="f g"', '-Ia b', '-c', 'm.c']);
    assert.strictEqual(parseAnswer('sh: 1: arm-none-eabi-gcc: not found\n'), null);
    // GCC's own folder is left out: clangd has a <stdarg.h> of its own, and cannot read GCC's.
    const xtensa = parseAnswer(GCC_SAYS('xtensa-esp-elf', '/t/bin/../lib/gcc/xtensa-esp-elf/15.2.0/include', '/t/bin/../lib/gcc/xtensa-esp-elf/15.2.0/../../../../xtensa-esp-elf/include'));
    assert.deepStrictEqual(xtensa, { target: 'xtensa-esp-elf', version: '14.2.1', folders: ['/t/xtensa-esp-elf/include'] });
    const end = ['-Wno-unknown-warning-option', '-nostdlibinc', '-isystem', '/inc'];
    const seen = (target, ...words) => translate(['x-gcc', ...words], { target, version: '14.2.1', folders: ['/inc'] }).slice(1);
    assert.deepStrictEqual(seen('xtensa-esp-elf', '-mlongcalls', '-fno-tree-switch-conversion', '-fno-rtti', '-DM=-mlongcalls', '-c', 'm.c'),
        ['--target=xtensa-esp-elf', '-fgnuc-version=14.2.1', '-fno-rtti', '-DM=-mlongcalls', '-c', 'm.c', ...end]);
    assert.deepStrictEqual(seen('arm-none-eabi', '-mcpu=cortex-m4', '-mthumb', '-mslow-flash-data', '--specs=nano.specs', '-fshort-enums', '-ffunction-sections'),
        ['--target=arm-none-eabi', '-fgnuc-version=14.2.1', '-mcpu=cortex-m4', '-mthumb', '-fshort-enums', ...end]);
    assert.deepStrictEqual(seen('riscv32-esp-elf', '-march=rv32imafc_zicsr_xespv2p1', '-mabi=ilp32f'),
        ['--target=riscv32-esp-elf', '-fgnuc-version=14.2.1', '-march=rv32imafc_zicsr', '-mabi=ilp32f', ...end]);
});

test('a build inside Debian leaves commands that clangd can follow outside', async () => {
    const at = (...p) => path.join(fs.realpathSync(TMP), 'clangd', ...p);
    const write = (file, text, mode) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, { mode }); };
    write(at('linux/debian/usr/bin/env'), '');
    write(at('linux/debian/usr/include/newlib/string.h'), '');
    fs.mkdirSync(at('linux/debian/etc'));
    fs.mkdirSync(at('linux/debian/usr/lib/arm-none-eabi'), { recursive: true });
    // Two links, one from Debian's root, as its packages leave them.
    fs.symlinkSync('/etc/headers', at('linux/debian/usr/lib/arm-none-eabi/include'));
    fs.symlinkSync('../usr/include/newlib', at('linux/debian/etc/headers'));
    // The folder's other name, which Android's own environment uses.
    const alias = path.join(TMP, 'clangd-alias');
    fs.symlinkSync(at(), alias);
    // ESP-IDF keeps the options in a file next to the build.
    write(at('cflags'), '-mthumb\n"-specs=/a b/pico.specs"\n');
    const command = (compiler, file) => ({ directory: `${alias}/project`, file, command: `${compiler} @../cflags -I${alias}/inc -c ${file}` });
    const written = [command('/usr/bin/arm-none-eabi-gcc', 'a.c'), command('/usr/bin/arm-none-eabi-g++', 'b.cpp'), command('/usr/bin/gcc', 'c.c')];
    write(at('says'), GCC_SAYS('arm-none-eabi', '/usr/lib/gcc/arm-none-eabi/14.2.1/../../../arm-none-eabi/include'));
    write(at('commands'), JSON.stringify(written));
    // Stands in for the build at the first call, and for the compilers, asked together, at the second.
    write(at('bin/proot'), `#!/bin/sh
case "$*" in
    *--help*) ;;
    *@@ask*) echo x >> '${at('asked')}'; for i in 1 2; do echo @@ask; cat '${at('says')}'; done ;;
    *) mkdir -p build/Debug; cp '${at('commands')}' build/Debug/compile_commands.json; exit 3 ;;
esac
`, 0o755);
    fs.mkdirSync(at('project'));
    const env = { ...process.env, HOME: at('home'), PREFIX: at('usr'), VSCODROID_LINUX_DIR: at('linux'), VSCODROID_PROOT: at('bin/proot') };
    env.TERMUX_APP__DATA_DIR = alias;
    const result = await run(process.execPath, [CLI, 'linux', 'run', '--', 'make'], env, at('project'));
    assert.strictEqual(result.code, 3, 'the exit code is the one of the build');
    const wanted = (compiler, file) => ({ directory: at('project'), file, arguments: [compiler, '--target=arm-none-eabi', '-fgnuc-version=14.2.1', '-mthumb', `-I${at('inc')}`, '-c', file,
        '-Wno-unknown-warning-option', '-nostdlibinc', '-isystem', at('linux/debian/usr/include/newlib')] });
    // Where the preset put it, and where clangd looks.
    for (const place of ['build/Debug', 'build']) {
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(at('project', place, 'compile_commands.json'), 'utf8')),
            [wanted('/usr/bin/arm-none-eabi-gcc', 'a.c'), wanted('/usr/bin/arm-none-eabi-g++', 'b.cpp'), written[2]]);
    }
    assert.strictEqual(fs.readFileSync(at('asked'), 'utf8'), 'x\n');
});

test('a build with PlatformIO tells clangd once, and again after a change of platformio.ini', async () => {
    const at = (...p) => path.join(TMP, 'describe', ...p);
    const write = (file, text, mode) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, { mode }); };
    write(at('linux/debian/usr/bin/env'), '');
    write(at('project/platformio.ini'), '');
    write(at('bin/proot'), `#!/bin/sh
case "$*" in
    *--help*) ;;
    *compiledb*) echo described; echo '[]' > compile_commands.json ;;
    *) echo built ;;
esac
`, 0o755);
    const env = { ...process.env, HOME: at('home'), PREFIX: at('usr'), VSCODROID_LINUX_DIR: at('linux'), VSCODROID_PROOT: at('bin/proot') };
    const build = async (...more) => good(await run(process.execPath, [CLI, 'pio', 'run', ...more], env, at('project'))).split('\n').filter((l) => /^(built|described)$/.test(l)).join();
    assert.strictEqual(await build(), 'built', 'without clangd');
    write(at('usr/bin/clangd'), '');
    assert.strictEqual(await build('-t', 'clean'), 'built');
    assert.strictEqual(await build(), 'built,described');
    assert.strictEqual(await build(), 'built');
    const later = new Date(Date.now() + 60000);
    fs.utimesSync(at('project/platformio.ini'), later, later);
    assert.strictEqual(await build(), 'built,described');
});

test('a build that went well deletes what PlatformIO has unpacked, and nothing it may be unpacking', async () => {
    const at = (...p) => path.join(TMP, 'tidy', ...p);
    const write = (file, text, mode) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, { mode }); };
    const downloads = at('home/.platformio/.cache/downloads');
    write(at('linux/debian/usr/bin/env'), '');
    write(at('project/platformio.ini'), '');
    write(at('bin/proot'), '#!/bin/sh\ncase "$*" in *--help*) ;; *broken*) exit 1 ;; esac\n', 0o755);
    for (const name of ['old.tar.gz', 'new.tar.gz', 'usage.db']) write(path.join(downloads, name), name);
    for (const name of ['old.tar.gz', 'usage.db']) fs.utimesSync(path.join(downloads, name), 1, 1);
    const env = { ...process.env, HOME: at('home'), PREFIX: at('usr'), VSCODROID_LINUX_DIR: at('linux'), VSCODROID_PROOT: at('bin/proot') };
    assert.notStrictEqual((await run(process.execPath, [CLI, 'pio', 'run', '-e', 'broken'], env, at('project'))).code, 0);
    assert.strictEqual(fs.readdirSync(downloads).length, 3, 'after a build that failed nothing goes');
    good(await run(process.execPath, [CLI, 'pio', 'run'], env, at('project')));
    assert.deepStrictEqual(fs.readdirSync(downloads), ['new.tar.gz']);
});

test('what make would do is read as a list of commands', () => {
    const gcc = 'arm-none-eabi-gcc -c -mthumb -DUSE_HAL_DRIVER -ICore/Inc -MMD -MP -MF"build/main.d" -Wa,-a,-alms=build/main.lst';
    const text = ["make: Entering directory '/p'", 'mkdir build', `${gcc} Core/Src/main.c -o build/main.o`, 'arm-none-eabi-gcc -x assembler-with-cpp -c startup.s -o build/startup.o',
        "make[1]: Entering directory '/p/lib'", 'arm-none-eabi-g++ -c \\', '  -include all.c ../b.cpp -o b.o', 'gcc -c host.c', "make[1]: Leaving directory '/p/lib'",
        'arm-none-eabi-gcc -c c.c', 'arm-none-eabi-gcc build/main.o -o build/p.elf', 'arm-none-eabi-size build/p.elf', "make: Leaving directory '/p'"].join('\n');
    assert.deepStrictEqual(printed(text, '/p').map((e) => [e.directory, e.file, e.arguments.length]), [['/p', '/p/Core/Src/main.c', 12], ['/p/lib', '/p/b.cpp', 7], ['/p', '/p/c.c', 3]]);
    assert.strictEqual(printed(text, '/p')[0].arguments[7], '-MFbuild/main.d');
});

test('a build with make tells clangd once, and again after a change of the Makefile', async () => {
    const at = (...p) => path.join(TMP, 'describe-make', ...p);
    const write = (file, text, mode) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, { mode }); };
    write(at('linux/debian/usr/bin/env'), '');
    write(at('project/Makefile'), '');
    write(at('usr/bin/clangd'), '');
    write(at('says'), GCC_SAYS('arm-none-eabi', '/usr/include/newlib'));
    write(at('bin/proot'), `#!/bin/sh
case "$*" in
    *--help*) ;;
    *@@ask*) echo @@ask; cat '${at('says')}' ;;
    *-nBw*) echo asked >> '${at('log')}'; echo 'arm-none-eabi-gcc -c main.c -o main.o' ;;
esac
`, 0o755);
    const env = { ...process.env, HOME: at('home'), PREFIX: at('usr'), VSCODROID_LINUX_DIR: at('linux'), VSCODROID_PROOT: at('bin/proot') };
    delete env.TERMUX_APP__DATA_DIR;
    const asked = async (...command) => {
        fs.writeFileSync(at('log'), '');
        good(await run(process.execPath, [CLI, 'linux', 'run', '--', ...command], env, at('project')));
        return fs.readFileSync(at('log'), 'utf8').split('asked').length - 1;
    };
    assert.strictEqual(await asked('cmake', '--version'), 0, 'another command');
    assert.strictEqual(await asked('/bin/sh', '-ec', 'make -j "$1"', 'build', '3'), 1, 'the Build button');
    const [entry] = JSON.parse(fs.readFileSync(at('project/compile_commands.json'), 'utf8'));
    assert.deepStrictEqual([entry.file, entry.arguments[1]], [path.join(fs.realpathSync(at('project')), 'main.c'), '--target=arm-none-eabi']);
    assert.strictEqual(await asked('make'), 0, 'the same Makefile');
    const later = new Date(Date.now() + 60000);
    fs.utimesSync(at('project/Makefile'), later, later);
    assert.strictEqual(await asked('make', '-j4'), 1, 'a changed one');
});

/** The extension in an editor of cardboard: what it shows and runs, and its events to call. */
function editor(folders) {
    const shown = new Set(), ran = [], on = {}, event = (name) => (run) => { on[name] = run; return {}; };
    const vscode = {
        StatusBarAlignment: { Left: 1 }, l10n: { t: (s) => s }, commands: { registerCommand: () => ({}), executeCommand: (name) => ran.push(name) },
        extensions: { all: [], onDidChange: event('extensions'), getExtension: (id) => vscode.extensions.all.find((e) => e.id === id) },
        workspace: { workspaceFolders: folders, onDidChangeWorkspaceFolders: event('folders'), getWorkspaceFolder: (uri) => vscode.workspace.workspaceFolders.find((f) => uri.fsPath.startsWith(f.uri.fsPath + path.sep)) },
        window: { onDidChangeActiveTextEditor: event('editor'), onDidEndTerminalShellExecution: event('terminal'), createStatusBarItem: (id) => ({ show: () => shown.add(id), hide: () => shown.delete(id) }) },
        tasks: { onDidEndTaskProcess: event('task') },
    };
    const Module = require('module'), load = Module._load, file = path.join(EXTENSION, 'extension.js');
    Module._load = function (name, ...rest) { return name === 'vscode' ? vscode : load.call(this, name, ...rest); };
    delete require.cache[require.resolve(file)];
    try { require(file).activate({ subscriptions: [] }); } finally { Module._load = load; }
    return { vscode, shown, ran, on };
}
function project(name, mark) {
    const dir = path.join(TMP, name);
    fs.mkdirSync(path.join(dir, 'build'), { recursive: true });
    fs.writeFileSync(path.join(dir, mark), '');
    return { uri: { fsPath: dir, scheme: 'file' } };
}

test('clangd starts again when a build changed what it reads, and only then', () => {
    const cmake = project('told', 'CMakeLists.txt'), { vscode, ran, on } = editor([cmake]);
    const clangd = { id: 'llvm-vs-code-extensions.vscode-clangd', isActive: false };
    let clock = 1e9;
    const build = (text, place = 'build') => { const at = path.join(cmake.uri.fsPath, place, 'compile_commands.json'); fs.writeFileSync(at, text); clock += 60; fs.utimesSync(at, clock, clock); };
    const restarts = (event) => { ran.length = 0; on[event](); return ran.join(); };
    assert.strictEqual(restarts('task'), '', 'a build that wrote nothing');
    build('[]'); assert.strictEqual(restarts('task'), '', 'no clangd');
    vscode.extensions.all = [clangd];
    build('[1]'); assert.strictEqual(restarts('task'), '', 'a clangd that no file started');
    clangd.isActive = true;
    build('[2]'); assert.strictEqual(restarts('task'), 'clangd.restart', 'the first build');
    build('[2]'); assert.strictEqual(restarts('task'), '', 'the same again');
    build('[3]'); assert.strictEqual(restarts('terminal'), 'clangd.restart', 'other flags, from the terminal');
    build('[4]', ''); assert.strictEqual(restarts('task'), 'clangd.restart', 'where PlatformIO writes it');
    assert.strictEqual(restarts('editor'), '', 'another file');
});

test('the buttons stay in a CMake project when PlatformIO brings its own', () => {
    const pio = project('buttons-pio', 'platformio.ini'), cmake = project('buttons-cmake', 'CMakeLists.txt');
    const { vscode, shown, on } = editor([]);
    const after = (name, change) => { change(); on[name](); return shown.size; };
    const edit = (folder, name) => { vscode.window.activeTextEditor = { document: { uri: { scheme: 'file', fsPath: path.join(folder.uri.fsPath, name) } } }; };
    assert.strictEqual(shown.size, 0, 'no folder');
    assert.strictEqual(after('folders', () => { vscode.workspace.workspaceFolders = [pio]; }), 3, 'PlatformIO without its extension');
    assert.strictEqual(after('extensions', () => { vscode.extensions.all = [{ id: 'platformio.platformio-ide' }]; }), 0, 'PlatformIO with its extension');
    assert.strictEqual(after('folders', () => { vscode.workspace.workspaceFolders = [cmake]; }), 3, 'CMake beside that extension');
    assert.strictEqual(after('folders', () => { vscode.workspace.workspaceFolders = [pio, cmake]; }), 0, 'both, no file open');
    assert.strictEqual(after('editor', () => edit(cmake, 'main.c')), 3, 'both, a file of the CMake project');
    assert.strictEqual(after('editor', () => edit(pio, 'main.cpp')), 0, 'both, a file of the PlatformIO project');
});

test('the PlatformIO extension finds the installed Core through the Python on PATH', async () => {
    const at = (...p) => path.join(TMP, 'pio-ide', ...p);
    const write = (file, text, mode) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, { mode }); };
    write(at('linux/debian/usr/bin/env'), '');
    write(at('linux/debian/opt/platformio/lib/python3.13/site-packages/platformio-6.2.0.dist-info/METADATA'), '');
    write(at('linux/state.json'), JSON.stringify({ sets: ['platformio'] }));
    write(at('bin/proot'), '#!/bin/sh\n', 0o755);
    write(at('bin/droidflash'), '#!/bin/sh\nfor a; do echo "$a"; done\n', 0o755);
    write(at('bin/pio'), '#!/bin/sh\necho pio "$@"\n', 0o755);
    const env = {
        ...process.env, HOME: at('home'), PREFIX: at('usr'), PATH: `${at('bin')}:${process.env.PATH}`,
        VSCODROID_LINUX_DIR: at('linux'), VSCODROID_PROOT: at('bin/proot'), PYTHONDONTWRITEBYTECODE: '1',
    };
    delete env.PYTHONNOUSERSITE;
    const python = (...args) => run('python3', args, env);

    good(await run(process.execPath, [CLI, 'pio', '--help'], env));
    // What the extension runs, in its order: the version, a script on the Core's modules, a command.
    assert.strictEqual(good(await python('-c', 'import platformio; print(platformio.__version__)')), '6.2.0\n');
    const script = 'from platformio.public import ProjectConfig';
    assert.deepStrictEqual(good(await python('-c', script, 'a b')).trim().split('\n'),
        ['linux', 'run', '--', '/opt/platformio/bin/python', '-c', script, 'a b']);
    assert.strictEqual(good(await python('-m', 'platformio', '-c', 'vscode', 'run')), 'pio -c vscode run\n');

    // One the person installed there is theirs.
    const [own] = fs.globSync(at('home/.local/lib/python3*/site-packages/platformio/__init__.py'));
    fs.writeFileSync(own, '__version__ = "own"\n');
    good(await run(process.execPath, [CLI, 'pio', '--help'], env));
    assert.strictEqual(fs.readFileSync(own, 'utf8'), '__version__ = "own"\n');
});

(async () => {
    const wanted = process.argv[2];
    let failed = 0;
    let ran = 0;
    for (const { name, run: body } of tests) {
        if (wanted && !name.includes(wanted)) continue;
        ran++;
        const began = Date.now();
        try { await body(); console.log(`ok   ${name} (${Date.now() - began} ms)`); } catch (error) { failed++; console.log(`FAIL ${name}\n${error.stack}`); }
    }
    console.log(`${ran - failed} of ${ran} passed`);
    process.exit(failed || !ran ? 1 : 0);
})();
