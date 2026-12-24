#!/usr/bin/env python3
"""Holds the simulated bench to tools that are known to flash real boards.

    pip install unicorn pyocd esptool stm32loader
    python3 scripts/embedded/check-simulator.py

A simulator written beside the tool it tests can share the tool's mistakes. So the same
simulated parts are driven here by programs this project had no hand in: pyOCD's ST-LINK
driver with the flash algorithms the chip vendors supply, Espressif's esptool, and
stm32loader. The last two come in over `droidflash serve`, which tests that as well.
"""
import os
import random
import re
import struct
import subprocess
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import simulator as sim  # noqa: E402
from pyocd.probe.stlink.constants import Commands  # noqa: E402
from pyocd.probe.stlink.stlink import STLink  # noqa: E402
from pyocd.target.builtin import (target_STM32F103RC, target_STM32F412xx, target_STM32F429xx,  # noqa: E402
                                  target_STM32L432xx)

ROOT = Path(__file__).resolve().parents[2]
CLI = next((ROOT / 'android/app/src/main/assets/extensions').glob('vscodroid.vscodroid-embedded-*')) / 'cli.js'


class Wire:
    """What pyOCD's driver calls its USB interface, with a simulated probe on the other end."""
    vendor_name, product_name, serial_number, max_packet_size, is_open = 'ST', 'STLink', '1', 64, True

    def __init__(self, probe):
        self.probe = probe

    def open(self): pass
    def close(self): pass

    def transfer(self, cmd, writeData=None, readSize=None, timeout=1000):
        self.probe.bulk_out(1, bytes(cmd).ljust(16, b'\0'))
        if writeData is not None:
            self.probe.bulk_out(1, bytes(writeData))
        if readSize is not None:
            out = b''
            while len(out) < readSize:
                out += self.probe.bulk_in(0x81, readSize, 1000)
            return out
        return None


class Algorithm:
    """A vendor's flash algorithm, called the way pyOCD calls it."""

    def __init__(self, link, algo):
        self.link, self.algo = link, algo
        self.poke(algo['load_address'], b''.join(struct.pack('<I', w) for w in algo['instructions']))

    def poke(self, address, data):
        self.link.write_mem32(address, list(data), 0, 0)

    def word(self, address, value):
        self.poke(address, struct.pack('<I', value))

    def call(self, name, *arguments):
        registers = {i: v for i, v in enumerate(arguments)}
        registers.update({9: self.algo['static_base'], 13: self.algo['begin_stack'], 14: self.algo['load_address'] | 1,
                          15: self.algo[name], 16: 0x01000000})
        for register, value in registers.items():
            self.word(0xE000EDF8, value)
            self.word(0xE000EDF4, 0x10000 | register)
        self.word(0xE000EDF0, 0xA05F0001)
        assert struct.unpack('<I', bytes(self.link.read_mem32(0xE000EDF0, 4, 0, 0)))[0] & 1 << 17, \
            f'{name} did not return: {self.link._device.probe.chip.violations}'
        self.word(0xE000EDF4, 0)
        result = struct.unpack('<I', bytes(self.link.read_mem32(0xE000EDF8, 4, 0, 0)))[0]
        assert result == 0, f'{name}{arguments} says {result}'


def vendor_algorithm(name, algo, erase_at, address=0x08000000, length=5000):
    chip = sim.Stm32(name)
    link = STLink(Wire(sim.StLink(chip)))
    link.open()
    link.set_swd_frequency(1800000)
    link.enter_debug(STLink.Protocol.SWD)
    assert abs(link.target_voltage - 3.25) < 0.01
    run = Algorithm(link, algo)
    run.word(0xE000EDF0, 0xA05F0003)
    data = random.Random(1).randbytes(length)
    if 'pc_init' in algo and algo['pc_init']:
        run.call('pc_init', address, 0, 1)
    for at in erase_at:
        run.call('pc_erase_sector', at)
    if algo.get('pc_unInit'):
        run.call('pc_unInit', 1)
    if 'pc_init' in algo and algo['pc_init']:
        run.call('pc_init', address, 0, 2)
    page = 1024
    buffer = algo['page_buffers'][0]
    for at in range(0, length, page):
        part = data[at:at + page]
        padded = part.ljust((len(part) + 7) // 8 * 8, b'\xff')
        run.poke(buffer, padded)
        run.call('pc_program_page', address + at, len(padded), buffer)
    back = bytes(link.read_mem32(address, (length + 3) & ~3, 0, 0))[:length]
    assert back == data, 'the flash does not hold what was written'
    assert not chip.violations, chip.violations
    assert not chip.notes, chip.notes
    link.close()


class Bench:
    """The simulator in this process, with `droidflash serve` lending its serial port."""

    def __init__(self, spec):
        self.dir = tempfile.TemporaryDirectory()
        self.device = sim.build(spec)
        path = os.path.join(self.dir.name, 's')
        sim.Bridge(path, [self.device])
        self.server = subprocess.Popen(['node', str(CLI), 'serve', '--tcp', '0'], stdout=subprocess.PIPE, text=True,
                                       env={**os.environ, 'VSCODROID_USB_SOCKET': path})
        line = self.server.stdout.readline()
        found = re.search(r'rfc2217://[\d.]+:\d+', line)
        assert found, line
        self.url = found[0]

    def __enter__(self): return self

    def __exit__(self, *_):
        self.server.terminate()
        self.server.wait()
        self.dir.cleanup()

    def tool(self, module, *arguments):
        return self.python(None, '-m', module, *arguments)

    def python(self, code, *arguments):
        done = subprocess.run([sys.executable, *(['-c', code] if code else []), *arguments], capture_output=True, text=True, timeout=120)
        assert done.returncode == 0, done.stdout + done.stderr
        return done.stdout


def esptool(serial, *extra):
    with Bench({'serial': serial, 'board': 'esp32'}) as bench:
        data = random.Random(2).randbytes(100000)
        file = os.path.join(bench.dir.name, 'app.bin')
        Path(file).write_bytes(data)
        out = bench.tool('esptool', '--port', bench.url, '--baud', '460800', '--chip', 'esp32', *extra, 'write-flash', '0x10000', file)
        assert bytes(bench.device.board.flash[0x10000:0x10000 + len(data)]) == data
        assert not bench.device.board.violations, bench.device.board.violations
        assert 'Hash of data verified' in out, out
        time.sleep(0.2)
        assert bench.device.board.mode == 'app'


def loader(serial):
    with Bench({'serial': serial, 'board': 'stm32'}) as bench:
        data = random.Random(3).randbytes(4000)
        file = os.path.join(bench.dir.name, 'app.bin')
        Path(file).write_bytes(data)
        # It opens a port by its name alone, so it is handed pyserial's opener of addresses instead.
        bench.python("import runpy, serial, sys; serial.Serial = lambda port, **k: serial.serial_for_url(port, **k); sys.argv[0] = 'stm32loader'; "
                     "runpy.run_module('stm32loader', run_name='__main__')", '-p', bench.url, '-e', '-w', '-v', '-n', '-f', 'F4', file)
        assert bytes(bench.device.board.flash[:4000]) == data
        assert not bench.device.board.violations, bench.device.board.violations


F4 = [0x08000000]
CASES = {
    'pyOCD writes an STM32F412 with ST\'s algorithm': lambda: vendor_algorithm('STM32F412ZG', target_STM32F412xx.FLASH_ALGO, F4),
    'pyOCD writes the second bank of an STM32F429': lambda: vendor_algorithm('STM32F429ZI', target_STM32F429xx.FLASH_ALGO, [0x08110000], 0x08110000),
    'pyOCD writes an STM32F103RC with ST\'s algorithm': lambda: vendor_algorithm('STM32F103RC', target_STM32F103RC.FLASH_ALGO, [0x08000000, 0x08000800, 0x08001000]),
    'pyOCD writes an STM32L432 with ST\'s algorithm': lambda: vendor_algorithm('STM32L432KC', target_STM32L432xx.FLASH_ALGO, [0x08000000, 0x08000800, 0x08001000]),
    'esptool with its stub, over RFC 2217 and a CP2102': lambda: esptool('cp210x'),
    'esptool without its stub, over RFC 2217 and an FT232R': lambda: esptool('ftdi', '--no-stub'),
    'stm32loader over RFC 2217 and a CH340': lambda: loader('ch340'),
}


def main():
    failed = 0
    for name, case in CASES.items():
        try:
            case()
            print(f'ok   {name}')
        except Exception as error:  # noqa: BLE001
            failed += 1
            print(f'FAIL {name}\n     {type(error).__name__}: {str(error)[-1500:]}')
    print(f'{len(CASES) - failed} of {len(CASES)} passed')
    return 1 if failed else 0


if __name__ == '__main__':
    sys.exit(main())
