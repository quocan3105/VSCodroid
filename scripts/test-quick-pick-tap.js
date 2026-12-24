/**
 * Self-check for the script that lets a finger tick an entry of a quick pick by its text.
 *
 *   node scripts/test-quick-pick-tap.js
 *
 * The script is JavaScript inside the Kotlin raw string of `MainActivity.injectQuickPickTap()`.
 * This extracts it, runs it under `vm` against a stub document, and hands its listener the tap
 * events the workbench's gesture layer makes: one event object, dispatched to every registered
 * target the finger is in. The label here answers `click()` as the workbench's does, by
 * flipping the entry. That a finger's tap brings no click of its own, and that the label's
 * click is what ticks an entry, are device facts (measured on a Galaxy Tab S8).
 *
 * NEGATIVE CONTROL, measured: without the mark on the event the first two cases fail; without
 * the test for the box, or the one for a hidden box, the case about each fails; and without
 * the capture phase the case that reads the listener's options does.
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
    const at = SOURCE.indexOf('internal fun MainActivity.injectQuickPickTap()');
    assert.notStrictEqual(at, -1, 'injectQuickPickTap() is gone. If it moved, point this at its new home.');
    const open = SOURCE.indexOf('"""', at) + 3;
    const js = SOURCE.slice(open, SOURCE.indexOf('"""', open));
    assert.ok(js.includes('-monaco-gesturetap'), 'the extracted text is not the quick pick script');
    assert.ok(!js.includes('$'), 'the script gained a Kotlin interpolation this check does not know how to fill');
    return js;
}
const SCRIPT = extractScript();

/** A page with one entry. `several` is whether the pick takes several, which shows its box. */
function makePage({ several = true, inPick = true } = {}) {
    const listeners = [];
    const page = { ticked: false, clicks: 0 };
    const box = { offsetParent: several ? {} : null, contains: (node) => node === box };
    const label = {
        querySelector: (selector) => (selector === '.monaco-checkbox' ? box : null),
        click() { page.clicks++; page.ticked = !page.ticked; },
    };
    const inside = (selector) => (inPick && selector === '.quick-input-list .quick-input-list-label' ? label : null);
    box.closest = inside;
    const context = vm.createContext({
        window: {},
        document: { addEventListener: (type, fn, options) => listeners.push({ type, fn, options }) },
    });
    const run = () => vm.runInContext(SCRIPT, context);
    run();
    const tap = (initialTarget) => {
        const event = { initialTarget };
        // The rows, then the list around them.
        for (let target = 0; target < 2; target++) for (const l of listeners) l.fn(event);
    };
    return Object.assign(page, { listeners, run, tap, box, text: { closest: inside }, elsewhere: { closest: () => null } });
}

const cases = [];
const check = (name, fn) => cases.push({ name, fn });

check('a tap on the text ticks the entry, once', () => {
    const page = makePage();
    page.tap(page.text);
    assert.deepStrictEqual([page.clicks, page.ticked], [1, true]);
});

check('a second tap takes the tick away', () => {
    const page = makePage();
    page.tap(page.text);
    page.tap(page.text);
    assert.deepStrictEqual([page.clicks, page.ticked], [2, false]);
});

check('a tap on the box is left to the box', () => {
    const page = makePage();
    page.tap(page.box);
    assert.strictEqual(page.clicks, 0);
});

check('a pick that takes one entry is left alone', () => {
    const page = makePage({ several: false });
    page.tap(page.text);
    assert.strictEqual(page.clicks, 0);
});

check('a tap anywhere else, or one that says not where it began, does nothing', () => {
    const page = makePage({ inPick: false });
    page.tap(page.text);
    page.tap(page.elsewhere);
    page.tap(undefined);
    page.tap({});
    assert.strictEqual(page.clicks, 0);
});

check('one listener, in the capture phase, however often the script runs', () => {
    const page = makePage();
    page.run();
    assert.deepStrictEqual(page.listeners.map((l) => [l.type, l.options]), [['-monaco-gesturetap', true]]);
});

check('the script is put into every page', () => {
    const at = SOURCE.indexOf('internal fun MainActivity.injectBridgeToken()');
    assert.ok(at !== -1 && SOURCE.slice(at, SOURCE.indexOf('\n/**', at)).includes('\n        injectQuickPickTap()'),
        'injectBridgeToken() no longer calls injectQuickPickTap()');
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
