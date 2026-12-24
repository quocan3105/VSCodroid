"""Copies an extension's package without the other extensions it depends on.

    vsix.py <vsix> <copy>
"""
import json
import sys
import zipfile


def main(source, target):
    with zipfile.ZipFile(source) as old, zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED) as new:
        for entry in old.infolist():
            data = old.read(entry)
            if entry.filename == "extension/package.json":
                manifest = json.loads(data)
                manifest.pop("extensionDependencies", None)
                data = json.dumps(manifest, ensure_ascii=False, indent=2).encode()
            new.writestr(entry, data)


if __name__ == "__main__":
    main(*sys.argv[1:])
