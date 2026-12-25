/**
 * Self-check for the script that knows whether the workbench page is still connected.
 *
 *   node scripts/test-connection-watch.js
 *
 * After more than five minutes in the background the app reloads the page, which ends the
 * extension host and cuts off an agent at work in it, unless this script says that the page's
 * connection is alive. It is JavaScript inside the Kotlin raw string of
 * `connectionWatchScript()` in `MainActivityHelpers.kt`, so nothing compiles it. This runs the
 * real script under `vm` with a fake WebSocket, IndexedDB and clock: two sockets that spoke
 * lately and a database that opens are alive; one socket, a quiet one, a closed one, or a
 * database not answered yet is a page to ask again; a database that cannot be opened is lost;
 * and no page but the workbench is touched.
 *
 * NEGATIVE CONTROL, run: with one socket enough, without the quiet limit, without the
 * readyState test, without the close listener, without the storage question, and without the
 * page test, a case fails.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SOURCE = path.join(
    __dirname, '..', 'android/app/src/main/kotlin/com/vscodroid/MainActivityHelpers.kt',
);

/** The raw string after the declaration, as `trimIndent()` hands it to the WebView. */
function extract() {
    const declaration = 'internal fun connectionWatchScript()';
    const lines = fs.readFileSync(SOURCE, 'utf8').split(/\r?\n/);
    const fn = lines.findIndex((l) => l.includes(declaration));
    assert.notStrictEqual(fn, -1, `${declaration} is gone from MainActivityHelpers.kt; point this at its new home`);
    const open = lines.findIndex((l, i) => i > fn && l.trim() === '"""');
    const close = lines.findIndex((l, i) => i > open && l.trim().startsWith('"""'));
    assert.ok(open !== -1 && close > open + 1, `could not find the raw string after ${declaration}`);
    const js = lines.slice(open + 1, close).join('\n');
    // A bare $ is interpolated by Kotlin before the WebView sees the string.
    assert.ok(!js.includes('$'), 'the script has a $, which Kotlin interpolates');
    return js;
}

const SCRIPT = extract();

/** A page the script has started in, with the means to move its clock, sockets and database. */
function page({ at = 'http://127.0.0.1:13338/', top = true, storage = 'opens' } = {}) {
    class FakeSocket {
        constructor(url, protocols) {
            this.url = url;
            this.protocols = protocols;
            this.readyState = 0;
            this.listeners = {};
        }
        addEventListener(type, f) { (this.listeners[type] ||= []).push(f); }
        fire(type) { for (const f of this.listeners[type] || []) f.call(this, { type }); }
        connect() { this.readyState = 1; this.fire('open'); return this; }
        speak() { this.fire('message'); return this; }
        shut() { this.readyState = 3; this.fire('close'); return this; }
    }
    FakeSocket.OPEN = 1;
    const url = new URL(at);
    const requests = [];
    const clock = { now: 1_000_000 };
    const w = {
        WebSocket: FakeSocket,
        location: { pathname: url.pathname, protocol: url.protocol, hostname: url.hostname, port: url.port },
        Date: { now: () => clock.now },
        indexedDB: {
            open(name) {
                assert.strictEqual(name, 'vscode-web-db');
                if (storage === 'throws') throw new Error('closed');
                const r = { result: { closed: false, close() { this.closed = true; } } };
                requests.push(r);
                if (storage === 'opens') queueMicrotask(() => r.onsuccess());
                if (storage === 'fails') queueMicrotask(() => r.onerror());
                return r;
            },
        },
    };
    w.window = w;
    w.top = top ? w : {};
    vm.runInContext(SCRIPT, vm.createContext(w));
    return { w, clock, requests, FakeSocket, socket: () => new w.WebSocket('ws://127.0.0.1:13338/x') };
}

/** The answer once the database has had its turn. */
async function ask(p) {
    p.w.__vscodroidConnection(true);
    await new Promise(setImmediate);
    return p.w.__vscodroidConnection(false);
}

(async () => {
    {
        const p = page();
        p.socket().connect().speak();
        p.socket().connect().speak();
        assert.strictEqual(p.w.__vscodroidConnection(true), 'wait', 'the first answer must wait for the database');
        await new Promise(setImmediate);
        assert.strictEqual(p.w.__vscodroidConnection(false), 'alive',
            'two sockets that just spoke are a connected workbench, and reloading it ends every extension');
        assert.ok(p.requests.every((r) => r.result.closed), 'the database opened for the question is left open');
        p.clock.now += 11_000;
        assert.strictEqual(await ask(p), 'alive', 'two keepalives are ten seconds: eleven is not silence');
        p.clock.now += 2_000;
        assert.strictEqual(await ask(p), 'wait', 'sockets that say nothing for thirteen seconds are not alive');
    }
    {
        const p = page();
        p.socket().connect().speak();
        assert.strictEqual(await ask(p), 'wait', 'one socket is a workbench without its extension host');
        const second = p.socket().connect();
        assert.strictEqual(await ask(p), 'wait', 'a socket that has not spoken yet proves nothing');
        second.speak();
        assert.strictEqual(await ask(p), 'alive');
        second.readyState = 2;
        assert.strictEqual(await ask(p), 'wait', 'a socket that is closing is not a connection');
        second.shut();
        const third = p.socket().connect().speak();
        assert.strictEqual(await ask(p), 'alive', 'the socket the workbench opened anew counts');
        third.shut();
        third.readyState = 1;
        assert.strictEqual(await ask(p), 'wait', 'a closed socket is still counted');
    }
    for (const [storage, expected] of [['fails', 'lost'], ['throws', 'lost'], ['silent', 'wait']]) {
        const p = page({ storage });
        p.socket().connect().speak();
        p.socket().connect().speak();
        assert.strictEqual(await ask(p), expected, `a database that ${storage} must not be answered with alive`);
    }
    {
        const p = page();
        const s = p.socket();
        assert.ok(s instanceof p.FakeSocket && s instanceof p.w.WebSocket, 'the workbench must get a real WebSocket');
        assert.strictEqual(p.w.WebSocket.OPEN, 1, 'the constants of WebSocket must stay readable');
        assert.strictEqual(p.w.WebSocket.name, 'WebSocket');
        assert.deepStrictEqual([s.url, new p.w.WebSocket('ws://a/', ['b']).protocols], ['ws://127.0.0.1:13338/x', ['b']]);
    }
    for (const [label, where] of [
        ['a frame', { top: false }],
        ['another path', { at: 'http://127.0.0.1:13338/version' }],
        ['another host', { at: 'http://example.com:80/' }],
        ['a page on the network', { at: 'https://127.0.0.1:13338/' }],
    ]) {
        const p = page(where);
        assert.strictEqual(p.w.WebSocket, p.FakeSocket, `${label} had its WebSocket replaced`);
        assert.strictEqual(p.w.__vscodroidConnection, undefined, `${label} was given the hook`);
    }
    console.log('ok: a page whose two connections speak and whose database opens is alive, and no other is');
})().catch((e) => { console.error(e); process.exit(1); });
