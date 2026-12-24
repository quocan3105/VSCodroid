"""Unpacks a root filesystem into the app's own storage.

    untar.py <archive> <directory>

Android refuses an app hard links, device nodes and other owners, and all three are in a
root filesystem. A hard link becomes a copy, a node is left out, and the owner is whoever
unpacks, which is what proot shows as root anyway. A name that leads outside the
directory, by itself or through a link, ends the run.
"""
import os
import shutil
import sys
import tarfile


def inside(root, name):
    path = os.path.normpath(os.path.join(root, name))
    if path != root and not path.startswith(root + os.sep):
        raise SystemExit(f"{name} is outside the archive's own directory")
    parent = os.path.realpath(os.path.dirname(path)) if path != root else root
    if parent != root and not parent.startswith(root + os.sep):
        raise SystemExit(f"{name} goes through a link that leaves the directory")
    return path


def main(archive, directory):
    os.makedirs(directory, exist_ok=True)
    root = os.path.realpath(directory)
    directories = []
    with tarfile.open(archive, "r|*") as tar:
        for member in tar:
            path = inside(root, member.name)
            if member.isdir():
                os.makedirs(path, exist_ok=True)
                directories.append((path, member.mode))
                continue
            os.makedirs(os.path.dirname(path), exist_ok=True)
            if os.path.lexists(path):
                os.unlink(path)
            if member.issym():
                os.symlink(member.linkname, path)
            elif member.islnk():
                shutil.copy2(inside(root, member.linkname), path, follow_symlinks=False)
            elif member.isfile():
                with open(path, "wb") as out:
                    shutil.copyfileobj(tar.extractfile(member), out, 1 << 20)
                os.chmod(path, member.mode & 0o777 | 0o600)
                # apt asks for a package list only if it is newer than this. With today's date on
                # the image's old one it would be told that nothing changed, and look for
                # files the archive has since replaced.
                os.utime(path, (member.mtime, member.mtime))
    # Last, and never without the owner's own bits: a directory made read only first could not be filled.
    for path, mode in reversed(directories):
        os.chmod(path, mode & 0o777 | 0o700)


if __name__ == "__main__":
    main(*sys.argv[1:])
