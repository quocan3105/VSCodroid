"""Lets the platforms for Arm chips install on arm64 Linux.

Copied into PlatformIO's own Python and loaded by vscodroid.pth beside it. The registry has
Arm GCC for this system in five versions only, and platforms ask for others: ststm32 wants
GCC 7 for ST's HAL and for CMSIS, and 9.2 for Mbed, so `pio run` would end before it began.
Where none of the five will do it takes 9.3, the closest one, which both build with.
"""
import importlib.util
import sys

NAME = "toolchain-gccarmnoneeabi"
# https://api.registry.platformio.org/v3/packages/platformio/tool/toolchain-gccarmnoneeabi
BUILT = ("1.50401.190816", "1.90301.200702", "1.100301.220327", "1.120301.0", "1.140201.0")
CLOSEST = "~1.90301.0"


def exists(wanted):
    from semantic_version import SimpleSpec, Version

    try:
        return any(Version(version) in SimpleSpec(wanted) for version in BUILT)
    except ValueError:  # An address, or something else the project chose itself.
        return True


def patch(base):
    listed = base.packages.fget

    def packages(self):
        found = listed(self)
        gcc = found.get(NAME)
        if gcc and not exists(gcc.get("version") or "*"):
            gcc["version"] = CLOSEST
        return found

    base.packages = property(packages)


class Finder:
    """Waits for the one module, so that nothing else starts slower."""

    def find_spec(self, name, path=None, target=None):
        if name != "platformio.platform.base":
            return None
        sys.meta_path.remove(self)
        spec = importlib.util.find_spec(name)
        run = spec.loader.exec_module

        def exec_module(module):
            run(module)
            from platformio.util import get_systype

            if get_systype() == "linux_aarch64":
                patch(module.PlatformBase)

        spec.loader.exec_module = exec_module
        return spec


sys.meta_path.insert(0, Finder())
