'use strict';
/**
 * Serves one serial port as RFC 2217, for a tool that wants a port of its own:
 * esptool, pyserial's miniterm, `pio test`.
 *
 * On loopback, where any app on the device can connect, so it runs only while it is asked
 * to and for one client at a time.
 */
const net = require('net');

const IAC = 255;
const DONT = 254;
const DO = 253;
const WONT = 252;
const WILL = 251;
const SB = 250;
const SE = 240;
const BINARY = 0;
const SGA = 3;
const COM_PORT = 44;
const KNOWN = new Set([BINARY, SGA, COM_PORT]);

function serve(port, { host = '127.0.0.1', number = 0, log = () => {} } = {}) {
    let client = null;
    const lines = { dtr: false, rts: false };
    const server = net.createServer((socket) => {
        if (client) { socket.destroy(); return; }
        client = socket;
        socket.setNoDelay(true);
        log('A tool connected');
        const agreed = new Set();
        const send = (...bytes) => { if (!socket.destroyed) socket.write(Buffer.from(bytes)); };
        const answer = (command, bytes) => send(IAC, SB, COM_PORT, command + 100, ...bytes.flatMap((b) => (b === IAC ? [IAC, IAC] : [b])), IAC, SE);

        let held;
        const apply = () => port.setSignals({ dataTerminalReady: lines.dtr, requestToSend: lines.rts });
        const option = async (b) => {
            const command = b[0];
            const value = b.subarray(1);
            if (command === 1) {
                const baud = value.readUInt32BE(0);
                if (baud) await port.setBaudRate(baud);
                const now = Buffer.alloc(4);
                now.writeUInt32BE(port.options.baudRate);
                answer(1, [...now]);
            } else if (command === 2) {
                if (value[0]) await port.configure({ dataBits: value[0] });
                answer(2, [port.options.dataBits]);
            } else if (command === 3) {
                if (value[0]) await port.configure({ parity: ['', 'none', 'odd', 'even'][value[0]] || 'none' });
                answer(3, [{ none: 1, odd: 2, even: 3 }[port.options.parity]]);
            } else if (command === 4) {
                if (value[0]) await port.configure({ stopBits: value[0] === 2 ? 2 : 1 });
                answer(4, [port.options.stopBits]);
            } else if (command === 5) {
                const v = value[0];
                if (v === 8 || v === 9) lines.dtr = v === 8;
                if (v === 11 || v === 12) lines.rts = v === 11;
                clearTimeout(held);
                // An ESP32 is put in its bootloader by setting DTR and then releasing RTS. A client
                // takes 50 ms between the two and the board waits a few, so it would start its
                // firmware in the gap. The first is kept back until the second is there to go with it.
                if (v === 8 && lines.rts) held = setTimeout(() => then(apply), 500);
                else if (v >= 8 && v !== 10) await apply();
                // Asked rather than told: flow control is off, the lines are as they were set.
                answer(5, [v === 0 ? 1 : v === 7 ? (lines.dtr ? 8 : 9) : v === 10 ? (lines.rts ? 11 : 12) : v]);
            } else if (command === 12) answer(12, [value[0]]);
        };

        const listener = (data) => {
            if (socket.destroyed) return;
            socket.write(data.includes(IAC) ? Buffer.from([...data].flatMap((b) => (b === IAC ? [IAC, IAC] : [b]))) : data);
        };
        port.listeners.add(listener);

        // One thing after another: a line change must not overtake the bytes sent before it.
        let work = Promise.resolve();
        const then = (f) => { work = work.then(f).catch((e) => { log(e.message); socket.destroy(); }); };
        let state = 'data';
        let verb = 0;
        let sub = [];
        socket.on('data', (chunk) => {
            const out = [];
            const flush = () => { if (out.length) { const data = Buffer.from(out.splice(0)); then(() => port.write(data)); } };
            for (const b of chunk) {
                if (state === 'data') { if (b === IAC) state = 'iac'; else out.push(b); }
                else if (state === 'iac') {
                    if (b === IAC) { out.push(IAC); state = 'data'; }
                    else if (b === SB) { sub = []; state = 'sub'; }
                    else if (b >= WILL) { verb = b; state = 'option'; }
                    else state = 'data';
                } else if (state === 'option') {
                    state = 'data';
                    const reply = verb === WILL ? (KNOWN.has(b) ? DO : DONT) : verb === DO ? (KNOWN.has(b) ? WILL : WONT) : 0;
                    // Answered once each, or two agreeing ends would go on agreeing for ever.
                    if (reply && !agreed.has(`${reply}/${b}`)) { agreed.add(`${reply}/${b}`); send(IAC, reply, b); }
                } else if (state === 'sub') { if (b === IAC) state = 'subiac'; else sub.push(b); }
                else if (b === IAC) { sub.push(IAC); state = 'sub'; }
                else {
                    state = 'data';
                    if (sub[0] === COM_PORT) { flush(); const body = Buffer.from(sub.slice(1)); then(() => option(body)); }
                }
            }
            flush();
        });
        socket.on('error', () => {});
        socket.on('close', () => { clearTimeout(held); port.listeners.delete(listener); client = null; log('The tool disconnected'); });
    });
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(number, host, () => resolve({
            url: `rfc2217://${host}:${server.address().port}`,
            close: () => new Promise((done) => { if (client) client.destroy(); server.close(done); }),
        }));
    });
}

module.exports = { serve };
