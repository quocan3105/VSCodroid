#!/usr/bin/env python3
"""Take out of the assets what a tablet never reads, before Gradle packs them.

    slim-assets.py [--assets <dir>] [--dry-run]
    slim-assets.py --self-test

The published app carries every language, and files that only a developer of the editor opens.
Run last, after every script that puts something into `assets/`; a second run finds nothing to do.
What goes, and what is lost with it, stands beside each rule. A rule that finds nothing in a tree
that was not cut before is an error: the file moved, and the megabytes came back without a word.
"""

import argparse
import importlib.util
import json
import pathlib
import sys
import tempfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
ASSETS = ROOT / "android/app/src/main/assets"
MARK = "assets-cut.txt"  # Beside the folder, not in it: the app has no use for it.
REH = "vscode-reh"


def files(root, *patterns):
    return sorted({p for pattern in patterns for p in root.glob(pattern) if p.is_file() and not p.is_symlink()})


def backgrounds(assets):
    """The two moving pictures of fish behind the chat stand still: 19.4 MB, more than Node."""
    for theme in ("light", "dark"):
        media = assets / REH / "out/vs/sessions/services/chatBackground/browser/media"
        still, moving = media / f"koi-{theme}-static.webp", media / f"koi-{theme}.webp"
        if still.is_file() and moving.is_file():
            yield moving, still.read_bytes()


def voices(assets):
    """Samples of the voices of Copilot's voice mode, which needs a microphone service that is not here."""
    return files(assets / REH, "out/vs/workbench/contrib/agentsVoice/browser/media/*.mp3")


def ripgrep(assets):
    """A second copy. FirstRunSetup puts a link to lib/arm64-v8a/libripgrep.so in its place."""
    return files(assets / REH, "node_modules/@vscode/ripgrep-universal/bin/linux-arm64/rg")


def source_maps(assets):
    """For the debugger of whoever writes the editor."""
    return files(assets, f"{REH}/**/*.map", "extensions/**/*.map", "usr/lib/node_modules/**/*.map")


def types(assets):
    """Declarations of packages, for whoever compiles against them. TypeScript's own `lib.*.d.ts` stay: they are what the editor completes from."""
    found = [p for end in ("ts", "mts", "cts") for p in files(assets, f"{REH}/**/node_modules/**/*.d.{end}", f"extensions/**/node_modules/**/*.d.{end}")]
    return [p for p in found if "/typescript/lib/" not in p.as_posix()]


def leftovers(assets):
    """What a build left behind, and starters of programs for Windows."""
    return files(assets, f"{REH}/node_modules/**/obj.target/**/*", "usr/lib/python3.*/site-packages/pip/_vendor/distlib/*.exe")


def get_pip(assets):
    """Installs pip where Python has no ensurepip. The Python here has it."""
    if not files(assets, "usr/lib/python3.*/ensurepip/_bundled/pip-*.whl"):
        return []
    return files(assets, "extensions/ms-python.python-*/python_files/get-pip.py")


def translations(assets):
    """Thirteen languages of the interface. Vietnamese is not one of them: vscode-loc has none, and the app then shows English."""
    return files(assets / "nls", "*.json")


def browser_builds(assets):
    """The half of an extension for an editor without a server. Code - OSS leaves it out of its own extensions here too."""
    found = []
    for manifest in files(assets, "extensions/*/package.json"):
        described = json.loads(manifest.read_text(encoding="utf-8"))
        if described.get("main") and described.get("browser"):
            found += files(manifest.parent, str(described["browser"]).removeprefix("./"))
    return found


RULES = [backgrounds, voices, ripgrep, source_maps, types, leftovers, get_pip, translations, browser_builds]


def icu(assets, dry):
    spec = importlib.util.spec_from_file_location("slim_icu", pathlib.Path(__file__).with_name("slim-icu.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    saved = 0
    for library in files(assets, "usr/lib/libicudata.so.*"):
        elf = library.read_bytes()
        try:
            done = module.rewrite(elf)
        except module.Refused as error:
            sys.exit(f"  ERROR: {library.name}: {error}")
        if done:
            saved += len(elf) - len(done[0])
            if not dry:
                library.write_bytes(done[0])
    return saved


def slim(assets, rules, dry=False, say=print):
    """Bytes saved. Raises LookupError where a rule has nothing to do in a tree it never saw."""
    mark = assets.parent / MARK
    before = mark.is_file()
    total, idle = 0, []
    for rule in rules:
        saved = 0
        for found in rule(assets):
            path, instead = found if isinstance(found, tuple) else (found, None)
            saved += path.stat().st_size - len(instead or b"")
            if dry:
                continue
            if instead is None:
                path.unlink()
            else:
                path.write_bytes(instead)
        if saved:
            say(f"  {saved / 1e6:6.1f} MB  {rule.__name__}: {rule.__doc__.splitlines()[0]}")
        else:
            idle.append(rule.__name__)
        total += saved
    if idle and not before:
        raise LookupError(f"nothing found for {', '.join(idle)}; look where it went")
    if not dry:
        for directory in sorted((d for d in assets.rglob("*") if d.is_dir() and not d.is_symlink()), key=lambda d: -len(d.parts)):
            if not any(directory.iterdir()):
                directory.rmdir()
        mark.write_text("Cut by scripts/slim-assets.py\n")
    return total


def self_test():
    with tempfile.TemporaryDirectory() as directory:
        assets = pathlib.Path(directory) / "assets"
        def put(name, text="x" * 100):
            (assets / name).parent.mkdir(parents=True, exist_ok=True)
            (assets / name).write_text(text)
        media = f"{REH}/out/vs/sessions/services/chatBackground/browser/media"
        gone = [
            f"{REH}/out/vs/workbench/contrib/agentsVoice/browser/media/maya.mp3", f"{REH}/node_modules/@vscode/ripgrep-universal/bin/linux-arm64/rg",
            f"{REH}/node_modules/a/a.js.map", f"{REH}/node_modules/a/a.d.ts", "extensions/x.y-1/node_modules/b/b.d.cts", f"{REH}/node_modules/k/obj.target/k.node",
            "extensions/ms-python.python-1/python_files/get-pip.py", "nls/ja.json", "extensions/x.y-1/dist/web.cjs",
        ]
        kept = [
            f"{REH}/node_modules/a/a.js", f"{REH}/extensions/node_modules/typescript/lib/lib.dom.d.ts", f"{REH}/out/x.d.ts",
            "usr/lib/python3.14/ensurepip/_bundled/pip-26-py3-none-any.whl", "extensions/x.y-1/dist/node.js", "extensions/x.y-1/package.json",
        ]
        for name in gone + kept:
            put(name)
        put("extensions/x.y-1/package.json", '{"main": "./dist/node.js", "browser": "./dist/web.cjs"}')
        for theme in ("light", "dark"):
            put(f"{media}/koi-{theme}.webp", "moving" * 50)
            put(f"{media}/koi-{theme}-static.webp", theme)
        assert slim(assets, RULES, dry=True, say=lambda _: None) > 0
        assert all((assets / n).is_file() for n in gone), "a dry run removes nothing"
        slim(assets, RULES, say=lambda _: None)
        assert not [n for n in gone if (assets / n).exists()], [n for n in gone if (assets / n).exists()]
        assert all((assets / n).is_file() for n in kept), [n for n in kept if not (assets / n).is_file()]
        assert (assets / f"{media}/koi-dark.webp").read_text() == "dark"
        assert not (assets / "nls").exists(), "no empty folders are left"
        assert slim(assets, RULES, say=lambda _: None) == 0, "a second run has nothing to do"
        (assets.parent / MARK).unlink()
        try:
            slim(assets, RULES, say=lambda _: None)
        except LookupError as error:
            assert "voices" in str(error)
        else:
            raise AssertionError("a tree in which nothing is found is refused")
    print("ok: what is not read goes, what is read stays")


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--assets", type=pathlib.Path, default=ASSETS)
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--self-test", action="store_true")
    options = parser.parse_args()
    if options.self_test:
        self_test()
        return
    print("=== What a tablet never reads ===")
    cut = icu(options.assets, options.dry_run)
    if cut:
        print(f"  {cut / 1e6:6.1f} MB  icu: languages other than English and Vietnamese; see slim-icu.py")
    try:
        total = slim(options.assets, RULES, options.dry_run)
    except LookupError as error:
        sys.exit(f"  ERROR: {error}")
    print(f"  {(cut + total) / 1e6:6.1f} MB in all")


if __name__ == "__main__":
    main()
