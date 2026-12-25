#!/usr/bin/env python3
"""A bench of boards for the flashing tools, with no board on it.

    simulator.py <socket> <bench.json>

Serves the USB bridge's protocol (UsbFrames.kt) on a Unix socket, with devices behind it
that behave as the real ones do on the wire: an ST-LINK with an STM32, the chip's own USB
and serial bootloaders, an ESP32's ROM and flasher stub, and the four families of USB
serial chips in front of them. `droidflash` runs against it unchanged.

The STM32 is not a script that answers "done". Its core is emulated by Unicorn, so the
loader the tool puts in RAM is really executed, and its flash follows the reference
manual: locked until the keys, programming only clears bits, the wrong width or an
unerased cell is an error, and it is busy for a while. Anything a tool does that a chip
would punish some other way is kept in `violations` and fails the test that did it.

Needs: pip install unicorn
"""
import json
import os
import queue
import re
import socket
import struct
import sys
import threading
import time
import zlib
from hashlib import md5

from unicorn import (UC_ARCH_ARM, UC_HOOK_INTR, UC_HOOK_MEM_INVALID, UC_MODE_MCLASS,
                     UC_MODE_THUMB, Uc, UcError)
from unicorn.arm_const import (UC_ARM_REG_LR, UC_ARM_REG_PC, UC_ARM_REG_R0, UC_ARM_REG_SP,
                               UC_ARM_REG_XPSR)

K = 1024
KEY1, KEY2 = 0x45670123, 0xCDEF89AB


class Violation(Exception):
    pass


# ---------------------------------------------------------------- the STM32

class FlashController:
    """One of the three flash controllers, by the register names of the manual."""

    def __init__(self, chip, kind, base, sectors):
        self.chip, self.kind, self.base, self.sectors = chip, kind, base, sectors
        self.offsets = {
            'f1': {0x04: 'KEYR', 0x0C: 'SR', 0x10: 'CR', 0x14: 'AR', 0x1C: 'OBR'},
            'f4': {0x04: 'KEYR', 0x0C: 'SR', 0x10: 'CR', 0x14: 'OPTCR'},
            'l4': {0x00: 'ACR', 0x08: 'KEYR', 0x10: 'SR', 0x14: 'CR', 0x20: 'OPTR'},
        }[kind]
        self.busy_bit = 1 << 0 if kind == 'f1' else 1 << 16
        self.lock_bit = 1 << 7 if kind == 'f1' else 1 << 31
        self.busy = 0
        # The option registers as a chip leaves the factory: the watchdog is started by software only.
        self.regs = {'OPTR': 0xFF8FF8AA, 'OPTCR': 0x0FFFAAED, 'OBR': 0x03FFFFFC, 'ACR': 0, 'AR': 0, 'SR': 0, 'CR': self.lock_bit}
        self.erased = []
        self.reset()

    def reset(self):
        self.regs['SR'] = 0
        self.regs['CR'] = self.lock_bit
        self.keys = 0
        self.half = None
        self.dead = False

    def read(self, offset):
        name = self.offsets.get(offset)
        if name == 'SR':
            if self.busy:
                self.busy -= 1
                return self.regs['SR'] | self.busy_bit
        return self.regs.get(name, 0)

    def error(self, bit, why):
        self.regs['SR'] |= bit
        self.chip.log(f'flash error: {why}')

    def write(self, offset, value):
        name = self.offsets.get(offset)
        if name == 'KEYR':
            if self.dead:
                return
            if self.keys == 0 and value == KEY1:
                self.keys = 1
            elif self.keys == 1 and value == KEY2:
                self.regs['CR'] &= ~self.lock_bit
                self.keys = 0
            else:
                self.dead = True  # until the next reset, as the manual has it
        elif name == 'SR':
            self.regs['SR'] &= ~value
        elif name == 'CR':
            if self.regs['CR'] & self.lock_bit:
                return
            if self.busy:
                self.chip.violate('FLASH_CR written while the flash is busy')
            start = 1 << 6 if self.kind == 'f1' else 1 << 16
            self.regs['CR'] = value & ~start
            if value & start:
                self.begin(value)
        elif name in ('ACR', 'AR'):
            self.regs[name] = value

    def begin(self, cr):
        if cr & 0b10:
            if self.kind == 'f1':
                index = self.sector_at(self.regs['AR'])
            elif self.kind == 'f4':
                number = cr >> 3 & 0x1F
                index = number - 4 if number >= 16 else number
                if self.chip.banks == 1 and number > 11 and len(self.sectors) <= 12:
                    index = len(self.sectors)
            else:
                index = (cr >> 3 & 0xFF) + (len(self.sectors) // 2 if cr & 1 << 11 else 0)
            if index is None or index >= len(self.sectors):
                return self.error(1 << 4, f'erase of a sector that is not there ({index})')
            at = sum(self.sectors[:index])
            self.chip.flash[at:at + self.sectors[index]] = b'\xff' * self.sectors[index]
            self.erased.append(index)
            self.busy = 12
        elif cr & 0b100:
            self.chip.flash[:] = b'\xff' * len(self.chip.flash)
            self.erased.append('all')
            self.busy = 40
        else:
            self.chip.violate('an erase was started with neither SER nor MER')

    def sector_at(self, address):
        at = 0x08000000
        for index, size in enumerate(self.sectors):
            if at <= address < at + size:
                return index
            at += size
        return None

    def program(self, at, size, value):
        """The bus writes `value` to the flash."""
        cr = self.regs['CR']
        data = value.to_bytes(size, 'little')
        if self.busy:
            self.chip.violate(f'0x{0x08000000 + at:x} written while the flash is busy')
        if cr & self.lock_bit or not cr & 1:
            return self.error(1 << 4 if self.kind == 'f1' else 1 << 7, 'write without PG')
        want = {'f1': 2, 'l4': 4}.get(self.kind) or 1 << (cr >> 8 & 3)
        if size != want or at % size:
            return self.error(1 << (2 if self.kind == 'f1' else 6), f'{size} bytes at {at:#x}, want {want}')
        if self.kind == 'l4':
            # Two words make one double word, the low one first.
            if self.half is None:
                if at % 8:
                    return self.error(1 << 5, 'a double word that starts in the middle')
                self.half = (at, data)
                return None
            first, low = self.half
            self.half = None
            if at != first + 4:
                return self.error(1 << 5, 'the halves of a double word do not meet')
            at, data = first, low + data
        cells = self.chip.flash[at:at + len(data)]
        if self.kind != 'f4' and any(c != 0xFF for c in cells) and any(data):
            return self.error(1 << (2 if self.kind == 'f1' else 3), f'0x{0x08000000 + at:x} is not erased')
        self.chip.flash[at:at + len(data)] = bytes(a & b for a, b in zip(cells, data))
        self.chip.programmed += len(data)
        self.busy = 3
        return None


F4_SECTORS = [16 * K] * 4 + [64 * K] + [128 * K] * 7
CHIPS = {
    'STM32F407VG': dict(id=0x413, core=0x410FC241, kind='f4', base=0x40023C00, sectors=F4_SECTORS, ram=128, size_at=0x1FFF7A22),
    'STM32F429ZI': dict(id=0x419, core=0x410FC241, kind='f4', base=0x40023C00, sectors=F4_SECTORS * 2, ram=192, size_at=0x1FFF7A22, banks=2),
    'STM32F412ZG': dict(id=0x441, core=0x410FC241, kind='f4', base=0x40023C00, sectors=F4_SECTORS, ram=256, size_at=0x1FFF7A22),
    'STM32F401CC': dict(id=0x423, core=0x410FC241, kind='f4', base=0x40023C00, sectors=F4_SECTORS[:6], ram=64, size_at=0x1FFF7A22),
    'STM32F103C8': dict(id=0x410, core=0x411FC231, kind='f1', base=0x40022000, sectors=[K] * 64, ram=20, size_at=0x1FFFF7E0),
    'STM32F103RC': dict(id=0x414, core=0x411FC231, kind='f1', base=0x40022000, sectors=[2 * K] * 128, ram=48, size_at=0x1FFFF7E0),
    'STM32F030F4': dict(id=0x444, core=0x410CC200, kind='f1', base=0x40022000, sectors=[K] * 16, ram=4, size_at=0x1FFFF7CC),
    'STM32G071RB': dict(id=0x460, core=0x410CC601, kind='l4', base=0x40022000, sectors=[2 * K] * 64, ram=36, size_at=0x1FFF75E0),
    'STM32G474RE': dict(id=0x469, core=0x410FC241, kind='l4', base=0x40022000, sectors=[2 * K] * 256, ram=96, size_at=0x1FFF75E0, banks=2, option=1 << 22),
    'STM32L432KC': dict(id=0x435, core=0x410FC241, kind='l4', base=0x40022000, sectors=[2 * K] * 128, ram=48, size_at=0x1FFF75E0),
}


class Stm32:
    """The chip, as seen from its debug port."""

    def __init__(self, name, asleep=False, protected=False):
        spec = CHIPS[name]
        self.name, self.spec = name, spec
        self.asleep = asleep      # does not answer on SWD unless it is held in reset
        self.protected = protected
        self.banks = spec.get('banks', 1)
        self.flash = bytearray(b'\xff' * sum(spec['sectors']))
        # Something is on it already: a tool that forgets to erase must not pass.
        self.flash[:4096] = bytes(range(256)) * 16
        self.controller = FlashController(self, spec['kind'], spec['base'], spec['sectors'])
        if 'option' in spec:
            self.controller.regs['OPTR'] |= spec['option']
        self.violations, self.notes = [], []
        self.programmed = 0
        self.booted = None
        self.in_reset = False
        self.halted = False
        self.debug = 0
        self.demcr = 0
        self.masked = False
        self.value = 0
        self.uc = Uc(UC_ARCH_ARM, UC_MODE_THUMB | UC_MODE_MCLASS)
        self.uc.mem_map(0x20000000, 256 * K)
        self.uc.mmio_map(0x08000000, max(len(self.flash), 4096), self._flash_read, None, self._flash_write, None)
        self.uc.mmio_map(spec['base'] & ~0xFFF, 0x1000, self._reg_read, None, self._reg_write, None)
        # What vendors' own loaders touch besides: the watchdog, which is not running, and the chip's id.
        self.uc.mmio_map(0x40003000, 0x1000, lambda *_: 0, None, lambda *_: None, None)
        self.uc.mmio_map(0xE0042000, 0x1000, lambda *_: 0x10000000 | spec['id'], None, lambda *_: None, None)
        self.uc.hook_add(UC_HOOK_INTR, self._interrupt)
        self.uc.hook_add(UC_HOOK_MEM_INVALID, self._invalid)

    def log(self, text):
        self.notes.append(text)

    def violate(self, text):
        self.violations.append(text)

    # What the running code sees
    def _flash_read(self, uc, offset, size, _):
        return int.from_bytes(self.flash[offset:offset + size], 'little')

    def _flash_write(self, uc, offset, size, value, _):
        self.controller.program(offset, size, value)

    def _reg_read(self, uc, offset, size, _):
        return self.controller.read(offset - (self.spec['base'] & 0xFFF))

    def _reg_write(self, uc, offset, size, value, _):
        self.controller.write(offset - (self.spec['base'] & 0xFFF), value)

    def _interrupt(self, uc, number, _):
        self.halted = number == 7  # a breakpoint
        if not self.halted:
            self.violate(f'the core took exception {number}')
        uc.emu_stop()

    def _invalid(self, uc, access, address, size, value, _):
        self.violate(f'the core touched 0x{address:08x}')
        return False

    # What the debug port sees
    def read(self, address, size):
        if 0x08000000 <= address < 0x08000000 + len(self.flash):
            if self.protected:
                raise IndexError
            at = address - 0x08000000
            return bytes(self.flash[at:at + size])
        if 0x20000000 <= address and address + size <= 0x20000000 + self.spec['ram'] * K:
            return bytes(self.uc.mem_read(address, size))
        return b''.join(struct.pack('<I', self._word(a)) for a in range(address, address + size, 4))

    def _word(self, a):
        small = (self.spec['core'] >> 4 & 0xFFF) in (0xC20, 0xC60)
        if a == 0xE000ED00:
            return self.spec['core']
        if a == (0x40015800 if small else 0xE0042000):
            return 0x10000000 | self.spec['id']
        if a == self.spec['size_at'] & ~3:
            return len(self.flash) // K << (self.spec['size_at'] % 4 * 8)
        if a == 0xE000EDF0:
            return self.debug & 0xF | 1 << 16 | (1 << 17 if self.halted else 0)
        if a == 0xE000EDF8:
            return self.value
        if a == 0xE000EDFC:
            return self.demcr
        if self.spec['base'] <= a < self.spec['base'] + 0x100:
            return self.controller.read(a - self.spec['base'])
        if a in (0xE000ED0C, 0xE000ED30):
            return 0
        raise IndexError

    def write(self, address, data):
        if 0x08000000 <= address < 0x08000000 + len(self.flash):
            for i in range(0, len(data), 4):
                self.controller.program(address - 0x08000000 + i, 4, int.from_bytes(data[i:i + 4], 'little'))
            return
        if 0x20000000 <= address and address + len(data) <= 0x20000000 + self.spec['ram'] * K:
            self.uc.mem_write(address, bytes(data))
            return
        for i in range(0, len(data), 4):
            self._set(address + i, int.from_bytes(data[i:i + 4], 'little'))

    REGISTERS = [UC_ARM_REG_R0 + i for i in range(13)] + [UC_ARM_REG_SP, UC_ARM_REG_LR, UC_ARM_REG_PC, UC_ARM_REG_XPSR]

    def _set(self, a, v):
        if a == 0xE000EDF0:
            if v >> 16 != 0xA05F:
                return
            was, self.debug = self.debug, v & 0xF
            if (was ^ self.debug) & 8 and not self.halted and self.debug & 1:
                self.violate('C_MASKINTS changed while the core runs')
            if (was ^ self.debug) & 8 and self.halted and not self.debug & 2:
                self.violate('C_MASKINTS changed in the write that lets the core go')
            if self.debug & 1 and self.debug & 2:
                self.halted = True
            elif self.halted:
                self.run()
        elif a == 0xE000EDF8:
            self.value = v
        elif a == 0xE000EDF4:
            if not self.halted:
                self.violate('a core register was reached while the core runs')
            register = self.REGISTERS[v & 0x7F]
            if v & 0x10000:
                if v & 0x7F == 15:
                    self.pc = self.value
                elif v & 0x7F == 16:
                    self.thumb = bool(self.value & 1 << 24)
                else:
                    self.uc.reg_write(register, self.value)
            else:
                self.value = self.uc.reg_read(register) & 0xFFFFFFFF
        elif a == 0xE000EDFC:
            self.demcr = v
        elif a == 0xE000ED0C:
            if v == 0x05FA0004:
                self.reset()
        elif self.spec['base'] <= a < self.spec['base'] + 0x100:
            self.controller.write(a - self.spec['base'], v)
        elif a not in (0xE000ED30,):
            raise IndexError

    pc, thumb = 0, True

    def run(self):
        self.halted = False
        if self.booted is not None and self.pc is None:
            return
        if self.pc is None:
            self.boot()
            return
        if not self.thumb:
            self.violate('the core was started without the Thumb bit')
        try:
            self.uc.emu_start(self.pc | 1, 0xFFFFFFFE, timeout=20_000_000)
        except UcError as error:
            self.violate(f'the core stopped on {error}')
        self.pc = self.uc.reg_read(UC_ARM_REG_PC)

    def boot(self):
        """What happens at the reset vector: the firmware runs, if there is one."""
        stack, entry = struct.unpack('<II', self.flash[:8])
        good = 0x20000000 < stack <= 0x20000000 + 256 * K and entry & 1 and 0x08000000 < entry < 0x08000000 + len(self.flash)
        self.booted = good

    def reset(self):
        self.controller.reset()
        self.pc = None
        self.booted = None
        self.asleep = False
        self.debug &= ~0xA
        if self.in_reset:
            return
        if self.demcr & 1 and self.debug & 1:
            self.halted = True
            self.pc = struct.unpack('<I', self.flash[4:8])[0] & ~1
        else:
            self.halted = False
            self.boot()


# ---------------------------------------------------------------- USB devices

def endpoint(address, kind=2, packet=64):
    return {'address': address, 'type': kind, 'packet': packet}


def face(number, cls, sub=0, protocol=0, endpoints=(), alt=0, name=None):
    return {'id': number, 'alt': alt, 'name': name, 'class': cls, 'subclass': sub, 'protocol': protocol, 'endpoints': list(endpoints)}


class UsbDevice:
    vid = pid = 0
    product, manufacturer, serial = 'Device', 'Simulated', '0001'
    interfaces = ()

    def __init__(self):
        self.claimed = set()
        self.inbox = queue.Queue()

    def describe(self, name):
        return {'name': name, 'vid': self.vid, 'pid': self.pid, 'version': '1.00', 'manufacturer': self.manufacturer,
                'product': self.product, 'serial': self.serial, 'allowed': True, 'interfaces': list(self.interfaces)}

    def opened(self): pass
    def closed(self): self.claimed.clear()
    def control(self, kind, request, value, index, data, length): raise IOError
    def bulk_out(self, address, data): raise IOError

    def bulk_in(self, address, length, timeout):
        try:
            return self.inbox.get(timeout=timeout / 1000)
        except queue.Empty:
            return None


class StLink(UsbDevice):
    """The probe's firmware. Commands are 16 bytes on the OUT endpoint."""
    vid, product, manufacturer = 0x0483, 'STM32 STLink', 'STMicroelectronics'
    endpoints = {0x3748: (0x02, 0x81), 0x374B: (0x01, 0x81), 0x374E: (0x01, 0x81)}

    def __init__(self, chip, pid=0x374B, firmware=37, volts=3.25, waits=0):
        super().__init__()
        self.chip, self.pid, self.volts, self.waits = chip, pid, volts, waits
        self.hardware = 3 if pid == 0x374E else 2
        self.firmware = firmware
        out, in_ = self.endpoints[pid]
        self.interfaces = [face(0, 0xFF, 0xFF, 0xFF, [endpoint(out), endpoint(in_)])]
        if pid != 0x3748:
            self.interfaces += [face(1, 8, 6, 0x50, [endpoint(0x02), endpoint(0x82)]),
                                face(2, 2, 2, 1, [endpoint(0x83, 3, 16)]), face(3, 10, 0, 0, [endpoint(0x04), endpoint(0x84)])]
        self.mode, self.status, self.expect = 1, 0x80, None
        self.count = 0

    def answer(self, data):
        self.inbox.put(bytes(data))

    def ok(self, status=0x80, size=2):
        self.answer(struct.pack('<H', status).ljust(size, b'\0'))

    @property
    def silent(self):
        return self.chip.asleep and not self.chip.in_reset

    def bulk_out(self, address, data):
        if self.expect:
            at, length = self.expect
            self.expect = None
            if len(data) != length:
                self.chip.violate(f'{len(data)} bytes followed a write of {length}')
            self.memory(lambda: self.chip.write(at, data))
            return len(data)
        if len(data) != 16:
            self.chip.violate(f'a command of {len(data)} bytes')
        c, sub = data[0], data[1]
        if c == 0xF1:
            version = self.hardware << 12 | (self.firmware if self.hardware == 2 else 0) << 6 | 7
            self.answer(struct.pack('>H', version) + struct.pack('<HH', self.vid, self.pid))
        elif c == 0xFB:
            self.answer(bytes([3, 0, self.firmware, 3, 0, 0, 0, 0]) + struct.pack('<HH', self.vid, self.pid))
        elif c == 0xF5:
            self.answer([self.mode, 0])
        elif c == 0xF7:
            self.answer(struct.pack('<II', 1500, int(self.volts * 1500 / 2.4)))
        elif c == 0xF3 and sub == 7:
            self.mode = 1
        elif c == 0xF4 and sub == 1:
            self.mode = 1
        elif c == 0xF2:
            self.debug(sub, data)
        else:
            self.chip.violate(f'unknown ST-LINK command {data[:2].hex()}')
        return len(data)

    def memory(self, work):
        """A transfer on the chip's bus, whose outcome the tool asks for afterwards."""
        self.count += 1
        if self.waits and self.count % self.waits == 0:
            self.status = 0x10
            return None
        self.status = 0x80
        if self.silent:
            self.status = 0x16
            return None
        try:
            return work()
        except IndexError:
            self.status = 0x11
            return None

    def debug(self, sub, data):
        if sub == 0x30:
            self.mode = 2
            self.ok(0x09 if self.silent else 0x80)
        elif sub == 0x21:
            self.mode = 1
        elif self.mode != 2 and sub not in (0x43, 0x61):  # the clock is set before the wires are used
            self.chip.violate(f'debug command 0x{sub:02x} outside debug mode')
            self.ok(0x08)
        elif sub == 0x43:
            self.ok(0x80 if data[2] in (0, 1, 2, 3, 7, 15, 31, 40, 79) else 0x41)
        elif sub == 0x61:
            if self.hardware < 3:
                self.chip.violate('a V3 command on a V2')
            self.answer(struct.pack('<HHI', 0x80, 0, min(struct.unpack('<I', data[4:8])[0], 24000)))
        elif sub == 0x3C:
            if data[2] == 0:
                self.chip.in_reset = True
                self.chip.controller.reset()
            else:
                self.chip.in_reset = False
                self.chip.reset()
            self.ok()
        elif sub == 0x3E:
            self.answer(struct.pack('<HHI', self.status, 0, 0) + b'\0' * 4)
        elif sub in (0x07, 0x08):
            address, length = struct.unpack('<IH', data[2:8])
            if address % 4 or length % 4 or length > 6144:
                self.chip.violate(f'a 32-bit transfer of {length} bytes at 0x{address:x}')
            if sub == 0x08:
                self.expect = (address, length)
                return
            got = self.memory(lambda: self.chip.read(address, length)) or b'\0' * length
            for i in range(0, length, 512):
                self.answer(got[i:i + 512])
        else:
            self.chip.violate(f'unknown debug command 0x{sub:02x}')
            self.ok(0x42)


class DfuStm32(UsbDevice):
    """The USB bootloader of an STM32F407, by AN3156."""
    vid, pid, product, manufacturer = 0x0483, 0xDF11, 'STM32  BOOTLOADER', 'STMicroelectronics'
    IDLE, SYNC, BUSY, DNIDLE, MANIFEST_SYNC, MANIFEST, UPIDLE, ERROR = 2, 3, 4, 5, 6, 7, 9, 10

    def __init__(self):
        super().__init__()
        self.interfaces = [
            face(0, 0xFE, 1, 2, [], 0, '@Internal Flash  /0x08000000/04*016Kg,01*064Kg,07*128Kg'),
            face(0, 0xFE, 1, 2, [], 1, '@Option Bytes  /0x1FFFC000/01*016 e'),
            face(0, 0xFE, 1, 2, [], 2, '@OTP Memory /0x1FFF7800/01*512 e,01*016 e')]
        self.flash = bytearray(bytes(range(256)) * 4096)
        self.sectors = F4_SECTORS
        self.state, self.status, self.pointer, self.pending = self.ERROR, 0x0A, 0x08000000, None
        self.violations, self.started = [], None

    def control(self, kind, request, value, index, data, length):
        if kind == 0x80 and request == 6:
            faces = b''.join(bytes([9, 4, 0, f['alt'], 0, 0xFE, 1, 2, 0]) for f in self.interfaces)
            body = faces + bytes([9, 0x21, 0x0B, 0xFF, 0]) + struct.pack('<HH', 2048, 0x011A)
            return (bytes([9, 2]) + struct.pack('<H', 9 + len(body)) + bytes([1, 1, 0, 0xC0, 50]) + body)[:length]
        if self.started is not None:
            raise IOError
        if request == 3:
            busy = 0
            if self.state == self.SYNC:
                self.state, busy = self.BUSY, 3
            elif self.state == self.BUSY:
                self.finish()
            elif self.state == self.MANIFEST_SYNC:
                self.state, self.started = self.MANIFEST, self.pointer
            return bytes([self.status, busy, 0, 0, self.state, 0])
        if request == 4:
            self.state, self.status = self.IDLE, 0
        elif request == 6:
            self.state = self.IDLE
        elif request == 1:
            if self.state not in (self.IDLE, self.DNIDLE):
                self.violations.append(f'DNLOAD in state {self.state}')
                self.state, self.status = self.ERROR, 0x0F
            elif data:
                self.pending, self.state = (value, bytes(data)), self.SYNC
            else:
                self.state = self.MANIFEST_SYNC
        elif request == 2 and value >= 2:
            if self.state not in (self.IDLE, self.UPIDLE):
                self.violations.append(f'UPLOAD in state {self.state}')
                self.state, self.status = self.ERROR, 0x0F
                raise IOError
            self.state = self.UPIDLE
            at = self.pointer - 0x08000000 + (value - 2) * length
            return bytes(self.flash[at:at + length])
        else:
            raise IOError
        return b'' if kind & 0x80 else len(data)

    def finish(self):
        block, data = self.pending
        self.state = self.DNIDLE
        if block == 0 and data[0] in (0x21, 0x41):
            address = struct.unpack('<I', data[1:5])[0]
            if data[0] == 0x21:
                self.pointer = address
                return
            at = 0
            for size in self.sectors:
                if at <= address - 0x08000000 < at + size:
                    self.flash[at:at + size] = b'\xff' * size
                at += size
        elif block >= 2:
            # AN3156, 5.1: the block's number times the length of what came with it, not times the
            # largest block. A short last block that is numbered on lands in the middle.
            at = self.pointer - 0x08000000 + (block - 2) * len(data)
            old = self.flash[at:at + len(data)]
            if any(b != 0xFF for b in old):
                self.violations.append(f'wrote 0x{0x08000000 + at:x} without erasing it')
            self.flash[at:at + len(data)] = bytes(a & b for a, b in zip(old, data))
        else:
            self.state, self.status = self.ERROR, 0x0F


# ---------------------------------------------------------------- serial chips

class SerialChip(UsbDevice):
    """A USB serial chip with a board on its pins. The subclasses decode what the tool sends."""

    def __init__(self, board):
        super().__init__()
        self.board = board
        self.baud, self.format = 9600, (8, 'none', 1)
        self.dtr = self.rts = False
        board.send = self.arrive

    data_in = 0x82

    def arrive(self, data, baud, parity='none'):
        """Bytes from the board, spoiled when the two ends do not agree on the line."""
        if abs(baud - self.baud) > baud * 0.03 or parity != self.format[1]:
            data = bytes(b ^ 0x5A for b in data)
        for i in range(0, len(data), 64 - self.header):
            self.inbox.put(b'\x01\x60'[:self.header] + data[i:i + 64 - self.header])

    header = 0

    def bulk_out(self, address, data):
        self.board.receive(bytes(data), self.baud, self.format)
        return len(data)

    def lines(self, dtr, rts):
        self.dtr, self.rts = dtr, rts
        self.board.lines(dtr, rts)


PARITIES = ['none', 'odd', 'even']


class Cp210x(SerialChip):
    vid, pid, product, manufacturer = 0x10C4, 0xEA60, 'CP2102 USB to UART Bridge Controller', 'Silicon Labs'
    interfaces = [face(0, 0xFF, 0, 0, [endpoint(0x82), endpoint(0x01)])]
    enabled = False

    def control(self, kind, request, value, index, data, length):
        if kind != 0x41 or index != 0:
            raise IOError
        if request == 0x00:
            self.enabled = bool(value)
        elif not self.enabled:
            raise IOError
        elif request == 0x1E:
            self.baud = struct.unpack('<I', data)[0]
        elif request == 0x03:
            self.format = (value >> 8, PARITIES[value >> 4 & 15], {0: 1, 2: 2}[value & 15])
        elif request == 0x07:
            self.lines(bool(value & 1) if value & 0x100 else self.dtr, bool(value & 2) if value & 0x200 else self.rts)
        else:
            raise IOError
        return len(data)


class Ch340(SerialChip):
    vid, pid, product, manufacturer = 0x1A86, 0x7523, 'USB Serial', None
    interfaces = [face(0, 0xFF, 1, 2, [endpoint(0x82, 2, 32), endpoint(0x02, 2, 32), endpoint(0x81, 3, 8)])]
    ready = False

    def control(self, kind, request, value, index, data, length):
        if kind == 0xC0 and request == 0x5F:
            return b'\x31\x00'
        if kind != 0x40:
            raise IOError
        if request == 0xA1:
            self.ready = True
        elif not self.ready:
            raise IOError
        elif request == 0x9A and value == 0x1312:
            if not index & 0x80:
                raise IOError  # it would hold short answers back
            # As the Linux driver has it: a prescaler of 8 per step, halved by bit 2.
            prescaler = 1 << (12 - 3 * (index & 3) - (index >> 2 & 1))
            self.baud = 48_000_000 / prescaler / (256 - (index >> 8))
        elif request == 0x9A and value == 0x2518:
            self.format = ((index & 3) + 5, {0: 'none', 8: 'odd', 0x18: 'even'}[index & 0x18], 2 if index & 4 else 1)
        elif request == 0xA4:
            self.lines(not value & 0x20, not value & 0x40)
        return len(data)


class Ftdi(SerialChip):
    vid, pid, product, manufacturer = 0x0403, 0x6001, 'FT232R USB UART', 'FTDI'
    interfaces = [face(0, 0xFF, 0xFF, 0xFF, [endpoint(0x81), endpoint(0x02)])]
    header, data_in = 2, 0x81

    def control(self, kind, request, value, index, data, length):
        if kind != 0x40:
            raise IOError
        if request == 0x03:
            whole, part = value & 0x3FFF, (value >> 14) | (index & 1) << 2
            eighths = whole * 8 + [0, 4, 2, 1, 3, 5, 6, 7][part]
            self.baud = 3_000_000 if value == 0 else 2_000_000 if value == 1 else 3_000_000 * 8 / eighths
        elif request == 0x04:
            self.format = (value & 0xFF, PARITIES[value >> 8 & 7], {0: 1, 2: 2}[value >> 11 & 3])
        elif request == 0x01:
            self.lines(bool(value & 1) if value & 0x100 else self.dtr, bool(value & 2) if value & 0x200 else self.rts)
        elif request not in (0x00, 0x09):
            raise IOError
        return len(data)


class Cdc(SerialChip):
    vid, pid, product, manufacturer = 0x1A86, 0x55D4, 'USB Single Serial', 'WCH'
    interfaces = [face(0, 2, 2, 1, [endpoint(0x83, 3, 16)]), face(1, 10, 0, 0, [endpoint(0x82), endpoint(0x02)])]

    def control(self, kind, request, value, index, data, length):
        if kind != 0x21 or index != 0:
            raise IOError
        if request == 0x20:
            baud, stop, parity, bits = struct.unpack('<IBBB', data)
            self.baud, self.format = baud, (bits, PARITIES[parity], {0: 1, 2: 2}[stop])
        elif request == 0x22:
            self.lines(bool(value & 1), bool(value & 2))
        else:
            raise IOError
        return len(data)


# ---------------------------------------------------------------- boards on a serial port

class Board:
    send = None
    violations = ()

    def lines(self, dtr, rts): pass


class Talker(Board):
    """A board that prints, and echoes what it is told in capitals."""

    def __init__(self, baud=115200):
        self.baud = baud
        threading.Thread(target=self.talk, daemon=True).start()

    def talk(self):
        n = 0
        while True:
            time.sleep(0.05)
            if self.send:
                self.send(f'tick {n}\r\n'.encode(), self.baud)
                n += 1

    def receive(self, data, baud, _):
        self.send(b'you said ' + data.upper() + b'\r\n', self.baud)


class UartStm32(Board):
    """The serial bootloader, by AN3155. In it from the start: BOOT0 is high."""
    ACK, NACK = b'\x79', b'\x1f'

    def __init__(self):
        self.flash = bytearray(bytes(range(256)) * 4096)
        self.buffer, self.step, self.speed, self.started = b'', self.sync, None, None
        self.violations = []

    def say(self, data):
        self.send(data, self.speed, 'even')

    def receive(self, data, baud, line):
        if line != (8, 'even', 1) or (self.speed and abs(baud - self.speed) > self.speed * 0.03):
            return
        self.speed = self.speed or baud
        self.buffer += data
        while self.buffer and self.step():
            pass

    def take(self, n):
        if len(self.buffer) < n:
            return None
        out, self.buffer = self.buffer[:n], self.buffer[n:]
        return out

    def sync(self):
        if self.take(1) == b'\x7f':
            self.step = self.command
            self.say(self.ACK)
        return True

    def command(self):
        pair = self.take(2)
        if not pair:
            return False
        code = pair[0]
        if pair[1] != code ^ 0xFF or code not in (0x00, 0x02, 0x11, 0x21, 0x31, 0x44):
            self.say(self.NACK)
            return True
        self.say(self.ACK)
        if code == 0x00:
            self.say(bytes([11, 0x31, 0, 1, 2, 0x11, 0x21, 0x31, 0x44, 0x63, 0x73, 0x82, 0x92]) + self.ACK)
        elif code == 0x02:
            self.say(b'\x01\x04\x13' + self.ACK)
        elif code == 0x44:
            self.step = self.erase
        else:
            self.step = lambda: self.address(code)
        return True

    def erase(self):
        body = self.take(3)
        if not body:
            return False
        self.step = self.command
        if body == b'\xff\xff\x00':
            self.flash[:] = b'\xff' * len(self.flash)
            self.say(self.ACK)
        else:
            self.say(self.NACK)
        return True

    def address(self, code):
        body = self.take(5)
        if not body:
            return False
        self.step = self.command
        address = struct.unpack('>I', body[:4])[0]
        system = code == 0x11 and 0x1FFF0000 <= address < 0x20000000
        if body[0] ^ body[1] ^ body[2] ^ body[3] != body[4] or not (system or 0x08000000 <= address < 0x08100000):
            self.say(self.NACK)
            return True
        self.say(self.ACK)
        if code == 0x21:
            self.started = address
        elif code == 0x11:
            self.step = lambda: self.read(None if system else address - 0x08000000)
        else:
            self.step = lambda: self.write(address - 0x08000000)
        return True

    def read(self, at):
        body = self.take(2)
        if not body:
            return False
        self.step = self.command
        self.say(self.ACK + (b'\x31' * (body[0] + 1) if at is None else bytes(self.flash[at:at + body[0] + 1])))
        return True

    def write(self, at):
        length = self.buffer[0] + 1
        body = self.take(length + 2)
        if not body:
            return False
        self.step = self.command
        check = 0
        for b in body:
            check ^= b
        if check or length % 4 or at % 4:
            self.say(self.NACK)
            return True
        if any(b != 0xFF for b in self.flash[at:at + length]):
            self.violations.append(f'wrote {at:#x} without erasing it')
        self.flash[at:at + length] = body[1:-1]
        self.say(self.ACK)
        return True


class Esp32(Board):
    """An ESP32 with the usual two transistors on DTR and RTS, its ROM and the flasher stub."""
    EFUSE = 0x3FF5A000

    def __init__(self, flash_mb=4):
        self.flash = bytearray(b'\x00' * (flash_mb * K * K))
        self.buffer, self.speed, self.mode = b'', 115200, 'app'
        self.enable, self.boot0, self.waking = True, True, None
        self.stub, self.violations, self.boots = False, [], 0
        self.write_at = self.write_end = 0
        self.inflate = None
        self.spi = {}
        self.fast = False

    def lines(self, dtr, rts):
        enable, boot0 = not (rts and not dtr), not (dtr and not rts)
        if enable and not self.enable:
            # The capacitor on EN: the chip looks at its strapping pins a few ms after the line is let go.
            self.waking = threading.Timer(0.005, self.wake)
            self.waking.start()
        elif not enable:
            if self.waking:
                self.waking.cancel()
            self.mode = 'reset'
        self.enable, self.boot0 = enable, boot0

    def wake(self):
        self.mode = 'app' if self.boot0 else 'rom'
        self.stub, self.speed, self.buffer = False, 115200, b''
        self.boots += 1
        self.send({'rom': b'ets Jun  8 2016 00:22:57\r\n\r\nrst:0x1 (POWERON_RESET),boot:0x3 (DOWNLOAD_BOOT)\r\nwaiting for download\r\n',
                   'app': b'hello from the app\r\n'}[self.mode], self.speed)

    def receive(self, data, baud, _):
        if self.mode != 'rom':
            return
        if abs(baud - self.speed) > self.speed * 0.03:
            self.violations.append(f'{len(data)} bytes at {baud:.0f} baud, the chip is at {self.speed}')
            return
        self.buffer += data
        while True:
            m = re.search(rb'\xc0([^\xc0]+)\xc0', self.buffer)
            if not m:
                return
            self.buffer = self.buffer[m.end():]
            self.packet(m[1].replace(b'\xdb\xdc', b'\xc0').replace(b'\xdb\xdd', b'\xdb'))

    def reply(self, op, value=0, body=b'', error=0):
        status = bytes([1 if error else 0, error]) + (b'' if self.stub else b'\0\0')
        raw = struct.pack('<BBHI', 1, op, len(body) + len(status), value) + body + status
        self.send(b'\xc0' + raw.replace(b'\xdb', b'\xdb\xdd').replace(b'\xc0', b'\xdb\xdc') + b'\xc0', self.speed)

    def register(self, address):
        if address == 0x40001000:
            return 0x00F01D83
        if address == 0x3FF5A004:
            return 0x5E3CA1B2  # MAC
        if address == 0x3FF5A008:
            return 0x00A924F0 & 0xFFFF
        if address == 0x3FF5A00C:
            return 0x00008000
        if address == 0x3FF40014:
            return 347  # the UART divisor for 115200 baud from a 40 MHz crystal
        # The ROM's own idea of the crystal: 3200 * 15625 * 32 / 40 is 40 MHz.
        if address == 0x3FF5F06C:
            return 3200 << 7
        if address == 0x3FF5A010:
            return 32
        return self.spi.get(address, 0)

    def packet(self, p):
        if len(p) < 8 or p[0] != 0:
            return
        _, op, size, check = struct.unpack('<BBHI', p[:8])
        body = p[8:]
        if len(body) != size:
            self.violations.append(f'packet 0x{op:02x} is {len(body)} bytes and says {size}')
            return
        words = struct.unpack(f'<{len(body) // 4}I', body[:len(body) // 4 * 4])
        if op in (0x03, 0x07, 0x11):
            total = 0xEF
            for b in body[16:16 + words[0]]:
                total ^= b
            if total != check & 0xFF:
                return self.reply(op, error=7)
        if op == 0x08:
            for _ in range(8 if not self.stub else 1):
                self.reply(op, 0x20120707)
        elif op == 0x0A:
            self.reply(op, self.register(words[0]))
        elif op == 0x09:
            address, value, mask = words[0], words[1], words[2]
            self.spi[address] = self.spi.get(address, 0) & ~mask | value & mask
            # The user command register of SPI1: run it, and the read id answer is there at once.
            if address == 0x3FF42000 and value & 1 << 18:
                self.spi[0x3FF42000] = 0
                self.spi[0x3FF42080] = 0x164020
            self.reply(op)
        elif op == 0x14 and not self.stub:
            self.reply(op, error=5)
        elif op in (0x05, 0x07, 0x0D, 0x0B):
            self.reply(op)
        elif op == 0x06:
            self.reply(op)
            self.stub = True
            self.send(b'\xc0OHAI\xc0', self.speed)
        elif op == 0x0F:
            self.reply(op)
            self.speed = words[0]
            self.fast = True
        elif op in (0x02, 0x10):
            size, blocks, block, self.write_at = words[:4]
            self.inflate = zlib.decompressobj() if op == 0x10 else None
            end = self.write_at + size
            if end > len(self.flash) or self.write_at % 4096:
                return self.reply(op, error=6)
            self.flash[self.write_at:(end + 4095) // 4096 * 4096] = b'\xff' * ((end + 4095) // 4096 * 4096 - self.write_at)
            self.write_end, self.sequence = end, 0
            self.reply(op)
        elif op in (0x03, 0x11):
            length, sequence = words[:2]
            if sequence != self.sequence:
                self.violations.append(f'block {sequence} came for {self.sequence}')
            self.sequence += 1
            data = body[16:16 + length]
            if op == 0x11:
                data = self.inflate.decompress(data)
            self.flash[self.write_at:self.write_at + len(data)] = data
            self.write_at += len(data)
            self.reply(op)
        elif op in (0x04, 0x12):
            self.reply(op)
        elif op == 0x13:
            digest = md5(self.flash[words[0]:words[0] + words[1]])
            self.reply(op, body=digest.digest() if self.stub else digest.hexdigest().encode())
        elif op == 0xD0:
            self.flash[:] = b'\xff' * len(self.flash)
            self.reply(op)
        else:
            self.violations.append(f'unknown command 0x{op:02x}')
            self.reply(op, error=5)


# ---------------------------------------------------------------- the bridge

class Bridge:
    def __init__(self, path, devices):
        self.devices = {f'/dev/bus/usb/001/{i + 2:03d}': d for i, d in enumerate(devices)}
        self.server = socket.socket(socket.AF_UNIX)
        if os.path.exists(path):
            os.unlink(path)
        self.server.bind(path)
        self.server.listen(4)
        threading.Thread(target=self.accept, daemon=True).start()

    def accept(self):
        while True:
            client, _ = self.server.accept()
            threading.Thread(target=Client(self, client).serve, daemon=True).start()


class Client:
    def __init__(self, bridge, sock):
        self.bridge, self.sock = bridge, sock
        self.lock = threading.Lock()
        self.handles, self.next, self.streams, self.lanes = {}, 1, {}, {}

    def exactly(self, n):
        out = b''
        while len(out) < n:
            part = self.sock.recv(n - len(out))
            if not part:
                raise EOFError
            out += part
        return out

    def send(self, id_, status, payload=b''):
        with self.lock:
            try:
                self.sock.sendall(struct.pack('>IIi', 8 + len(payload), id_, status) + payload)
            except OSError:
                pass

    def serve(self):
        try:
            while True:
                length = struct.unpack('>I', self.exactly(4))[0]
                body = self.exactly(length)
                id_, op = struct.unpack('>IB', body[:5])
                try:
                    self.request(id_, op, body[5:])
                except (IOError, KeyError) as error:
                    self.send(id_, -1 if isinstance(error, IOError) else -5, str(error).encode())
        except (EOFError, OSError):
            for stop in self.streams.values():
                stop.set()
            for device in self.handles.values():
                device.closed()

    def request(self, id_, op, p):
        if op == 0:
            return self.send(id_, 1)
        if op == 1:
            return self.send(id_, 0, json.dumps([d.describe(n) for n, d in self.bridge.devices.items()]).encode())
        if op == 2:
            device = self.bridge.devices[p.decode()]
            device.opened()
            self.handles[self.next] = device
            self.next += 1
            return self.send(id_, self.next - 1)
        number = struct.unpack('>i', p[:4])[0]
        device = self.handles[number]
        if op == 3:
            del self.handles[number]
            device.closed()
            return self.send(id_, 0)
        if op in (4, 5):
            interface = struct.unpack('>i', p[4:8])[0]
            if interface not in {f['id'] for f in device.interfaces}:
                raise IOError('no such interface')
            (device.claimed.add if op == 4 else device.claimed.discard)(interface)
            return self.send(id_, 0)
        if op == 6:
            return self.send(id_, 0)
        if op == 10:
            self.streams.pop(number).set()
            return self.send(id_, 0)
        endpoint_ = p[4]
        if op == 7:
            kind, request, value, index, _, length = struct.unpack('>BBHHii', p[4:18])
            got = device.control(kind, request, value, index, p[18:], length)
            return self.send(id_, len(got), got) if kind & 0x80 else self.send(id_, got)
        if not any(e['address'] == endpoint_ for f in device.interfaces if f['id'] in device.claimed for e in f['endpoints']):
            raise IOError(f'endpoint 0x{endpoint_:02x} is not claimed')
        if op == 9:
            stop = self.streams[number] = threading.Event()
            self.send(id_, 0)
            threading.Thread(target=self.stream, args=(id_, device, stop), daemon=True).start()
            return None
        timeout, length = struct.unpack('>ii', p[5:13])
        if endpoint_ & 0x80:
            def read():
                got = device.bulk_in(endpoint_, length, timeout)
                self.send(id_, -2) if got is None else self.send(id_, len(got), got)
            return threading.Thread(target=read, daemon=True).start()
        return self.send(id_, device.bulk_out(endpoint_, p[13:]))

    def stream(self, id_, device, stop):
        while not stop.is_set():
            try:
                got = device.bulk_in(0, 64, 20)
            except IOError:
                return self.send(id_, -3)  # unplugged
            if got:
                self.send(id_, len(got), got)
        return self.send(id_, -1)


def build(spec):
    """`{"probe": "STM32F407VG"}`, `{"serial": "cp210x", "board": "esp32"}` or `{"dfu": true}`."""
    if 'probe' in spec:
        chip = Stm32(spec['probe'], asleep=spec.get('asleep', False), protected=spec.get('protected', False))
        return StLink(chip, int(spec.get('pid', '374b'), 16), spec.get('firmware', 37), spec.get('volts', 3.25), spec.get('waits', 0))
    if spec.get('dfu'):
        return DfuStm32()
    board = {'esp32': Esp32, 'stm32': UartStm32, 'talker': Talker}[spec['board']]()
    return {'cp210x': Cp210x, 'ch340': Ch340, 'ftdi': Ftdi, 'cdc': Cdc}[spec['serial']](board)


def report(devices):
    """What the bench looks like after a tool has been at it."""
    out = []
    for d in devices:
        if isinstance(d, StLink):
            out.append({'chip': d.chip.name, 'violations': d.chip.violations, 'notes': d.chip.notes, 'erased': d.chip.controller.erased,
                        'booted': d.chip.booted, 'locked': bool(d.chip.controller.regs['CR'] & d.chip.controller.lock_bit), 'halted': d.chip.halted,
                        'programmed': d.chip.programmed, 'mode': d.mode, 'flash': md5(d.chip.flash).hexdigest()})
        else:
            b = getattr(d, 'board', d)
            out.append({'violations': list(b.violations), 'started': getattr(b, 'started', None), 'boots': getattr(b, 'boots', None),
                        'mode': getattr(b, 'mode', None), 'fast': getattr(b, 'fast', None),
                        'flash': md5(b.flash).hexdigest() if hasattr(b, 'flash') else None})
    return out


def flash_of(device):
    return device.chip.flash if isinstance(device, StLink) else getattr(device, 'board', device).flash


def main():
    path, bench = sys.argv[1:3]
    devices = [build(s) for s in json.loads(bench)]
    Bridge(path, devices)
    print('ready', flush=True)
    # Then one question a line: "report", or "read <device> <offset> <length>".
    for line in sys.stdin:
        words = line.split()
        if words[0] == 'report':
            print(json.dumps(report(devices)), flush=True)
        elif words[0] == 'read':
            n, at, length = map(int, words[1:])
            print(bytes(flash_of(devices[n])[at:at + length]).hex(), flush=True)


if __name__ == '__main__':
    main()
