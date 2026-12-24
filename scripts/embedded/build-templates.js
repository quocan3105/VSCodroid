#!/usr/bin/env node
/**
 * Builds the project templates with the real compilers and uploads them to simulated boards.
 *
 *     node scripts/embedded/build-templates.js [template...]
 *
 * The one check that goes the whole way a person does: `droidflash linux install` fetches
 * the Debian and the compilers, `pio run` fetches a platform and builds, and the upload is
 * read back out of the board's flash. It downloads about 2 GB, so it is not among the
 * self-checks lint.yml runs. Needs arm64 Linux, proot, a C compiler,
 * and what test-embedded.js needs.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { spawn, spawnSync } = require('child_process');

const { newestExtensionDir } = require('../lib/bundled-extension');

const EXTENSION = newestExtensionDir('vscodroid.vscodroid-embedded-');
const CLI = path.join(EXTENSION, 'cli.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'templates-'));
const BUILD = 'cmake -S . -B build -G Ninja && cmake --build build';
const NATIVE = path.join(TMP, 'native');
const CACHE = 'libinclude-cache.so';

const TEMPLATES = {
    'pio-stm32f407': { set: 'platformio', board: { probe: 'STM32F407VG' }, image: '.pio/build/stm32f407/firmware.bin', at: 0, steps: [['pio', 'run', '-t', 'upload'], ['pio', 'run', '-t', 'compiledb']], commands: 'compile_commands.json' },
    'pio-esp32': { set: 'platformio', board: { serial: 'cp210x', board: 'esp32' }, image: '.pio/build/esp32/firmware.bin', at: 0x10000, steps: [['pio', 'run', '-t', 'upload'], ['pio', 'run', '-t', 'compiledb']], commands: 'compile_commands.json' },
    'stm32f407-cmake': { set: 'stm32', board: { probe: 'STM32F407VG' }, image: 'build/firmware.bin', at: 0, steps: [['linux', 'run', '--', '/bin/sh', '-ec', BUILD], ['stm32', 'build/firmware.elf']], commands: 'build/compile_commands.json' },
};

const env = {
    ...process.env,
    HOME: path.join(TMP, 'home'),
    PREFIX: path.join(TMP, 'usr'),
    TMPDIR: TMP,
    VSCODROID_LINUX_BIND: TMP,
    VSCODROID_LINUX_DIR: process.env.VSCODROID_LINUX_DIR || path.join(TMP, 'linux'),
    VSCODROID_PROOT: process.env.VSCODROID_PROOT || '/usr/bin/proot',
    // Where the app has its own libraries, and here the one that the compilers inside load first.
    LD_LIBRARY_PATH: [NATIVE, process.env.LD_LIBRARY_PATH].filter(Boolean).join(':'),
};

function tool(args, cwd, more = {}) {
    console.log(`\n$ ${args.join(' ')}`);
    const started = Date.now();
    // The tool talks to the simulator, which is a process of its own, so waiting here is fine.
    const { status, error } = spawnSync(process.execPath, [CLI, ...args], { cwd, env: { ...env, ...more }, stdio: ['ignore', 'inherit', 'inherit'] });
    if (error) throw error;
    assert.strictEqual(status, 0, `${args.join(' ')} ended with ${status}`);
    console.log(`(${Math.round((Date.now() - started) / 1000)} s)`);
}

/** clangd runs outside, so that is where the C library's headers have to be, for every file. */
function followable(file) {
    for (const { file: source, arguments: words = [] } of JSON.parse(fs.readFileSync(file, 'utf8'))) {
        const folders = words.filter((_, i) => words[i - 1] === '-isystem');
        assert.ok(words.some((w) => w.startsWith('--target=')) && folders.some((f) => fs.existsSync(path.join(f, 'string.h'))),
            `clangd would not find <string.h> for ${source}: ${words.join(' ')}`);
    }
}

async function check(name) {
    const { board, image, at, steps, commands } = TEMPLATES[name];
    const dir = path.join(TMP, name);
    fs.cpSync(path.join(EXTENSION, 'templates', name), dir, { recursive: true });
    const socket = path.join(TMP, `${name}.sock`);
    const simulator = spawn('python3', [path.join(__dirname, 'simulator.py'), socket, JSON.stringify([board])], { stdio: ['pipe', 'pipe', 'inherit'] });
    try {
        const lines = readline.createInterface({ input: simulator.stdout })[Symbol.asyncIterator]();
        const ask = async (question) => { if (question) simulator.stdin.write(`${question}\n`); return (await lines.next()).value; };
        assert.strictEqual(await ask(), 'ready');
        for (const step of steps) tool(step, dir, { VSCODROID_USB_SOCKET: socket });
        assert.ok(fs.existsSync(path.join(env.VSCODROID_LINUX_DIR, 'debian/usr/local/lib', CACHE)), 'the compilers ran without the include cache');
        const built = fs.readFileSync(path.join(dir, image));
        const flashed = Buffer.from(await ask(`read 0 ${at} ${built.length}`), 'hex');
        const [{ violations }] = JSON.parse(await ask('report'));
        assert.deepStrictEqual(violations, [], 'the upload did something the chip would refuse');
        assert.ok(flashed.equals(built), `${name}: the flash does not hold what was built`);
        followable(path.join(dir, commands));
        console.log(`ok   ${name}: ${built.length} bytes built, uploaded and read back`);
    } finally { simulator.kill('SIGKILL'); }
}

(async () => {
    const names = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(TEMPLATES);
    for (const dir of [env.HOME, env.PREFIX, NATIVE]) fs.mkdirSync(dir, { recursive: true });
    const cc = spawnSync('cc', ['-shared', '-fPIC', '-O2', '-ffreestanding', '-fno-stack-protector', '-o', path.join(NATIVE, CACHE),
        path.join(__dirname, '../include-cache.c')], { stdio: 'inherit' });
    assert.strictEqual(cc.status, 0, 'the include cache was not built');
    tool(['linux', 'install', ...new Set(names.map((name) => TEMPLATES[name].set))], TMP);
    for (const name of names) await check(name);
})().catch((error) => { console.error(error.stack || error); process.exitCode = 1; });
