"""Copies the package of PlatformIO IDE without what does not work here.

    vsix.py <vsix> <copy>

That is the extension it depends on, and its own way through a proxy. Where HTTP_PROXY is set,
as it is in this app, that puts an agent before every request which the editor cannot use, and
PlatformIO Home never hears from the editor: it could not open a project. The editor sends an
extension's requests through the proxy by itself.

It also takes clangd off its list of extensions to uninstall. There it stands in the way of
Microsoft's C/C++, which does not run here, and clangd is what completes the code instead.

And its buttons wait for what they start. They are there as soon as a project is open, and
Build, Upload and the others only after PlatformIO read the project, eight seconds later on a
Galaxy Tab S8. In between they said "command 'platformio-ide.build' not found". Now one press
is kept for up to a minute, and the ones after it are the same press.
"""
import json
import re
import sys
import zipfile

PROXY = "extension/node_modules/global-agent/dist/index.js"
NO_PROXY = b'"use strict";\nexports.bootstrap = () => {};\n'


MAIN = "extension/dist/extension.js"
CLANGD = b'"llvm-vs-code-extensions.vscode-clangd",'
# The names in it are a minifier's, so they are taken from what is there.
PRESSED = re.compile(rb"async onButtonClick\((\w+)\)\{(?=for\(const \w+ of \1\.commands\).{0,300}?await (\w+)\(\)\.commands\.executeCommand)", re.S)
WAITS = (rb"async onButtonClick(\1){if(this._waits)return;this._waits=!0;"
         rb"try{for(let n=0;n<120&&\1.commands.length&&!(await \2().commands.getCommands()).includes(\1.commands[0].id);n++)"
         rb"await new Promise((e=>setTimeout(e,500)))}finally{this._waits=!1}")


def main(source, target):
    with zipfile.ZipFile(source) as old, zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED) as new:
        for entry in old.infolist():
            data = old.read(entry)
            if entry.filename == "extension/package.json":
                manifest = json.loads(data)
                manifest.pop("extensionDependencies", None)
                data = json.dumps(manifest, ensure_ascii=False, indent=2).encode()
            elif entry.filename == PROXY:
                data = NO_PROXY
            elif entry.filename == MAIN:
                data = PRESSED.sub(WAITS, data.replace(CLANGD, b""), count=1)
            new.writestr(entry, data)


if __name__ == "__main__":
    main(*sys.argv[1:])
