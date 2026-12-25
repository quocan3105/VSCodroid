'use strict';
/**
 * A small Debian beside the app, for the compilers that exist only for desktop Linux.
 *
 * PlatformIO downloads its toolchains built against GNU's C library, which Android does
 * not have, and starts them from storage, which Android does not allow. proot answers
 * both: it runs a program under a root directory of its own without being root. Paths in
 * the app's storage are the same inside and out, so an error message is a link that
 * opens and an include path means the same file to the editor.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const { spawn } = require('child_process');

/**
 * Debian 13, the image Docker's own `debian:trixie-slim` is made of. Named by commit, so
 * the bytes cannot change behind the address, and checked against the digest regardless.
 */
const ROOTFS = {
    arm64: {
        url: 'https://raw.githubusercontent.com/debuerreotype/docker-debian-artifacts/c6456e3451089a15330de6fa33c75d47fa1ef247/trixie/slim/oci/blobs/rootfs.tar.gz',
        sha256: '9ecb652be573c707bd41b8b97f2597c2edd52a5ca421b966f5c8fc8a118ba6ed',
        size: 30284291,
    },
};

/** What can be put into it. Sizes are what each takes once installed, for the question before. */
const SETS = {
    platformio: {
        title: 'PlatformIO Core', megabytes: 250,
        packages: ['ca-certificates', 'git', 'python3', 'python3-venv'],
        then: 'python3 -m venv /opt/platformio && /opt/platformio/bin/pip install --no-cache-dir --disable-pip-version-check "platformio>=6.1,<7"',
        proof: '/opt/platformio/bin/pio --version',
    },
    stm32: {
        title: 'Arm GCC, CMake and Ninja', megabytes: 1400,
        packages: ['ca-certificates', 'cmake', 'gcc-arm-none-eabi', 'libnewlib-arm-none-eabi', 'libstdc++-arm-none-eabi-newlib', 'make', 'ninja-build'],
        proof: 'arm-none-eabi-gcc --version | head -1',
    },
};

const base = () => process.env.VSCODROID_LINUX_DIR
    || path.join(process.env.PREFIX ? path.dirname(process.env.PREFIX) : os.homedir(), 'linux');
const rootfs = () => path.join(base(), 'debian');
const stateFile = () => path.join(base(), 'state.json');

function readState() {
    try { return JSON.parse(fs.readFileSync(stateFile(), 'utf8')); } catch { return { sets: [] }; }
}

function writeState(state) {
    fs.writeFileSync(`${stateFile()}.tmp`, JSON.stringify(state));
    fs.renameSync(`${stateFile()}.tmp`, stateFile());
}

const has = (set) => readState().sets.includes(set);

/** One of the programs in nativeLibraryDir, the only place Android runs a program from. */
function native(file, plain) {
    const places = [path.dirname(process.execPath), ...(process.env.LD_LIBRARY_PATH || '').split(':')].filter(Boolean);
    for (const place of places) if (fs.existsSync(path.join(place, file))) return path.join(place, file);
    for (const place of (process.env.PATH || '').split(':')) if (plain && fs.existsSync(path.join(place, plain))) return path.join(place, plain);
    return null;
}

function proot() {
    const program = process.env.VSCODROID_PROOT || native('libproot.so', 'proot');
    if (!program) throw new Error('This version of VSCodroid does not carry proot, which the Linux tools need.');
    return program;
}

const readable = (file) => { try { fs.readFileSync(file); return true; } catch { return false; } };

/** Stand-ins for what Android hides in /proc from an app, and Linux programs read without asking. */
function procStandIns() {
    const dir = path.join(base(), 'proc');
    const files = {
        loadavg: '0.10 0.10 0.10 1/100 1000\n',
        stat: `cpu  1000 0 1000 100000 0 0 0 0 0 0\n${os.availableParallelism ? Array.from({ length: os.availableParallelism() }, (_, i) => `cpu${i} 100 0 100 10000 0 0 0 0 0 0\n`).join('') : ''}btime 1700000000\nprocesses 1000\nprocs_running 1\nprocs_blocked 0\n`,
        uptime: '1000.00 8000.00\n',
        version: 'Linux version 6.1.0-vscodroid (vscodroid) #1 SMP PREEMPT\n',
        vmstat: 'nr_free_pages 100000\n',
    };
    const binds = [];
    for (const [name, text] of Object.entries(files)) {
        if (readable(`/proc/${name}`)) continue;
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, name), text);
        binds.push(`${path.join(dir, name)}:/proc/${name}`);
    }
    return binds;
}

let help;
async function supports(flag) {
    if (help === undefined) help = (await capture(proot(), ['--help'], { env: hostEnv() })).output;
    return help.includes(flag);
}

function capture(command, args, options) {
    return new Promise((resolve) => {
        let output = '';
        const child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
        child.stdout.on('data', (d) => { output += d; });
        child.stderr.on('data', (d) => { output += d; });
        child.on('error', (e) => resolve({ code: 127, output: e.message }));
        child.on('close', (code) => resolve({ code, output }));
    });
}

/**
 * What proot itself runs with. The terminal's exec interceptor would get between it and the kernel.
 *
 * `links` is a folder for what hard links lead to. Android has none, and proot makes symbolic ones
 * that name their place in full: a compiler unpacked in one folder, moved to another, and the first
 * deleted, is left with links to nothing. In one folder that never moves they last. It belongs to
 * whoever installs, so that it is deleted with what it holds and not with Debian.
 */
function hostEnv(links) {
    const env = { ...process.env };
    delete env.LD_PRELOAD;
    if (links) {
        fs.mkdirSync(links, { recursive: true, mode: 0o700 });
        env.PROOT_L2S_DIR = links;
    }
    const loader = native('libproot-loader.so');
    if (loader) env.PROOT_LOADER = loader;
    env.PROOT_TMP_DIR = path.join(base(), 'tmp');
    return env;
}

/** The app's storage under both names Android has for it, and shared storage where it can be read. */
function sharedPaths() {
    const wanted = [
        process.env.TERMUX_APP__DATA_DIR, process.env.TERMUX_APP__LEGACY_DATA_DIR,
        process.env.PREFIX ? null : os.homedir(), '/storage', '/sdcard', '/system', '/apex',
        ...(process.env.VSCODROID_LINUX_BIND || '').split(':'),
    ];
    return [...new Set(wanted.filter((p) => p && fs.existsSync(p)))];
}

const within = (dir, places) => places.some((p) => dir === p || dir.startsWith(`${p}/`));

/** The name outside of a path inside. Links are followed here, as one inside may begin at Debian's own root. */
function outside(inside) {
    const places = sharedPaths();
    const parts = (p) => p.split('/').filter(Boolean);
    let left = parts(inside);
    let done = '/';
    for (let links = 0; left.length && links < 40;) {
        const next = path.posix.join(done, left.shift());
        if (within(next, places)) return path.posix.join(next, ...left);
        let link = null;
        try { link = fs.readlinkSync(path.join(rootfs(), next)); } catch { /* Not a link. */ }
        if (link === null) { done = next; continue; }
        links++;
        if (link.startsWith('/')) done = '/';
        left = [...parts(link), ...left];
    }
    return path.join(rootfs(), done);
}

async function prootArgs(cwd) {
    const root = rootfs();
    const places = sharedPaths();
    const args = ['-0', '-r', root];
    // In Termux's proot, which the app carries, and not in every other one.
    for (const flag of ['--kill-on-exit', '--link2symlink', '--sysvipc']) if (await supports(flag)) args.push(flag);
    if (args.includes('--link2symlink')) args.push('-L');
    if (process.env.VSCODROID_PROOT_QEMU) args.push('-q', process.env.VSCODROID_PROOT_QEMU);
    const binds = ['/dev', '/proc', '/sys', ...places, `${path.join(base(), 'shm')}:/dev/shm`, ...procStandIns()];
    if (!fs.existsSync('/dev/fd')) binds.push('/proc/self/fd:/dev/fd');
    ['stdin', 'stdout', 'stderr'].forEach((name, i) => {
        if (!fs.existsSync(`/dev/${name}`) && fs.existsSync(`/proc/self/fd/${i}`)) binds.push(`/proc/self/fd/${i}:/dev/${name}`);
    });
    for (const bind of binds) args.push('-b', bind);
    args.push('-w', within(cwd, places) ? cwd : '/root');
    return args;
}

/**
 * What cc1 and cc1plus load first, or null. It lists each include folder once, instead of asking
 * proot whether each header is in each (scripts/include-cache.c). It is kept inside,
 * where the app's own libraries cannot be seen, and renamed into place because a compiler that
 * runs has the old one open.
 */
function includeCache() {
    const inside = '/usr/local/lib/libinclude-cache.so', kept = path.join(rootfs(), inside), carried = native('libinclude-cache.so');
    try {
        const is = carried && fs.readFileSync(carried);
        if (is && !(fs.existsSync(kept) && is.equals(fs.readFileSync(kept)))) {
            fs.writeFileSync(`${kept}.${process.pid}`, is);
            fs.renameSync(`${kept}.${process.pid}`, kept);
        }
    } catch { /* It saves time, and nothing needs it. */ }
    return fs.existsSync(kept) ? inside : null;
}

/** The environment inside: its own, and of the app's only what still means something there. */
function guestEnv(extra) {
    const env = {
        HOME: '/root', USER: 'root', LOGNAME: 'root', TMPDIR: '/tmp', LANG: 'C.UTF-8', SHELL: '/bin/bash',
        TERM: process.env.TERM || 'xterm-256color',
        PATH: '/opt/platformio/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
        DEBIAN_FRONTEND: 'noninteractive',
        // Outside the root, at the path the editor sees too, so it can follow an include into a framework.
        PLATFORMIO_CORE_DIR: path.join(os.homedir(), '.platformio'),
        PLATFORMIO_SETTING_ENABLE_TELEMETRY: 'no',
        // For clangd, in the projects that do not ask for it themselves.
        CMAKE_EXPORT_COMPILE_COMMANDS: 'ON',
    };
    // Where PlatformIO Home puts a new project. Its own choice is in /root, and the editor sees no such folder.
    const projects = process.env.PROJECTS_DIR;
    if (projects && fs.existsSync(projects)) env.PLATFORMIO_SETTING_PROJECTS_DIR = projects;
    const cache = includeCache();
    if (cache) {
        env.LD_PRELOAD = cache;
        // Not shared storage, where foo.h is also Foo.h, nor a folder that has mounts in it, which no list shows.
        env.VSCODROID_LISTED = ['/usr', '/opt', ...sharedPaths().filter((p) => !/^\/(?:storage|sdcard|system|apex)$/.test(p))].join(':');
    }
    for (const [key, value] of Object.entries(process.env)) {
        // The proxies are the app's own, which resolves names the way Android does.
        if (/^(PLATFORMIO_|https?_proxy$|no_proxy$|PIP_INDEX_URL$|COLORTERM$|FORCE_COLOR$|CMAKE_|CC$|CXX$)/i.test(key)) env[key] = value;
    }
    return { ...env, ...extra };
}

/**
 * `env -i`, started by Debian's own loader. proot needs the app's LD_LIBRARY_PATH, and what it
 * starts first still has it: the app's libraries are at the same path inside, among them a
 * libc.so.6 that only stands in for GNU's, and with that one `env` does not start.
 */
function cleanEnv() {
    const loader = '/usr/lib/ld-linux-aarch64.so.1';
    const own = fs.existsSync(path.join(rootfs(), 'usr/lib/aarch64-linux-gnu/ld-linux-aarch64.so.1'))
        ? [loader, '--library-path', '/usr/lib/aarch64-linux-gnu'] : [];
    return [...own, '/usr/bin/env', '-i'];
}

/** Starts `command` inside and resolves with its exit code. `links`: see hostEnv. */
async function run(command, { cwd = process.cwd(), env = {}, stdio = 'inherit', onOutput, links } = {}) {
    if (!fs.existsSync(path.join(rootfs(), 'usr/bin/env'))) {
        throw new Error('The Linux tools are not installed. Run: droidflash linux install platformio');
    }
    const inside = Object.entries(guestEnv(env)).map(([k, v]) => `${k}=${v}`);
    const args = [...(await prootArgs(cwd)), ...cleanEnv(), ...inside, ...command];
    return new Promise((resolve, reject) => {
        const child = spawn(proot(), args, { cwd: fs.existsSync(cwd) ? cwd : '/', env: hostEnv(links), stdio: onOutput ? ['ignore', 'pipe', 'pipe'] : stdio });
        if (onOutput) for (const s of [child.stdout, child.stderr]) s.on('data', (d) => onOutput(d.toString()));
        // Ctrl+C reaches the whole group from the terminal; proot ends its children, and then this.
        const wait = () => {};
        process.on('SIGINT', wait);
        // Of the signals that end a program, proot takes this one alone, and ends what runs in it first.
        const stop = () => child.kill('SIGQUIT');
        const ends = ['SIGTERM', 'SIGHUP'];
        for (const signal of ends) process.on(signal, stop);
        const over = () => { process.off('SIGINT', wait); for (const signal of ends) process.off(signal, stop); };
        child.on('error', (e) => { over(); reject(new Error(`proot did not start: ${e.message}`)); });
        child.on('close', (code, signal) => { over(); resolve(signal ? 128 + os.constants.signals[signal] : code); });
    });
}

function digest(file) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        fs.createReadStream(file).on('data', (d) => hash.update(d)).on('error', reject).on('end', () => resolve(hash.digest('hex')));
    });
}

/** Downloads the rest of a file. A server that is busy and a line that was cut are asked again. */
async function fetchTo(url, file, size, progress, waits = [2000, 5000, 15000]) {
    for (const wait of [...waits, null]) {
        try { return await fetchRest(url, file, size, progress); } catch (e) {
            if (e.final || wait === null) throw e;
        }
        await new Promise((resolve) => setTimeout(resolve, wait));
    }
}

function fetchRest(url, file, size, progress, hops = 5) {
    const final = (e) => Object.assign(e, { final: true });
    const have = fs.existsSync(file) ? fs.statSync(file).size : 0;
    if (have >= size) return Promise.resolve();
    return new Promise((resolve, reject) => {
        const request = https.get(url, { headers: have ? { Range: `bytes=${have}-` } : {}, timeout: 30000 }, (response) => {
            const { statusCode: code, headers } = response;
            if (code >= 300 && code < 400 && headers.location && hops > 0) {
                response.resume();
                fetchRest(new URL(headers.location, url).href, file, size, progress, hops - 1).then(resolve, reject);
                return;
            }
            if (code !== 200 && code !== 206) {
                response.resume();
                const e = new Error(`The download answered ${code}.`);
                reject(code === 429 || code >= 500 ? e : final(e));
                return;
            }
            let done = code === 206 ? have : 0;
            const out = fs.createWriteStream(file, { flags: code === 206 ? 'a' : 'w' });
            response.on('data', (d) => { done += d.length; progress(done, size); });
            response.on('aborted', () => reject(new Error('The download was cut off. Run the same command again to go on from there.')));
            response.pipe(out);
            out.on('finish', resolve);
            out.on('error', (e) => reject(final(e)));
        });
        request.on('timeout', () => request.destroy(new Error('The download stalled. Run the same command again to go on from there.')));
        request.on('error', (e) => reject(e.code === 'ENOTFOUND' ? final(e) : e));
    });
}

const FILES = {
    'etc/resolv.conf': `${(process.env.VSCODROID_DNS || '1.1.1.1 8.8.8.8').split(/\s+/).map((s) => `nameserver ${s}`).join('\n')}\n`,
    'etc/hosts': '127.0.0.1 localhost vscodroid\n::1 localhost\n',
    'etc/hostname': 'vscodroid\n',
    // There is no second user to drop to, and nobody here reads the manuals.
    'etc/apt/apt.conf.d/99vscodroid': 'APT::Sandbox::User "root";\nAPT::Install-Recommends "false";\nAcquire::Languages "none";\nAcquire::Retries "3";\nDpkg::Use-Pty "0";\n',
    'etc/dpkg/dpkg.cfg.d/99vscodroid': `force-unsafe-io\npath-exclude=/usr/share/doc/*\npath-exclude=/usr/share/man/*\npath-exclude=/usr/share/info/*\npath-exclude=/usr/share/locale/*\n${
        // Two of the three gigabytes of Arm GCC are its C++ library for cores no STM32 has: A and R
        // profiles, Arm mode, and the M55 and M85.
        ['/usr/lib/arm-none-eabi/*/arm/*', '/usr/lib/gcc/arm-none-eabi/*/arm/*',
            ...['v7/*', 'v7+*', 'v7-a*', 'v7-r*', 'v7ve*', 'v8-a*', 'v8.1-m*'].map((v) => `/usr/lib/*arm-none-eabi/*/thumb/${v}`)]
            .map((p) => `path-exclude=${p}\n`).join('')}`,
};

async function installBase(log, progress) {
    // Another image can be named with its digest, which is also how the tests bring their own.
    const own = process.env.VSCODROID_LINUX_IMAGE && process.env.VSCODROID_LINUX_SHA256;
    const image = own ? { sha256: own } : ROOTFS[process.arch];
    if (!image) throw new Error(`There is no Linux image for ${process.arch}.`);
    fs.mkdirSync(path.join(base(), 'tmp'), { recursive: true });
    fs.mkdirSync(path.join(base(), 'shm'), { recursive: true });
    const file = process.env.VSCODROID_LINUX_IMAGE || path.join(base(), 'debian.tar.gz');
    if (!process.env.VSCODROID_LINUX_IMAGE) {
        log(`Downloading Debian 13 (${Math.round(image.size / 1e6)} MB)`);
        await fetchTo(image.url, file, image.size, progress);
    }
    if (await digest(file) !== image.sha256) {
        if (!process.env.VSCODROID_LINUX_IMAGE) fs.rmSync(file);
        throw new Error('The downloaded image is not the one this version expects. Try again.');
    }
    log('Unpacking');
    // Beside its final name until it is whole, so a run that was killed is not taken for a system.
    const fresh = `${rootfs()}.new`;
    fs.rmSync(fresh, { recursive: true, force: true });
    const { code, output } = await capture(process.env.VSCODROID_PYTHON || 'python3', [path.join(__dirname, 'untar.py'), file, fresh], { env: process.env });
    if (code !== 0) throw new Error(`Unpacking failed: ${output.trim().split('\n').pop()}`);
    for (const [name, text] of Object.entries(FILES)) {
        const at = path.join(fresh, name);
        fs.mkdirSync(path.dirname(at), { recursive: true });
        fs.rmSync(at, { force: true });
        fs.writeFileSync(at, text);
    }
    fs.rmSync(rootfs(), { recursive: true, force: true });
    fs.renameSync(fresh, rootfs());
    writeState({ image: image.sha256, sets: [] });
    if (!process.env.VSCODROID_LINUX_IMAGE) fs.rmSync(file, { force: true });
}

async function install(names, { log = console.log, progress = () => {}, onOutput } = {}) {
    for (const name of names) if (!SETS[name]) throw new Error(`There is no "${name}". Choose from: ${Object.keys(SETS).join(', ')}.`);
    const missing = names.filter((name) => !has(name));
    if (!missing.length) { log('Already installed.'); return; }
    const need = missing.reduce((n, name) => n + SETS[name].megabytes, 150);
    fs.mkdirSync(base(), { recursive: true });
    const { bavail, bsize } = fs.statfsSync(base());
    if ((bavail * bsize) / 1e6 < need) throw new Error(`This needs about ${need} MB of free storage.`);
    if (!readState().image) await installBase(log, progress);

    const must = async (command, doing) => {
        log(doing);
        const code = await run(command, { cwd: '/', onOutput });
        if (code !== 0) throw new Error(`${doing} failed (${code}). Run the same command again to go on from there.`);
    };
    await must(['apt-get', 'update', '-q'], 'Reading the package lists');
    for (const name of missing) {
        const set = SETS[name];
        // A run that was killed leaves dpkg half way; this is nothing when it did not.
        await must(['dpkg', '--configure', '-a'], 'Checking the packages');
        await must(['apt-get', 'install', '-y', '-q', ...set.packages], `Installing ${set.title}`);
        if (set.then) await must(['/bin/sh', '-ec', set.then], `Setting up ${set.title}`);
        await must(['/bin/sh', '-ec', set.proof], `Checking ${set.title}`);
        const state = readState();
        writeState({ ...state, sets: [...state.sets, name] });
    }
    await must(['/bin/sh', '-ec', 'apt-get clean && rm -rf /var/lib/apt/lists/*'], 'Tidying up');
    log('Done.');
}

function remove() { fs.rmSync(base(), { recursive: true, force: true }); }

module.exports = { SETS, base, rootfs, outside, readState, has, run, install, remove, guestEnv, native, fetchTo, digest, capture };
