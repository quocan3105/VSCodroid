'use strict';
/**
 * `pio`, with the USB port where PlatformIO expects a serial device.
 *
 * Everything PlatformIO does with files and compilers runs as it is, inside the Linux
 * environment. What touches a board cannot: there is no /dev/ttyUSB0 on Android and no
 * libusb inside. So an upload is a build and then a flash from here, and the monitor and
 * the device list are this app's own. The PlatformIO extension runs this same command,
 * which is how its Upload and Monitor buttons come to work.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const linux = require('./linux');

const VALUED = new Set(['-t', '--target', '-e', '--environment', '-d', '--project-dir', '-c', '--project-conf', '-j', '--jobs',
    '--upload-port', '--monitor-port', '-a', '--program-arg', '-b', '--baud', '-p', '--port', '-f', '--filter', '--eol',
    '--encoding', '--parity', '--rts', '--dtr', '--exit-char', '--menu-char']);

/** Splits `args` into options and the rest, keeping the order within each. */
function parse(args) {
    const options = [];
    const words = [];
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (!arg.startsWith('-')) { words.push(arg); continue; }
        const equals = arg.startsWith('--') ? arg.indexOf('=') : -1;
        if (equals > 0) options.push([arg.slice(0, equals), arg.slice(equals + 1)]);
        else if (VALUED.has(arg) && i + 1 < args.length) options.push([arg, args[++i]]);
        else options.push([arg]);
    }
    return { options, words };
}
const values = (options, ...names) => options.filter(([k]) => names.includes(k)).map(([, v]) => v);

/** What stands before the command: `pio --caller vscode run` and `pio -c vscode run` are `run`. */
function leading(args) {
    let i = 0;
    while (i < args.length && args[i].startsWith('-')) i += /^(-c|--caller)$/.test(args[i]) ? 2 : 1;
    return i;
}

/**
 * The PlatformIO extension does not ask for `pio`. It asks the Python on PATH, which is
 * Android's, to import `platformio` and later to run it as a module. That Python can do
 * neither, so it gets a package of that name which says which version is installed and
 * hands everything else over. A PlatformIO the person put there with pip stays.
 */
function announce() {
    const python = process.env.VSCODROID_PYTHON || 'python3';
    const asked = spawnSync(python, ['-c', 'import site; print(site.getusersitepackages())'], { encoding: 'utf8' });
    if (asked.status !== 0) return;
    const mark = '# Written by droidflash.';
    const installed = path.join(linux.rootfs(), 'opt/platformio/lib/python3*/site-packages/platformio-*.dist-info');
    const files = {
        '__init__.py': `${mark}
import glob
import os
import re
import sys

_found = glob.glob(${JSON.stringify(installed)})
if not _found:
    raise ImportError("PlatformIO is not installed. Run: droidflash linux install platformio")
__version__ = re.search(r"platformio-(.+)\\.dist-info$", _found[0]).group(1)


class _Inside:
    """Any module below this one is only there, so the whole program is started over there."""

    def find_spec(self, name, path=None, target=None):
        if name.startswith("platformio.") and name != "platformio.__main__":
            inside = ["droidflash", "linux", "run", "--", "/opt/platformio/bin/python"]
            os.execvp(inside[0], inside + sys.orig_argv[1:])


sys.meta_path.insert(0, _Inside())
`,
        '__main__.py': `${mark}
import os
import sys

os.execvp("pio", ["pio"] + sys.argv[1:])
`,
    };
    const dir = path.join(asked.stdout.trim(), 'platformio');
    const read = (name) => { try { return fs.readFileSync(path.join(dir, name), 'utf8'); } catch { return null; } };
    const there = read('__init__.py');
    if (there !== null && !there.startsWith(mark)) return;
    fs.mkdirSync(dir, { recursive: true });
    for (const [name, text] of Object.entries(files)) if (read(name) !== text) fs.writeFileSync(path.join(dir, name), text);
}

/** Puts pio_arm64.py where PlatformIO's own Python loads it. Here and not at install, so an update of the app brings its own. */
function prepare() {
    const lib = path.join(linux.rootfs(), 'opt/platformio/lib');
    const text = fs.readFileSync(path.join(__dirname, 'pio_arm64.py'), 'utf8');
    for (const python of fs.existsSync(lib) ? fs.readdirSync(lib) : []) {
        const packages = path.join(lib, python, 'site-packages');
        const module = path.join(packages, 'vscodroid_pio_arm64.py');
        if (!fs.existsSync(packages) || (fs.existsSync(module) && fs.readFileSync(module, 'utf8') === text)) continue;
        fs.writeFileSync(module, text);
        fs.writeFileSync(path.join(packages, 'vscodroid.pth'), 'import vscodroid_pio_arm64\n');
    }
}

const coreDir = () => process.env.PLATFORMIO_CORE_DIR || path.join(os.homedir(), '.platformio');

/** Runs a program of PlatformIO. What it installs stays in ~/.platformio, the targets of hard links too. */
const inside = (command, options = {}) => linux.run(command, { ...options, links: path.join(coreDir(), '.links') });

/**
 * Deletes the archives PlatformIO has unpacked. It keeps them for a week, two gigabytes after the
 * first ESP32 build. One from the last ten minutes may be what another window is unpacking.
 */
function tidy() {
    const dir = path.join(coreDir(), '.cache/downloads');
    for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
        const file = path.join(dir, name);
        try { if (Date.now() - fs.statSync(file).mtimeMs > 600e3) fs.rmSync(file, { recursive: true, force: true }); } catch { /* It went by itself. */ }
    }
}

async function output(command, cwd) {
    let text = '';
    const code = await inside(command, { cwd, onOutput: (d) => { text += d; } });
    return { code, text };
}

/** The project's settings, as PlatformIO works them out from platformio.ini. */
async function projectConfig(dir) {
    const { code, text } = await output(['pio', 'project', 'config', '--json-output', '-d', dir], dir);
    const at = text.indexOf('[');
    if (code !== 0 || at < 0) throw new Error(text.trim() || 'platformio.ini could not be read.');
    const sections = JSON.parse(text.slice(at));
    const config = Object.fromEntries(sections.map(([name, items]) => [name, Object.fromEntries(items)]));
    const list = config.platformio && config.platformio.default_envs;
    const all = Object.keys(config).filter((k) => k.startsWith('env:')).map((k) => k.slice(4));
    const chosen = !list || !list.length ? all : Array.isArray(list) ? list : String(list).split(/[\s,]+/).filter(Boolean);
    return { config, all, defaults: chosen };
}

/** What the build of `env` left to be flashed. */
async function buildResult(dir, env) {
    const { code, text } = await output(['pio', 'project', 'metadata', '--json-output', '-e', env, '-d', dir], dir);
    const at = text.indexOf('{');
    if (code !== 0 || at < 0) throw new Error(text.trim() || `The build of ${env} could not be read.`);
    return JSON.parse(text.slice(at))[env];
}

const number = (v) => (typeof v === 'number' ? v : parseInt(v, 0) || (/^0x/i.test(v) ? parseInt(v, 16) : 0));

/** Turns a build into a job for the flasher: `{kind, files}` or `{kind, file}`. */
function flashJob(build, settings) {
    const elf = build.prog_path;
    const extra = build.extra || {};
    const platform = String(settings.platform || '');
    const bin = elf.replace(/\.[^.]+$/, '.bin');
    if (extra.application_offset || /espressif/i.test(platform)) {
        const files = (extra.flash_images || []).map((i) => ({ address: number(i.offset), path: i.path }));
        files.push({ address: number(extra.application_offset || (/espressif8266/i.test(platform) ? 0 : 0x10000)), path: bin });
        return { kind: 'esp32', files, baud: settings.upload_speed ? number(settings.upload_speed) : undefined, elf };
    }
    if (/ststm32|stm32/i.test(platform)) {
        const how = { dfu: 'dfu', serial: 'uart' }[settings.upload_protocol] || 'swd';
        return { kind: 'stm32', file: fs.existsSync(elf) ? elf : bin, how, address: settings.upload_offset_address || settings['board_build.offset'] };
    }
    throw new Error(`Uploading for the platform "${platform || 'unknown'}" is not supported on Android. The firmware is built: ${elf}`);
}

/** One build job per two cores at most four: each compiler takes 150 MB, and Android counts processes. */
function jobs() {
    const asked = Number(process.env.VSCODROID_PIO_JOBS);
    if (asked > 0) return asked;
    const cores = os.availableParallelism();
    return Math.max(1, Math.min(4, Math.floor(cores / 2)));
}

/** Writes what clangd completes from, where there is a clangd: after the first build, and after one that followed a change of platformio.ini. */
async function describe(dir, build) {
    const { NAME, refresh, stale } = require('./clangd');
    if (!stale(dir, 'platformio.ini')) return;
    console.log(`\nWriting ${NAME}, for clangd`);
    const since = Date.now(), file = path.join(dir, NAME);
    if (await inside(['pio', ...build, '-t', 'compiledb']) !== 0 || !fs.existsSync(file)) return;
    await refresh(dir, since);
    // PlatformIO may have found nothing to change in it.
    fs.utimesSync(file, new Date(), new Date());
}

/** Runs `pio` with `args`. `tools` is what touches the board: `{flash(job, port), monitor(o), devices(json)}`. */
async function pio(args, tools) {
    const start = leading(args);
    const head = args.slice(0, start);
    const command = args[start];
    const rest = args.slice(start + 1);
    const { options, words } = parse(rest);
    const dir = path.resolve(values(options, '-d', '--project-dir')[0] || process.cwd());

    if (command === 'device' && words[0] === 'list' && !rest.includes('--mdns') && !rest.includes('--logical')) {
        return tools.devices(rest.includes('--json-output'));
    }
    if (command === 'device' && words[0] === 'monitor') return monitor(dir, options, tools);
    if (linux.has('platformio')) {
        prepare();
        // The first thing the extension runs, so a Python that an app update replaced is told again.
        if (args[0] === '--help') announce();
    }
    if (command !== 'run') return inside(['pio', ...args]);

    const targets = values(options, '-t', '--target');
    const board = targets.filter((t) => t === 'upload' || t === 'monitor' || t === 'nobuild');
    const others = targets.filter((t) => !board.includes(t));
    const kept = options.filter(([k, v]) => !(/^(-t|--target)$/.test(k) && board.includes(v)));
    if (!values(options, '-j', '--jobs').length) kept.push(['-j', String(jobs())]);
    const build = [...head, 'run', ...kept.flat(), ...words];

    if (!targets.includes('nobuild') && (!board.length || others.length || targets.includes('upload'))) {
        const since = Date.now();
        const code = await inside(['pio', ...build]);
        if (code !== 0) return code;
        tidy();
        if (others.includes('compiledb')) await require('./clangd').refresh(dir, since);
    }
    if (targets.includes('upload')) {
        const project = await projectConfig(dir);
        const envs = values(options, '-e', '--environment');
        const port = values(options, '--upload-port')[0];
        for (const env of envs.length ? envs : project.defaults) {
            const settings = project.config[`env:${env}`];
            if (!settings) throw new Error(`platformio.ini has no [env:${env}].`);
            const job = flashJob(await buildResult(dir, env), settings);
            console.log(`\nUploading ${env}`);
            await tools.flash(job, port || settings.upload_port);
        }
    }
    if (!others.length && !targets.includes('nobuild') && targets.join() !== 'monitor' && !rest.includes('--list-targets')) await describe(dir, build);
    if (targets.includes('monitor')) return monitor(dir, options, tools);
    return 0;
}

async function monitor(dir, options, tools) {
    let baud = Number(values(options, '-b', '--baud')[0]);
    let port = values(options, '-p', '--port', '--monitor-port')[0];
    if ((!baud || !port) && fs.existsSync(path.join(dir, 'platformio.ini'))) {
        const project = await projectConfig(dir);
        const env = values(options, '-e', '--environment')[0] || project.defaults[0];
        const settings = project.config[`env:${env}`] || {};
        baud = baud || Number(settings.monitor_speed);
        port = port || settings.monitor_port;
    }
    return tools.monitor({ baud: baud || 9600, port });
}

module.exports = { pio, parse, leading, flashJob, jobs, announce };
