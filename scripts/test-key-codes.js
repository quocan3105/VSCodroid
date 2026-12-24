/**
 * Self-check for the script that names the key of a shortcut that came without its `code`.
 *
 *   node scripts/test-key-codes.js
 *
 * The script is JavaScript inside the Kotlin raw string of `MainActivity.injectKeyCodes()`.
 * This extracts it, runs it under `vm` against a stub window, and hands its listeners key
 * events whose `code`, like a browser's, is a getter of the prototype. That the workbench
 * answers to the name is a device fact (measured on a Galaxy Tab S8).
 *
 * NEGATIVE CONTROL, measured: without the test for a modifier the case about typing fails,
 * and without the one for an empty `code` the case about a hardware keyboard does.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SOURCE = fs.readFileSync(
    path.join(__dirname, '..', 'android/app/src/main/kotlin/com/vscodroid/MainActivityPageScripts.kt'), 'utf8',
).replace(/\r\n/g, '\n');

function extractScript() {
    const at = SOURCE.indexOf('internal fun MainActivity.injectKeyCodes()');
    assert.notStrictEqual(at, -1, 'injectKeyCodes() is gone. If it moved, point this at its new home.');
    const open = SOURCE.indexOf('"""', at) + 3;
    const js = SOURCE.slice(open, SOURCE.indexOf('"""', open));
    assert.ok(js.includes('BracketLeft'), 'the extracted text is not the key code script');
    assert.ok(!js.includes('$'), 'the script gained a Kotlin interpolation this check does not know how to fill');
    return js;
}

const listeners = [];
const context = vm.createContext({ window: { addEventListener: (type, fn, capture) => listeners.push({ type, fn, capture }) } });
for (let time = 0; time < 2; time++) vm.runInContext(extractScript(), context);

class KeyEvent {
    constructor(init) { this.init = { code: '', isTrusted: true, ...init }; }
    get code() { return this.init.code; }
    get isTrusted() { return this.init.isTrusted; }
    get keyCode() { return this.init.keyCode; }
    get ctrlKey() { return Boolean(this.init.ctrl); }
    get altKey() { return Boolean(this.init.alt); }
    get metaKey() { return Boolean(this.init.meta); }
}
function codeOf(init, type = 'keydown') {
    const event = new KeyEvent(init);
    for (const l of listeners) if (l.type === type) l.fn(event);
    return event.code;
}

const cases = [];
const check = (name, fn) => cases.push({ name, fn });

check('a chord, a function key, Escape and Tab get their place', () => {
    assert.deepStrictEqual([
        codeOf({ keyCode: 80, ctrl: true }), codeOf({ keyCode: 90, alt: true }), codeOf({ keyCode: 49, meta: true }),
        codeOf({ keyCode: 191, ctrl: true }), codeOf({ keyCode: 192, ctrl: true }), codeOf({ keyCode: 112 }), codeOf({ keyCode: 123 }),
        codeOf({ keyCode: 32, ctrl: true }), codeOf({ keyCode: 27 }), codeOf({ keyCode: 9 }),
    ], ['KeyP', 'KeyZ', 'Digit1', 'Slash', 'Backquote', 'F1', 'F12', 'Space', 'Escape', 'Tab']);
    assert.strictEqual(codeOf({ keyCode: 80, ctrl: true }, 'keyup'), 'KeyP');
});

check('a key that types, and one that has no such name, stay as they are', () => {
    // Enter without a code is how the soft keyboard's Enter is told from a hardware one.
    for (const init of [{ keyCode: 65 }, { keyCode: 32 }, { keyCode: 13 }, { keyCode: 13, ctrl: true }, { keyCode: 229, ctrl: true }, { keyCode: 17, ctrl: true }]) {
        assert.strictEqual(codeOf(init), '', JSON.stringify(init));
    }
});

check('a hardware keyboard, and an event a script made, are left alone', () => {
    assert.strictEqual(codeOf({ keyCode: 65, ctrl: true, code: 'KeyQ' }), 'KeyQ');
    assert.strictEqual(codeOf({ keyCode: 65, ctrl: true, isTrusted: false }), '');
});

check('one listener each for down and up, in the capture phase, however often the script runs', () => {
    assert.deepStrictEqual(listeners.map((l) => [l.type, l.capture]), [['keydown', true], ['keyup', true]]);
});

check('the script is put into every page', () => {
    const at = SOURCE.indexOf('internal fun MainActivity.injectBridgeToken()');
    assert.ok(at !== -1 && SOURCE.slice(at, SOURCE.indexOf('\n/**', at)).includes('\n        injectKeyCodes()'),
        'injectBridgeToken() no longer calls injectKeyCodes()');
});

let failed = 0;
for (const { name, fn } of cases) {
    try {
        fn();
        console.log(`  ok    ${name}`);
    } catch (e) {
        failed++;
        console.log(`  FAIL  ${name}\n        ${String(e.message).split('\n').join('\n        ')}`);
    }
}
console.log(failed ? `${failed} of ${cases.length} failed` : `all ${cases.length} cases passed`);
process.exit(failed ? 1 : 0);
