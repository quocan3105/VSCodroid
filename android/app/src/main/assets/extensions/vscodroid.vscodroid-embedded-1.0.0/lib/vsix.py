"""Copies the package of PlatformIO IDE without what does not work here.

    vsix.py <vsix> <copy>

That is the extension it depends on, and its own way through a proxy. Where HTTP_PROXY is set,
as it is in this app, that puts an agent before every request which the editor cannot use, and
PlatformIO Home never hears from the editor: it could not open a project. The editor sends an
extension's requests through the proxy by itself.

It also takes clangd off its list of extensions to uninstall. There it stands in the way of
Microsoft's C/C++, which does not run here, and clangd is what completes the code instead.
"""
import json
import sys
import zipfile

PROXY = "extension/node_modules/global-agent/dist/index.js"
NO_PROXY = b'"use strict";\nexports.bootstrap = () => {};\n'


MAIN = "extension/dist/extension.js"
CLANGD = b'"llvm-vs-code-extensions.vscode-clangd",'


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
                data = data.replace(CLANGD, b"")
            new.writestr(entry, data)


if __name__ == "__main__":
    main(*sys.argv[1:])
