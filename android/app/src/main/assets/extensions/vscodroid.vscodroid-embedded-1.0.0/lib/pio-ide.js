'use strict';
/**
 * PlatformIO's own extension, which is not on Open VSX.
 *
 * What its makers publish depends on Microsoft's C/C++ extension, and that one may run only
 * in Microsoft's editors, so as it is it would be installed here and never start. It comes from
 * their release page, checked against its digest, and is installed without that dependency.
 * `clangd` does here what the other was for.
 */
const fs = require('fs');
const path = require('path');
const linux = require('./linux');

const ID = 'platformio.platformio-ide';
const VSIX = {
    url: 'https://github.com/platformio/platformio-vscode-ide/releases/download/v3.3.4/platformio-ide-3.3.4.vsix',
    sha256: '5d0f975b43a03a683f1d876ebdf375d469bc4e9e734e153d9f3cfb2754760f47',
    size: 3234431,
};

/** Downloads it and resolves with a file to install, which the caller deletes. */
async function fetchVsix() {
    const dir = path.join(linux.base(), 'tmp');
    fs.mkdirSync(dir, { recursive: true });
    const original = path.join(dir, 'platformio-ide.download');
    const file = path.join(dir, 'platformio-ide.vsix');
    try {
        await linux.fetchTo(VSIX.url, original, VSIX.size, () => {});
        if (await linux.digest(original) !== VSIX.sha256) throw new Error('The downloaded extension is not the one this version expects. Try again.');
        const { code, output } = await linux.capture(process.env.VSCODROID_PYTHON || 'python3', [path.join(__dirname, 'vsix.py'), original, file], { env: process.env });
        if (code !== 0) throw new Error(`The extension could not be prepared: ${output.trim().split('\n').pop()}`);
    } finally { fs.rmSync(original, { force: true }); }
    return file;
}

module.exports = { ID, fetchVsix };
