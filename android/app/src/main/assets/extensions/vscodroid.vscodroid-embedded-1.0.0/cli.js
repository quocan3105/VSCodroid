#!/usr/bin/env node
'use strict';
/** `droidflash`, `pio` and `platformio`: see `droidflash help`. */
const path = require('path');
const { Bridge } = require('./lib/bridge');
const { loadFirmware } = require('./lib/firmware');
const { serialPorts, SerialPort } = require('./lib/serial');
const { StLink, isStLink } = require('./lib/stlink');
const { Stm32, FLASH } = require('./lib/stm32');
const { Dfu, isDfu } = require('./lib/dfu');

const HELP = `droidflash: flash and talk to chips over this device's USB port

  droidflash list [--json]                    what is plugged in
  droidflash stm32 <file.elf|.hex|.bin>       flash an STM32 (ST-LINK, or its USB bootloader)
      --swd | --dfu | --uart                  choose the way; found by itself otherwise
      --address 0x08000000                    where a .bin goes
      --clock 1800                            SWD clock in kHz
      --baud 115200, --boot rts|dtr           for --uart: speed, and the line wired to reset
      --erase                                 erase the whole chip first
      --no-verify, --no-run
  droidflash esp32 <offset> <file> [...]      flash an ESP32, S2, S3, C3, C6 and others
      --baud 460800, --erase, --chip esp32s3
  droidflash erase stm32|esp32                erase the whole chip
  droidflash reset                            restart the chip on the ST-LINK
  droidflash monitor [--baud 115200]          serial monitor; Ctrl+C ends it
  droidflash serve [--tcp 2217]               lend the serial port to another tool (RFC 2217)
  droidflash linux install platformio|stm32   the compilers, in a small Debian
  droidflash linux run <command...>           run a command in it
  droidflash linux shell | status | remove
  pio ...                                     PlatformIO; its upload and monitor use this

  --device <name or part of it>               when more than one board is plugged in
`;

const FLAGS = new Set(['json', 'swd', 'dfu', 'uart', 'erase', 'no-verify', 'no-run', 'help', 'timestamps']);
function options(args) {
    const o = { _: [] };
    for (let i = 0; i < args.length; i++) {
        const m = /^--([a-z-]+)(?:=(.*))?$/.exec(args[i]);
        if (!m) { o._.push(args[i]); continue; }
        if (FLAGS.has(m[1])) o[m[1]] = true;
        else {
            o[m[1]] = m[2] !== undefined ? m[2] : args[++i];
            if (o[m[1]] === undefined) throw new Error(`--${m[1]} needs a value.`);
        }
    }
    return o;
}
function number(text, what) {
    const n = Number(text);
    if (!Number.isInteger(n) || n < 0) throw new Error(`${what} "${text}" is not a number.`);
    return n;
}

const tty = process.stdout.isTTY;
/** A bar on a terminal, and every tenth part of it in a log. */
function progress(label) {
    let last = -1;
    return (done, total) => {
        const percent = total ? Math.floor((100 * done) / total) : 100;
        const step = tty ? percent : Math.floor(percent / 10) * 10;
        if (step === last) return;
        last = step;
        if (tty) process.stdout.write(`\r${label.padEnd(10)} [${'#'.repeat(Math.round(percent / 4)).padEnd(25)}] ${String(percent).padStart(3)}%${percent === 100 ? '\n' : ''}`);
        else console.log(`${label} ${step}%`);
    };
}

async function withBridge(work) {
    const bridge = await Bridge.connect();
    try { return await work(bridge); } finally { bridge.close(); }
}

const describe = (d) => `${d.name}  ${d.vid.toString(16).padStart(4, '0')}:${d.pid.toString(16).padStart(4, '0')}  ${[d.manufacturer, d.product].filter(Boolean).join(' ')}`;

/** The one of `list` that is meant, by `--device` or by being the only one. */
function choose(list, wanted, what, label = (x) => x.label || describe(x)) {
    const text = (x) => `${x.id || x.name} ${label(x)} ${(x.info || x).serial || ''}`.toLowerCase();
    const found = wanted ? list.filter((x) => text(x).includes(String(wanted).toLowerCase())) : list;
    if (found.length === 1) return found[0];
    if (!found.length) throw new Error(wanted && list.length ? `No ${what} matches "${wanted}".` : `No ${what} is plugged in. Check the cable: many carry power and no data.`);
    throw new Error(`More than one ${what} is plugged in. Choose with --device:\n${found.map((x) => `  ${x.id || x.name}  ${label(x)}`).join('\n')}`);
}

async function list(o) {
    return withBridge(async (bridge) => {
        const devices = await bridge.list();
        const ports = serialPorts(devices);
        if (o.json) { console.log(JSON.stringify({ devices, ports: ports.map((p) => ({ id: p.id, label: p.label })) })); return 0; }
        if (!devices.length) console.log('Nothing is plugged in.');
        for (const d of devices) {
            const roles = [isStLink(d) && 'ST-LINK', isDfu(d) && 'STM32 USB bootloader', ports.some((p) => p.info === d) && 'serial port'].filter(Boolean);
            console.log(`${describe(d)}${roles.length ? `  [${roles.join(', ')}]` : ''}${d.allowed ? '' : '  (asks for permission when used)'}`);
        }
        return 0;
    });
}

function way(o, devices) {
    if (o.swd) return 'swd';
    if (o.dfu) return 'dfu';
    if (o.uart) return 'uart';
    if (devices.some(isStLink)) return 'swd';
    if (devices.some(isDfu)) return 'dfu';
    throw new Error('No ST-LINK is plugged in and no STM32 is in its USB bootloader. Plug one in, or use --uart with a serial adapter.');
}

async function onProbe(bridge, o, work) {
    const probe = await StLink.open(bridge, choose((await bridge.list()).filter(isStLink), o.device, 'ST-LINK'));
    try {
        await probe.setClock(number(o.clock || 1800, 'The clock'));
        console.log(`${probe.name} V${probe.hardware}J${probe.firmware}${probe.voltage ? `, board at ${probe.voltage.toFixed(2)} V` : ''}`);
        if (probe.voltage !== null && probe.voltage < 1.5) console.log('The probe sees no voltage on the board. Is it powered?');
        await probe.connect();
        return await work(probe);
    } finally {
        await probe.close();
    }
}

async function stm32(file, o) {
    if (!file) throw new Error('Which file? droidflash stm32 <file.elf|.hex|.bin>');
    const segments = loadFirmware(file, o.address ? number(o.address, 'The address') : FLASH);
    const bytes = segments.reduce((n, s) => n + s.data.length, 0);
    return withBridge(async (bridge) => {
        const how = way(o, await bridge.list());
        if (how === 'swd') {
            await onProbe(bridge, o, async (probe) => {
                const chip = await Stm32.identify(probe);
                console.log(`${chip.chip.name}, ${chip.chip.flashKb}K flash. Writing ${bytes} bytes`);
                const touched = chip.sectorsFor(segments);
                if (o.erase) { await chip.eraseAll(); console.log('The chip is erased'); } else await chip.erase(touched, progress('Erasing'));
                await chip.program(segments, progress('Writing'));
                if (!o['no-verify']) await chip.verify(segments, progress('Verifying'));
                if (!o['no-run']) await probe.resetAndRun();
            });
        } else if (how === 'dfu') {
            const dfu = await Dfu.open(bridge, choose((await bridge.list()).filter(isDfu), o.device, 'STM32 in its USB bootloader'));
            try {
                const bars = {};
                await dfu.write(segments, (label, done, total) => { bars[label] = bars[label] || progress(label); bars[label](done, total); });
                if (!o['no-run']) await dfu.startFirmware(segments[0].address);
            } finally { await dfu.close(); }
        } else await uart(bridge, segments, o);
        console.log(o['no-run'] ? 'Done.' : 'Done. The new firmware is running.');
        return 0;
    });
}

async function openPort(bridge, o, settings) {
    const port = new SerialPort(bridge, choose(serialPorts(await bridge.list()), o.device, 'serial port'));
    await port.open(settings);
    return port;
}

async function uart(bridge, segments, o) {
    const { Stm32Uart, boot } = require('./lib/stm32-uart');
    const port = await openPort(bridge, o, { baudRate: number(o.baud || 115200, 'The baud rate'), parity: 'even' });
    try {
        if (o.boot) await boot(port, o.boot, true);
        const chip = new Stm32Uart(port);
        await chip.connect();
        console.log(`Bootloader ${chip.version}, device id 0x${chip.id.toString(16)}. Erasing`);
        await chip.eraseAll();
        await chip.write(segments, progress('Writing'));
        if (!o['no-verify']) await chip.verify(segments, progress('Verifying'));
        if (o['no-run']) return;
        if (o.boot) await boot(port, o.boot, false); else await chip.go(segments[0].address);
    } finally { await port.close(); }
}

async function esp32(files, o) {
    const { flashEsp } = require('./lib/esp');
    const fs = require('fs');
    const images = files.map((f) => ({ address: f.address, data: fs.readFileSync(f.path) }));
    return withBridge(async (bridge) => {
        await flashEsp({
            bridge, entry: choose(serialPorts(await bridge.list()).filter((p) => !isStLink(p.info)), o.device, 'ESP32 board'), files: images,
            baud: number(o.baud || 460800, 'The baud rate'), eraseAll: Boolean(o.erase), chip: o.chip, log: console.log,
            flash: { mode: o['flash-mode'], freq: o['flash-freq'], size: o['flash-size'] }, progress: progress('Writing'),
        });
        console.log('Done. The new firmware is running.');
        return 0;
    });
}

async function erase(what, o) {
    if (what === 'esp32') return esp32([], { ...o, erase: true });
    if (what !== 'stm32') throw new Error('Erase what? droidflash erase stm32, or esp32.');
    return withBridge((bridge) => onProbe(bridge, o, async (probe) => {
        await (await Stm32.identify(probe)).eraseAll();
        console.log('The chip is erased.');
        return 0;
    }));
}

async function monitor(o) {
    const baud = number(o.baud || 115200, 'The baud rate');
    return withBridge(async (bridge) => {
        const port = await openPort(bridge, o, { baudRate: baud });
        console.log(`--- ${port.entry.label} at ${baud} baud. Ctrl+C to end ---`);
        const decoder = new TextDecoder();
        let fresh = true;
        port.listeners.add((data) => {
            const text = decoder.decode(data, { stream: true });
            if (!o.timestamps) { process.stdout.write(text); return; }
            for (const part of text.split(/(?<=\n)/)) {
                process.stdout.write((fresh ? `${new Date().toISOString().slice(11, 23)} ` : '') + part);
                fresh = part.endsWith('\n');
            }
        });
        // Released, which is the state in which an ESP32 board runs its firmware.
        await port.setSignals({ dataTerminalReady: false, requestToSend: false });
        const code = await new Promise((resolve) => {
            port.onLost = () => { console.log('\n--- the board was unplugged ---'); resolve(1); };
            process.once('SIGINT', () => resolve(0));
            process.once('SIGTERM', () => resolve(0));
            process.stdin.on('data', (d) => port.write(d).catch(() => {}));
            process.stdin.on('error', () => {});
        });
        process.stdin.pause();
        await port.close();
        return code;
    });
}

async function serve(o) {
    const { serve: lend } = require('./lib/rfc2217');
    return withBridge(async (bridge) => {
        const port = await openPort(bridge, o, { baudRate: 115200 });
        const server = await lend(port, { number: number(o.tcp || 2217, 'The TCP port'), log: console.log });
        console.log(`${port.entry.label} is at ${server.url}. Ctrl+C to end`);
        const code = await new Promise((resolve) => {
            port.onLost = () => { console.log('The board was unplugged.'); resolve(1); };
            process.once('SIGINT', () => resolve(0));
            process.once('SIGTERM', () => resolve(0));
        });
        await server.close();
        await port.close();
        return code;
    });
}

async function linuxCommand(args) {
    const linux = require('./lib/linux');
    const [what, ...rest] = args;
    if (what === 'install') {
        if (!rest.length) throw new Error(`Install what? ${Object.entries(linux.SETS).map(([k, v]) => `${k} (${v.title}, ${v.megabytes} MB)`).join(', ')}.`);
        await linux.install(rest, { progress: progress('Download') });
        return 0;
    }
    if (what === 'run' || what === 'shell' || !what) {
        const since = Date.now();
        const command = what !== 'run' ? ['/bin/bash', '-l'] : rest[0] === '--' ? rest.slice(1) : rest;
        const code = await linux.run(command);
        const clangd = require('./lib/clangd');
        if (code === 0 && command.some((word) => /(?:^|[\s/;&])make(?:\s|$)/.test(word))) await clangd.fromMake(process.cwd());
        await clangd.refresh(process.cwd(), since);
        return code;
    }
    if (what === 'remove') { linux.remove(); console.log('The Linux tools are removed.'); return 0; }
    if (what === 'status') {
        const { sets, image } = linux.readState();
        console.log(image ? `Debian is at ${linux.rootfs()}. Installed: ${sets.join(', ') || 'nothing yet'}` : 'Not installed.');
        return 0;
    }
    throw new Error(`Unknown: droidflash linux ${what}`);
}

/** What `pio` calls to reach the board. */
const boardTools = {
    async flash(job, port) {
        // A port in platformio.ini is a name from a PC as often as not, and says nothing here.
        const device = port && !/^(\/dev\/tty|COM\d)/i.test(port) ? port : undefined;
        if (job.kind === 'esp32') return esp32(job.files, { device, baud: job.baud });
        return stm32(job.file, { [job.how]: true, device, address: job.file.endsWith('.bin') ? job.address : undefined });
    },
    monitor: (m) => monitor({ baud: m.baud, device: m.port && !/^(\/dev\/tty|COM\d)/i.test(m.port) ? m.port : undefined }),
    async devices(json) {
        const ports = await withBridge(async (bridge) => serialPorts(await bridge.list()));
        const rows = ports.map(({ id, label, info }) => ({ port: id, description: label, hwid: `USB VID:PID=${info.vid.toString(16).padStart(4, '0').toUpperCase()}:${info.pid.toString(16).padStart(4, '0').toUpperCase()}${info.serial ? ` SER=${info.serial}` : ''}` }));
        if (json) console.log(JSON.stringify(rows));
        else for (const r of rows) console.log(`${r.port}\n${'-'.repeat(r.port.length)}\nHardware ID: ${r.hwid}\nDescription: ${r.description}\n`);
        return 0;
    },
};

async function main(argv) {
    const [command, ...rest] = argv;
    if (command === 'pio') return require('./lib/pio').pio(rest, boardTools);
    if (command === 'linux') return linuxCommand(rest);
    if (!command || command === 'help' || command === '--help') { console.log(HELP); return 0; }
    const o = options(rest);
    if (o.help) { console.log(HELP); return 0; }
    switch (command) {
        case 'list': return list(o);
        case 'stm32': return stm32(o._[0] && path.resolve(o._[0]), o);
        case 'esp32': {
            if (!o._.length || o._.length % 2) throw new Error('Each file needs its offset: droidflash esp32 0x1000 bootloader.bin 0x10000 firmware.bin');
            const files = [];
            for (let i = 0; i < o._.length; i += 2) files.push({ address: number(o._[i], 'The offset'), path: path.resolve(o._[i + 1]) });
            return esp32(files, o);
        }
        case 'erase': return erase(o._[0], o);
        case 'reset': return withBridge((bridge) => onProbe(bridge, o, async (probe) => { await probe.resetAndRun(); console.log('The chip was restarted.'); return 0; }));
        case 'monitor': return monitor(o);
        case 'serve': return serve(o);
        default: throw new Error(`Unknown command "${command}". Try: droidflash help`);
    }
}

if (require.main === module) {
    main(process.argv.slice(2)).then((code) => { process.exitCode = code || 0; }, (error) => {
        console.error(`\nerror: ${process.env.DROIDFLASH_DEBUG ? error.stack : error.message}`);
        process.exitCode = 1;
    });
}

module.exports = { main, options, choose };
