'use strict';
/**
 * Buttons for what `droidflash` and `pio` do in a terminal: build, upload, monitor.
 *
 * Nothing of it is loaded until a project for a chip is open or one of the commands is
 * run, and what touches the board or a compiler runs as a task in a process of its own,
 * so an editor that is not used for chips pays nothing for this.
 */
const vscode = require('vscode');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const CLI = path.join(__dirname, 'cli.js');
const TYPE = 'vscodroid-embedded';
const SKIP = new Set(['node_modules', '.git', '.platformio', '.pio']);

/** The kind of project in `dir`, and the set of compilers it needs. */
function projectIn(dir) {
    const has = (name) => fs.existsSync(path.join(dir, name));
    if (has('platformio.ini')) return { kind: 'platformio', set: 'platformio' };
    if (has('CMakePresets.json')) return { kind: 'presets', set: 'stm32' };
    if (has('CMakeLists.txt')) return { kind: 'cmake', set: 'stm32' };
    if (has('Makefile')) return { kind: 'make', set: 'stm32' };
    return null;
}

/** The project of the open file, or else of the first folder that is one. */
function currentProject() {
    const folders = vscode.workspace.workspaceFolders || [];
    const editor = vscode.window.activeTextEditor;
    const own = editor && vscode.workspace.getWorkspaceFolder(editor.document.uri);
    if (own && editor.document.uri.scheme === 'file') {
        for (let dir = path.dirname(editor.document.uri.fsPath); dir.startsWith(own.uri.fsPath); dir = path.dirname(dir)) {
            const project = projectIn(dir);
            if (project) return { dir, folder: own, ...project };
            if (dir === own.uri.fsPath) break;
        }
    }
    for (const folder of own ? [own, ...folders] : folders) {
        const project = projectIn(folder.uri.fsPath);
        if (project) return { dir: folder.uri.fsPath, folder, ...project };
    }
    return null;
}

/** The newest .elf below `dir`, which is the one the last build made. */
function newestElf(dir, depth = 5) {
    let best = null;
    const look = (at, left) => {
        for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
            const file = path.join(at, entry.name);
            if (entry.isDirectory()) { if (left && !SKIP.has(entry.name) && entry.name !== 'CMakeFiles') look(file, left - 1); }
            else if (entry.name.endsWith('.elf')) {
                const { mtimeMs } = fs.statSync(file);
                if (!best || mtimeMs > best.mtimeMs) best = { file, mtimeMs };
            }
        }
    };
    look(dir, depth);
    return best && best.file;
}

/** A configure preset to build with: the first that is not hidden, as CubeMX writes Debug first. */
function firstPreset(dir) {
    const { configurePresets = [] } = JSON.parse(fs.readFileSync(path.join(dir, 'CMakePresets.json'), 'utf8'));
    const preset = configurePresets.find((p) => !p.hidden);
    return preset ? preset.name : 'Debug';
}

function buildArguments(project) {
    const jobs = String(require('./lib/pio').jobs());
    const inLinux = (script, ...rest) => ['linux', 'run', '--', '/bin/sh', '-ec', script, 'build', ...rest];
    switch (project.kind) {
        case 'platformio': return ['pio', 'run'];
        // The build goes where the preset says, which its cache then tells.
        case 'presets': return inLinux('cmake --preset "$1" && cmake --build --preset "$1" -j "$2"', firstPreset(project.dir), jobs);
        // Not -G: that fails in a folder that was configured by hand with another generator.
        case 'cmake': return inLinux('CMAKE_GENERATOR=Ninja cmake -S . -B build && cmake --build build -j "$1"', jobs);
        default: return inLinux('make -j "$1"', jobs);
    }
}

/** What the builds of `dir` told clangd, in the two places where it looks. `before` saves reading files that are as they were. */
function described(dir, before) {
    const files = ['', 'build'].map((at) => path.join(dir, at, 'compile_commands.json')).filter((file) => fs.existsSync(file));
    const stamp = files.map((file) => fs.statSync(file).mtimeMs).join();
    if (before && before.stamp === stamp) return before;
    const hash = crypto.createHash('sha1');
    for (const file of files) hash.update(fs.readFileSync(file));
    return { stamp, content: hash.digest('hex') };
}

/** Runs `args` of the tool as a task and resolves with its exit code. */
function runTask(name, args, dir, folder, background = false) {
    const task = new vscode.Task({ type: TYPE, name }, folder || vscode.TaskScope.Workspace, name, 'embedded',
        new vscode.ProcessExecution(process.execPath, [CLI, ...args], { cwd: dir }), '$gcc');
    task.presentationOptions = { reveal: vscode.TaskRevealKind.Always, panel: vscode.TaskPanelKind.Dedicated, echo: false, clear: true, showReuseMessage: false };
    task.isBackground = background;
    return new Promise((resolve, reject) => {
        let execution;
        const early = [];
        const end = vscode.tasks.onDidEndTaskProcess((e) => { if (!execution) early.push(e); else check(e); });
        const check = (e) => { if (e.execution === execution) { end.dispose(); resolve(e.exitCode); } };
        vscode.tasks.executeTask(task).then((started) => { execution = started; early.forEach(check); }, (error) => { end.dispose(); reject(error); });
    });
}

async function endMonitor() {
    for (const execution of vscode.tasks.taskExecutions) {
        const { definition } = execution.task;
        if (definition.type !== TYPE || definition.name !== 'monitor') continue;
        const over = new Promise((resolve) => {
            const listener = vscode.tasks.onDidEndTask((e) => { if (e.execution === execution) { listener.dispose(); resolve(true); } });
        });
        execution.terminate();
        await Promise.race([over, new Promise((resolve) => setTimeout(resolve, 3000))]);
        return true;
    }
    return false;
}

async function installIde() {
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Installing PlatformIO IDE') }, async () => {
        const file = await require('./lib/pio-ide').fetchVsix();
        try {
            await vscode.commands.executeCommand('workbench.extensions.installExtension', vscode.Uri.file(file));
        } finally { fs.rmSync(file, { force: true }); }
    });
}

async function install(only) {
    const { SETS, has } = require('./lib/linux');
    const { ID } = require('./lib/pio-ide');
    const labels = {
        platformio: vscode.l10n.t('PlatformIO, for ESP32, STM32 and others ({0} MB)', SETS.platformio.megabytes),
        stm32: vscode.l10n.t('Arm GCC and CMake, for STM32CubeMX projects ({0} MB)', SETS.stm32.megabytes),
    };
    let sets = only;
    let ide = false;
    if (!sets) {
        const items = Object.keys(SETS).map((id) => ({ label: labels[id], id, picked: !has(id) }));
        if (!vscode.extensions.getExtension(ID)) items.push({ label: vscode.l10n.t('PlatformIO IDE, the extension with pages for boards and libraries'), id: ID });
        const picked = await vscode.window.showQuickPick(items, { canPickMany: true, placeHolder: vscode.l10n.t('What should be installed?') });
        if (!picked || !picked.length) return false;
        const ids = new Set(picked.map((p) => p.id));
        ide = ids.delete(ID);
        // It looks for PlatformIO the moment it starts, and offers a download of its own that cannot work here.
        if (ide && !has('platformio')) ids.add('platformio');
        sets = [...ids];
    }
    if (sets.length && (await runTask('install', ['linux', 'install', ...sets], undefined)) !== 0) return false;
    if (ide) await installIde();
    return true;
}

/** The project here with its compilers in place, or null when there is none or the person declined. */
async function ready() {
    const project = currentProject();
    if (!project) {
        vscode.window.showWarningMessage(vscode.l10n.t('There is nothing to build here: no platformio.ini, CMakeLists.txt or Makefile.'));
        return null;
    }
    if (require('./lib/linux').has(project.set)) return project;
    const yes = vscode.l10n.t('Install');
    const answer = await vscode.window.showInformationMessage(vscode.l10n.t('The compilers for this project are not installed yet.'), yes);
    return answer === yes && await install([project.set]) ? project : null;
}

async function build(project) {
    const it = project || await ready();
    if (!it) return null;
    await vscode.workspace.saveAll(false);
    return (await runTask('build', buildArguments(it), it.dir, it.folder)) === 0 ? it : null;
}

async function upload() {
    const project = await ready();
    if (!project) return;
    // The port cannot be read by two, and the monitor is wanted back afterwards.
    const wasOpen = await endMonitor();
    let done;
    if (project.kind === 'platformio') {
        await vscode.workspace.saveAll(false);
        done = (await runTask('upload', ['pio', 'run', '-t', 'upload'], project.dir, project.folder)) === 0;
    } else {
        if (!await build(project)) return;
        const elf = newestElf(project.dir);
        if (!elf) { vscode.window.showWarningMessage(vscode.l10n.t('The build left no .elf file to upload.')); return; }
        done = (await runTask('upload', ['stm32', elf], project.dir, project.folder)) === 0;
    }
    if (done && wasOpen) await monitor(true);
}

/** Asks the bridge for what is plugged in. */
async function plugged() {
    const { Bridge } = require('./lib/bridge');
    const bridge = await Bridge.connect();
    try { return await bridge.list(); } finally { bridge.close(); }
}

/** The port the monitor had, for when it is opened again after an upload. */
let monitored;

/**
 * Which port to monitor. A board with an ST-LINK has one of its own beside the adapter that
 * the firmware may really be talking through, so two are asked about, once.
 */
async function monitorPort(again) {
    const ports = require('./lib/serial').serialPorts(await plugged());
    if (ports.length < 2) return ports.map((p) => p.id);
    if (again && ports.some((p) => p.id === monitored)) return [monitored];
    const picked = await vscode.window.showQuickPick(
        ports.map((p) => ({ label: p.label, id: p.id })), { placeHolder: vscode.l10n.t('Which serial port?') },
    );
    return picked && [picked.id];
}

async function monitor(again = false) {
    await endMonitor();
    const port = await monitorPort(again);
    if (!port) return;
    [monitored] = port;
    const project = currentProject();
    const args = project && project.kind === 'platformio' && require('./lib/linux').has('platformio')
        ? ['pio', 'device', 'monitor', ...port.flatMap((id) => ['--port', id])]
        : ['monitor', ...port.flatMap((id) => ['--device', id])];
    runTask('monitor', args, project ? project.dir : undefined, project ? project.folder : undefined, true);
}

async function devices() {
    const { serialPorts } = require('./lib/serial');
    const { isStLink } = require('./lib/stlink');
    const { isDfu } = require('./lib/dfu');
    const list = await plugged();
    if (!list.length) {
        vscode.window.showInformationMessage(vscode.l10n.t('Nothing is plugged in. Use a USB cable that carries data, not only power.'));
        return;
    }
    const ports = new Set(serialPorts(list).map((p) => p.info));
    const roles = (d) => [isStLink(d) && 'ST-LINK', isDfu(d) && 'DFU', ports.has(d) && 'UART'].filter(Boolean).join(', ');
    const ids = (d) => [d.vid, d.pid].map((n) => n.toString(16).padStart(4, '0')).join(':');
    await vscode.window.showQuickPick(list.map((d) => ({ label: d.product || d.name, description: ids(d), detail: roles(d) })));
}

async function newProject() {
    const template = await vscode.window.showQuickPick([
        { label: vscode.l10n.t('STM32F407 with PlatformIO and the HAL'), id: 'pio-stm32f407' },
        { label: vscode.l10n.t('ESP32 with PlatformIO and Arduino'), id: 'pio-esp32' },
        { label: vscode.l10n.t('STM32F407 with CMake and no library'), id: 'stm32f407-cmake' },
    ]);
    if (!template) return;
    const parent = process.env.PROJECTS_DIR || process.env.HOME;
    const name = await vscode.window.showInputBox({
        prompt: vscode.l10n.t('Name of the new project'), value: template.id,
        validateInput: (v) => (!/^[\w][\w .-]*$/.test(v) ? vscode.l10n.t('Use letters, digits, spaces, dots and dashes.')
            : fs.existsSync(path.join(parent, v)) ? vscode.l10n.t('A folder with this name is already there.') : undefined),
    });
    if (!name) return;
    const dir = path.join(parent, name);
    fs.cpSync(path.join(__dirname, 'templates', template.id), dir, { recursive: true });
    // The last two are clangd's: its index, and the commands that `compiledb` writes, with paths of this device.
    fs.writeFileSync(path.join(dir, '.gitignore'), '.pio/\nbuild/\n.cache/\ncompile_commands.json\n');
    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(dir));
}

function linuxTerminal() {
    vscode.window.createTerminal({ name: 'Linux', shellPath: process.execPath, shellArgs: [CLI, 'linux', 'shell'] }).show();
}

/** Runs a command and says what went wrong, which a rejected command otherwise does only in a log. */
const guarded = (work) => async () => {
    try { await work(); } catch (error) { vscode.window.showErrorMessage(error.message); }
};

function activate(context) {
    const commands = { build, upload, monitor, devices, install: () => install(), newProject, linuxTerminal };
    for (const [name, work] of Object.entries(commands)) {
        context.subscriptions.push(vscode.commands.registerCommand(`vscodroid.embedded.${name}`, guarded(() => work())));
    }
    const buttons = [['build', '$(tools)', vscode.l10n.t('Build')], ['upload', '$(zap)', vscode.l10n.t('Upload')], ['monitor', '$(terminal)', vscode.l10n.t('Serial monitor')]].map(([command, icon, tooltip], i) => {
        const item = vscode.window.createStatusBarItem(`embedded.${command}`, vscode.StatusBarAlignment.Left, 20 - i);
        item.text = icon;
        item.name = tooltip;
        item.tooltip = tooltip;
        item.accessibilityInformation = { label: tooltip };
        item.command = `vscodroid.embedded.${command}`;
        context.subscriptions.push(item);
        return item;
    });
    // clangd takes in a new compile_commands.json when a file is next edited. Until then the open
    // files kept the errors from before the first build, after one that went well.
    const known = new Map();
    const tell = () => {
        const project = currentProject();
        if (!project) return;
        const before = known.get(project.dir);
        let now;
        try { now = described(project.dir, before); } catch { return; } // Being written: the end of that build looks again.
        known.set(project.dir, now);
        const clangd = vscode.extensions.getExtension('llvm-vs-code-extensions.vscode-clangd');
        if (before && before.content !== now.content && clangd && clangd.isActive) vscode.commands.executeCommand('clangd.restart');
    };
    const refresh = () => {
        tell();
        const project = currentProject();
        // The PlatformIO extension brings buttons of its own, which do nothing for CMake and make.
        const show = project && !(project.kind === 'platformio' && vscode.extensions.all.some((e) => /\.(platformio|pioarduino)-ide$/i.test(e.id)));
        for (const button of buttons) if (show) button.show(); else button.hide();
    };
    context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(refresh), vscode.extensions.onDidChange(refresh), vscode.window.onDidChangeActiveTextEditor(refresh),
        vscode.tasks.onDidEndTaskProcess(tell), vscode.window.onDidEndTerminalShellExecution(tell));
    refresh();
}

module.exports = { activate, deactivate() {}, projectIn, newestElf, buildArguments };
