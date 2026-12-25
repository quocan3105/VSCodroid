'use strict';
/**
 * Makes the compile_commands.json of a build inside Debian mean something to clangd outside.
 *
 * clangd learns where a cross compiler keeps <string.h> by starting that compiler, and here it
 * cannot: the program is made for desktop Linux, and its path is one inside Debian. So the
 * compiler is asked from this side, and what clangd would have learnt is written into the
 * commands: the folders, by the names they have outside, the chip's architecture, and the version
 * of GCC, because clangd calls itself 4.2 and libraries refuse that. Options that only GCC knows
 * go, because clangd shows each as an error on the first line of the file.
 */
const fs = require('fs');
const path = require('path');
const linux = require('./linux');

const NAME = 'compile_commands.json';
const CROSS = /(?:^|\/)[\w.+]+(?:-[\w.+]+)*-(?:gcc|g\+\+|cc|c\+\+)(?:-[\d.]+)?$/;
const PLUS = /\.(?:cc|cpp|cxx|c\+\+|C|ino)$/;

/** Of the options that start with -f, those that change what the code means. The rest is for the machine code. */
const MEANING = /^-f(?:no-)?(?:exceptions|rtti|short-enums|short-wchar|signed-char|unsigned-char|freestanding|hosted|builtin(?:-\w+)?|char8_t|concepts|coroutines|ms-extensions|plan9-extensions|threadsafe-statics)$/;
const MACHINE = {
    arm: /^-m(?:cpu=|arch=|fpu=|float-abi=|abi=|thumb$|arm$|cmse$)/,
    riscv32: /^-m(?:arch=|abi=)/,
    avr: /^-mmcu=/,
};

/** Splits a command the way a shell does. */
function split(command) {
    const words = [];
    let word = null;
    for (let i = 0; i < command.length; i++) {
        const c = command[i];
        if (/\s/.test(c)) { if (word !== null) words.push(word); word = null; continue; }
        if (word === null) word = '';
        if (c === "'") {
            const end = command.indexOf("'", i + 1);
            word += command.slice(i + 1, end < 0 ? undefined : end);
            i = end < 0 ? command.length : end;
        } else if (c === '"') {
            for (i++; i < command.length && command[i] !== '"'; i++) {
                if (command[i] === '\\' && /["\\$`]/.test(command[i + 1] || '')) i++;
                word += command[i];
            }
        } else if (c === '\\' && i + 1 < command.length) word += command[++i];
        else word += c;
    }
    if (word !== null) words.push(word);
    return words;
}

/** ESP-IDF keeps options in files, as `@file`. They are read here, where they can be sorted. */
function spelledOut(words, dir) {
    return words.flatMap((w) => {
        if (!w.startsWith('@')) return [w];
        try { return split(fs.readFileSync(path.resolve(dir, w.slice(1)), 'utf8')); } catch { return [w]; }
    });
}

/** What decides which folders a compiler looks in: itself, the language, and the kind of chip. */
function question(words, file) {
    const options = words.slice(1).filter((w) => /^(?:-m|--?specs=|--sysroot=)/.test(w));
    return [words[0], PLUS.test(file) || /(?:g|c)\+\+/.test(path.posix.basename(words[0])) ? 'c++' : 'c', ...options];
}

/** `{target, version, folders}` out of what `gcc -E -v` says. GCC's own <stdarg.h> and the like are left to clangd's. */
function parseAnswer(text) {
    const target = (/^Target: (\S+)/m.exec(text) || [])[1];
    const version = (/^gcc version (\d+(?:\.\d+){0,2})/m.exec(text) || [])[1];
    const list = (/#include <\.\.\.> search starts here:\r?\n([\s\S]*?)End of search list/.exec(text) || [])[1];
    if (!target || !list) return null;
    const folders = list.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((p) => path.posix.normalize(p))
        .filter((p) => !/\/lib\/gcc\/[^/]+\/[^/]+\/include(?:-fixed)?$/.test(p));
    return { target, version, folders: [...new Set(folders)] };
}

/** The words of a command as clangd should see them. */
function translate(words, { target, version, folders }) {
    const cpu = /^arm|^thumb/.test(target) ? 'arm' : target.split('-')[0];
    const kept = words.slice(1).filter((w) => {
        if (/^--?specs=/.test(w)) return false;
        if (/^-f/.test(w)) return MEANING.test(w);
        if (/^-m/.test(w)) return Boolean(MACHINE[cpu] && MACHINE[cpu].test(w));
        return true;
    // Espressif's own instructions, which only its GCC has.
    }).map((w) => (w.startsWith('-march=') ? w.replace(/_?xesp[a-z0-9]*/g, '') : w));
    const claims = version ? [`-fgnuc-version=${version}`] : [];
    // Without -nostdlibinc, <limits.h> and others could come from Android.
    return [words[0], `--target=${target}`, ...claims, ...kept, '-Wno-unknown-warning-option', '-nostdlibinc', ...folders.flatMap((f) => ['-isystem', f])];
}

/** Asks each compiler, all of them in one start of Debian. */
async function ask(questions, cwd) {
    let text = '';
    // ESP-IDF names a compiler without its folder, which is one of PlatformIO's packages.
    const script = ['for d in "$PLATFORMIO_CORE_DIR"/packages/*/bin; do PATH="$PATH:$d"; done'];
    script.push(...questions.map(([compiler, language, ...options]) => `echo @@ask; ${quoted([compiler, ...options, '-E', '-v', '-x', language])} /dev/null 2>&1`));
    await linux.run(['/bin/sh', '-c', script.join('\n')], { cwd, onOutput: (d) => { text += d; } });
    return text.split('@@ask').slice(1).map(parseAnswer);
}

/**
 * The app's folder has two names, one a link to the other. clangd remembers which file included a
 * header by the header's real path, and without a match a library's header opens with errors.
 */
function realNames() {
    const dir = process.env.TERMUX_APP__DATA_DIR;
    const real = dir && fs.existsSync(dir) ? fs.realpathSync(dir) : dir;
    return real === dir ? (text) => text : (text) => text.split(`${dir}/`).join(`${real}/`);
}

const quoted = (words) => words.map((w) => `'${w.replace(/'/g, "'\\''")}'`).join(' ');

/** Rewrites one file, unless it was already, or names no cross compiler. */
async function complete(file) {
    const entries = JSON.parse(fs.readFileSync(file, 'utf8'));
    const known = new Map();
    const parsed = entries.map((entry) => {
        const words = spelledOut(entry.arguments || split(entry.command || ''), entry.directory || '.');
        if (!CROSS.test(words[0] || '') || words.some((w) => w.startsWith('--target='))) return null;
        const q = question(words, entry.file);
        known.set(q.join('\0'), q);
        return { words, key: q.join('\0') };
    });
    if (!known.size) return false;
    const answers = await ask([...known.values()], path.dirname(file));
    const byKey = new Map([...known.keys()].map((key, i) => [key, answers[i]]));
    for (const answer of byKey.values()) if (answer) answer.folders = answer.folders.map((f) => linux.outside(f));
    const real = realNames();
    let changed = false;
    entries.forEach((entry, i) => {
        const answer = parsed[i] && byKey.get(parsed[i].key);
        if (!answer) return;
        delete entry.command;
        entry.arguments = translate(parsed[i].words, answer).map(real);
        entry.directory = real(entry.directory);
        entry.file = real(entry.file);
        changed = true;
    });
    if (!changed) return false;
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(entries, null, 2));
    fs.renameSync(`${file}.tmp`, file);
    return true;
}

/** Whether there is a clangd, and what it reads in `dir` is missing or older than `source`, which says how to build. */
function stale(dir, source) {
    const age = (file) => { try { return fs.statSync(file).mtimeMs; } catch { return 0; } };
    return Boolean(age(path.join(process.env.PREFIX || '/usr', 'bin/clangd')) && age(path.join(dir, source)) >= age(path.join(dir, NAME)));
}

/** The compiler's commands out of what `make -nw` prints, each with the folder that make was in. */
function printed(text, dir) {
    const entries = [], folders = [dir];
    for (const line of text.replace(/\\\r?\n/g, ' ').split(/\r?\n/)) {
        const move = /^make(?:\[\d+\])?: (Entering|Leaving) directory '(.*)'$/.exec(line);
        if (move) { if (move[1] === 'Entering') folders.push(move[2]); else folders.pop(); continue; }
        const words = split(line), directory = folders[folders.length - 1];
        const file = words.find((w, i) => i && /\.(?:c|cc|cpp|cxx|c\+\+|C)$/.test(w) && !w.startsWith('-') && !/^-(?:o|M[FTQ]|include|I|isystem)$/.test(words[i - 1]));
        if (file && CROSS.test(words[0]) && words.includes('-c')) entries.push({ directory, file: path.posix.resolve(directory, file), arguments: words });
    }
    return entries;
}

/** CubeMX's other kind of project: make writes no list of its commands, but prints them all when asked what it would do. */
async function fromMake(dir) {
    const makefile = ['GNUmakefile', 'makefile', 'Makefile'].find((name) => fs.existsSync(path.join(dir, name)));
    if (!makefile || ['CMakeLists.txt', 'platformio.ini'].some((name) => fs.existsSync(path.join(dir, name))) || !stale(dir, makefile)) return;
    let text = '';
    await linux.run(['make', '-nBw'], { cwd: dir, onOutput: (d) => { text += d; } });
    const entries = printed(text, dir);
    if (entries.length) fs.writeFileSync(path.join(dir, NAME), JSON.stringify(entries, null, 2));
}

/**
 * After a command in `dir`: the files it wrote, there or in the build folder. CMake presets,
 * which is what CubeMX makes, build one level further down, where clangd does not look.
 */
async function refresh(dir, since) {
    const build = path.join(dir, 'build');
    const presets = fs.existsSync(build)
        ? fs.readdirSync(build, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name !== 'CMakeFiles').map((e) => path.join(build, e.name)) : [];
    for (const place of [dir, build, ...presets]) {
        const file = path.join(place, NAME);
        // Completion is worth no failed build: what cannot be read stays as it is. The two seconds
        // are for storage that keeps the time of a file no better than that.
        try {
            if (fs.statSync(file).mtimeMs < since - 2000 || !await complete(file)) continue;
            if (presets.includes(place) && !fs.existsSync(path.join(build, 'CMakeCache.txt'))) fs.copyFileSync(file, path.join(build, NAME));
        } catch { /* No such file, or not one of ours. */ }
    }
}

module.exports = { refresh, fromMake, printed, stale, complete, split, question, parseAnswer, translate, NAME };
