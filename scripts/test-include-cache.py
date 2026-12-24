#!/usr/bin/env python3
"""scripts/include-cache.c against the libc it stands in for.

A process named cc1, which is Python, opens and resolves every path it is given, once with the
library and once without. The answers have to be the same, down to errno, for thousands of paths put together
at random from folders, files, links and "..". That the library saves anything is seen by making
a file after its folder was listed: only then do the two differ.
"""
import os
import pathlib
import random
import shutil
import subprocess
import sys
import tempfile

SOURCE = pathlib.Path(__file__).resolve().parent / "include-cache.c"
PROGRAM = """
import ctypes, os, sys
libc = ctypes.CDLL(None, use_errno=True)
libc.realpath.restype = ctypes.c_void_p
libc.realpath.argtypes = [ctypes.c_char_p, ctypes.c_char_p]
libc.free.argtypes = [ctypes.c_void_p]
to = ctypes.create_string_buffer(8192)
for line in sys.stdin:
    line = line[:-1]
    if line[0] == "+":
        os.close(os.open(line[1:], os.O_CREAT | os.O_WRONLY))
        continue
    path = line.encode()
    fd = libc.open(path, os.O_RDONLY)
    said = ctypes.get_errno() if fd < 0 else 0
    inode = os.fstat(fd).st_ino if fd >= 0 else 0
    if fd >= 0: os.close(fd)
    new = libc.realpath(path, None)
    real = ctypes.string_at(new).decode() if new else ctypes.get_errno()
    libc.free(new)
    same = ctypes.string_at(libc.realpath(path, to)).decode() == real if new else None
    print(line, said, inode, real, same, sep="|")
"""


def main() -> int:
    if not sys.platform.startswith("linux"):
        print("needs Linux")
        return 0
    with tempfile.TemporaryDirectory() as made:
        top = pathlib.Path(made).resolve()
        library, program = top / "cache.so", top / "cc1"
        # Where there is no compiler, one that was built already. Under proot fewer paths are enough of a wait.
        count = int(sys.argv[2]) if len(sys.argv) > 2 else 20000
        if len(sys.argv) > 1:
            shutil.copy(sys.argv[1], library)
        else:
            subprocess.run([os.environ.get("CC", "cc"), "-shared", "-fPIC", "-O2", "-Wall", "-Wextra", "-Werror", "-ffreestanding",
                            "-fno-stack-protector", "-o", library, SOURCE], check=True)
        for name in (program, top / "ld"):
            name.symlink_to(os.path.realpath(sys.executable))

        tree = top / "tree"
        for folder in ("a/b/c", "a/.hidden/d", "b", "empty", "many"):
            (tree / folder).mkdir(parents=True)
        for name in ("a/x.h", "a/b/x.h", "a/b/c/y.h", "a/.hidden/d/x.h", "b/x.h", "b/.dot.h", "x.h", "vector"):
            (tree / name).write_text(name)
        for i in range(3000):
            (tree / "many" / f"a-rather-long-name-of-a-header-{i}.h").touch()
        for name, target in {"link": "a/b", "b/up": "..", "a/x-link.h": "../b/x.h", "dangling.h": "nowhere",
                             "loop": "loop", "b/abs": str(tree / "a"), "file-as-folder": "x.h"}.items():
            (tree / name).symlink_to(target)
        (top / "outside").mkdir()
        (top / "outside" / "x.h").touch()

        def run(paths, preload=True, program=program, cwd=tree, trusted=str(tree)):
            env = {k: v for k, v in os.environ.items() if k not in ("LD_PRELOAD", "VSCODROID_LISTED")}
            if preload:
                env["LD_PRELOAD"] = str(library)
                if trusted is not None:
                    env["VSCODROID_LISTED"] = trusted
            done = subprocess.run([program, "-c", PROGRAM], input="\n".join(paths) + "\n", env=env, cwd=cwd, text=True,
                                  capture_output=True, check=True)
            assert not done.stderr, done.stderr
            return done.stdout.splitlines()

        parts = ["a", "b", "c", "d", ".hidden", "empty", "many", "link", "up", "abs", "loop", "file-as-folder", "..", ".",
                 "", "nowhere", "x.h", "y.h", "vector", ".dot.h", "x-link.h", "dangling.h", "a-rather-long-name-of-a-header-2999.h",
                 "a-rather-long-name-of-a-header-3000.h", "outside", "tree"]
        chance = random.Random(8)

        def walk():
            """A path made of what is really there, with a wrong turn now and then."""
            at, steps = tree, []
            for _ in range(chance.randint(1, 6)):
                # Not of folders outside, which may be closed to this user or change between two runs.
                real = os.path.realpath(at)
                there = sorted(os.listdir(real)) if os.path.isdir(real) and f"{real}/".startswith(f"{top}/") else []
                steps.append(chance.choice(there[:12] + ["..", "."]) if there and chance.random() < 0.9 else chance.choice(parts))
                at = at / steps[-1]
            return "/".join(steps)

        starts = [f"{tree}/", f"{tree}/", "", "./", "../", f"{tree}//", f"{top}/outside/", "/", "/usr/"]
        paths = {chance.choice(starts) + "/".join(chance.choice(parts) for _ in range(chance.randint(1, 6))) for _ in range(count // 2)}
        paths = sorted((paths | {chance.choice(starts[:4]) + walk() for _ in range(count // 2)}) - {""})
        chance.shuffle(paths)
        for label, options in {
            "in a trusted folder": {},
            "in one below it": {"cwd": tree / "a"},
            "in another": {"cwd": top / "outside"},
            "with two trusted": {"trusted": f"/nowhere:{tree}:/usr"},
            "with none": {"trusted": None},
            "with a neighbour of the same beginning": {"trusted": f"{tree}/a:{str(tree)[:-1]}"},
        }.items():
            with_it, without = run(paths, **options), run(paths, preload=False, cwd=options.get("cwd", tree))
            wrong = [(a, b) for a, b in zip(with_it, without) if a != b]
            assert len(with_it) == len(without) == len(paths), label
            assert not wrong, f"{label}: {len(wrong)} of {len(paths)}, first with and without:\n{wrong[0][0]}\n{wrong[0][1]}"
            found = sum(1 for line in without if line.split("|")[1] == "0")
            print(f"ok   {len(paths)} paths, {found} of them there, {label}")

        def late(name, **options):
            path = f"{tree}/b/{name}"
            answer = run([f"{tree}/b/none.h", f"+{path}", path], **options)[-1]
            return int(answer.split("|")[1])

        assert late("late-1.h") == 2, "nothing was saved: the folder was asked again"
        assert late("late-2.h", program=top / "ld") == 0, "a program that is no compiler is left alone"
        assert late("late-3.h", trusted=f"{tree}/a") == 0, "a folder that is not trusted is left alone"
        assert late("late-4.h", trusted=None) == 0, "without VSCODROID_LISTED nothing changes"
        print("ok   it saves the calls of a compiler in a trusted folder, and no others")
    return 0


if __name__ == "__main__":
    sys.exit(main())
