#!/usr/bin/env python3
"""Leave out of ICU's data the languages nobody asks Node for.

    slim-icu.py <libicudata.so.N>
    slim-icu.py --self-test

libicudata is a third of `assets/usr/lib`: names of countries, currencies and units in 700
locales. Node reads it for `Intl` in the server and in extensions, never for the interface, which
Chromium draws with data of its own. Node's own English-only build (tools/icu/icu_small.json in
nodejs/node) shows that V8 asks for no more than a root and one language. Kept here beyond that:

* Vietnamese, and every time zone, which are not per language at all;
* the encodings that `TextDecoder` has to know (https://encoding.spec.whatwg.org/), which Node's
  small build has not;
* the rules for breaking text into words and lines, without the dictionaries of Chinese, Japanese,
  Thai, Lao, Khmer and Burmese.

Another language gets the forms of ICU's root, and `supportedLocalesOf` says so, because the lists
of locales are cut as well.

The library is nothing but the data: one symbol, no code. It is written again in place with the
shorter data, so this needs no compiler. Running it twice changes nothing.
"""

import argparse
import pathlib
import re
import struct
import sys

LANGUAGES = {"root", "en", "vi"}
# What a table of locales is called in each folder of the package.
FOLDERS = {"", "brkitr", "coll", "curr", "lang", "rbnf", "region", "translit", "unit", "zone"}
# Resources that belong to no language.
SHARED = {
    "currencyNumericCodes", "dayPeriods", "genderList", "grammaticalFeatures", "icustd", "icuver",
    "keyTypeData", "langInfo", "likelySubtags", "metaZones", "metadata", "numberingSystems",
    "pluralRanges", "plurals", "pool", "res_index", "root", "supplementalData", "timezoneTypes",
    "tzdbNames", "units", "windowsZones", "zoneinfo64",
}
# The converters ICU opens for the labels of the Encoding standard. UTF-8, UTF-16, ISO-8859-1 and
# US-ASCII are code and not data.
ENCODINGS = [
    "ibm-866", "iso-8859-2", "iso-8859-3", "iso-8859-4", "iso-8859-5", "iso-8859-6", "iso-8859-7",
    "iso-8859-8", "iso-8859-9", "iso-8859-10", "iso-8859-13", "iso-8859-14", "iso-8859-15", "iso-8859-16",
    "koi8-r", "koi8-u", "macintosh", "x-mac-cyrillic", "windows-874", "windows-1250", "windows-1251",
    "windows-1252", "windows-1253", "windows-1254", "windows-1255", "windows-1256", "windows-1257",
    "windows-1258", "gbk", "gb18030", "big5", "big5-hkscs", "euc-jp", "iso-2022-jp", "shift_jis", "euc-kr",
]


class Refused(Exception):
    pass


# ------------------------------------------------------------------ the package of data

def items_of(data):
    """`{name: bytes}` of a common data file, and its header."""
    size, magic = struct.unpack_from("<HH", data)
    if magic != 0x27DA or data[12:16] != b"CmnD":
        raise Refused("this is no ICU common data")
    count, = struct.unpack_from("<I", data, size)
    entries = [struct.unpack_from("<II", data, size + 4 + 8 * i) for i in range(count)]
    names = [data[size + at:data.index(b"\0", size + at)].decode() for at, _ in entries]
    ends = [at for _, at in entries[1:]] + [len(data) - size]
    prefix = names[0].split("/")[0] + "/"
    if not all(n.startswith(prefix) for n in names):
        raise Refused("not every item is of one package")
    return data[:size], prefix, {n[len(prefix):]: data[size + e[1]:size + end] for n, e, end in zip(names, entries, ends)}


def package(header, prefix, items):
    names = sorted(items, key=lambda n: (prefix + n).encode())
    toc = 4 + 8 * len(names)
    strings, at = b"", []
    for n in names:
        at.append(toc + len(strings))
        strings += (prefix + n).encode() + b"\0"
    pad = lambda n: -n % 16
    # Items begin on multiples of 16 of the file, and the header is one itself.
    place = toc + len(strings)
    lead = pad(place + len(header))
    place += lead
    index, body = [], b""
    for n, name_at in zip(names, at):
        index.append(struct.pack("<II", name_at, place + len(body)))
        body += items[n] + b"\xaa" * pad(len(items[n]))
    return header + struct.pack("<I", len(names)) + b"".join(index) + strings + b"\xaa" * lead + body


# ------------------------------------------------------------------ the lists of locales

def cut_list(res, pool, keep):
    """`res_index.res` with only the locales `keep` answers for, in the same bytes.

    Names that many bundles have are in `pool.res` of the same folder, behind the bundle's own."""
    size, = struct.unpack_from("<H", res)
    if res[12:16] != b"ResB":
        raise Refused("res_index is no resource bundle")
    out = bytearray(res)
    root, = struct.unpack_from("<I", res, size)
    index_length = res[size + 4]
    indexes = struct.unpack_from(f"<{index_length}I", res, size + 4)
    sixteen = size + 4 * (indexes[1] if index_length > 6 else 0)
    local_keys_end = 4 * indexes[1]
    pool_size, = struct.unpack_from("<H", pool or b"\0\0")
    pool_keys = pool and pool_size + 4 * (1 + pool[pool_size + 4])

    def table(item):
        """Where its count, keys and values stand, and how they are written."""
        kind, offset = item >> 28, item & 0x0FFFFFFF
        if offset == 0:
            return size, 0, size, "<H", size, "<I"  # An empty one stands nowhere.
        if kind == 2:
            at = size + 4 * offset
            count, = struct.unpack_from("<H", res, at)
            return at, count, at + 2, "<H", at + 2 + 2 * count + (0 if count % 2 else 2), "<I"
        if kind == 5:
            at = sixteen + 2 * offset
            count, = struct.unpack_from("<H", res, at)
            return at, count, at + 2, "<H", at + 2 + 2 * count, "<H"
        raise Refused(f"res_index has a table of kind {kind}")

    def key(offset):
        if offset >= local_keys_end and not pool:
            raise Refused("res_index has names of a pool that is not there")
        text, at = (res, size + offset) if offset < local_keys_end else (pool, pool_keys + offset - local_keys_end)
        return text[at:text.index(b"\0", at)].decode()

    _, count, keys_at, key_form, values_at, value_form = table(root)
    names = [key(struct.unpack_from(key_form, res, keys_at + 2 * i)[0]) for i in range(count)]
    width = struct.calcsize(value_form)
    for i, name in enumerate(names):
        if name not in ("InstalledLocales", "AliasLocales"):
            continue
        item, = struct.unpack_from(value_form, res, values_at + width * i)
        if value_form == "<H":
            raise Refused("a table in a table of sixteen bits")
        at, n, k_at, k_form, v_at, v_form = table(item)
        w = struct.calcsize(v_form)
        rows = [(struct.unpack_from(k_form, res, k_at + 2 * j)[0], res[v_at + w * j:v_at + w * (j + 1)]) for j in range(n)]
        kept = [r for r in rows if keep(key(r[0]))]
        if not rows:
            continue
        body = struct.pack("<H", len(kept)) + b"".join(struct.pack(k_form, k) for k, _ in kept)
        if v_form == "<I" and len(kept) % 2 == 0:
            body += b"\0\0"
        body += b"".join(v for _, v in kept)
        out[at:at + len(body)] = body
    return bytes(out)


# ------------------------------------------------------------------ what stays

def converters(alias):
    """`{label: converter}` as cnvalias.icu has it."""
    size, = struct.unpack_from("<H", alias)
    count, = struct.unpack_from("<I", alias, size)
    sizes = struct.unpack_from(f"<{count}I", alias, size + 4)
    at, sections = size + 4 + 4 * count, []
    for n in sizes:
        sections.append(struct.unpack_from(f"<{n}H", alias, at))
        at += 2 * n
    # converterList, tagList, aliasList, untaggedConvArray, taggedAliasArray, taggedAliasLists, optionTable, stringTable
    listed, _, aliases, untagged = sections[:4]
    strings = at - 2 * sizes[7] if count == 8 else at - 2 * sizes[8] - 2 * sizes[7]
    word = lambda n: alias[strings + 2 * n:alias.index(b"\0", strings + 2 * n)].decode()
    plain = lambda s: re.sub(r"(?<!\d)0+(?=\d)", "", re.sub(r"[^a-z0-9]", "", s.lower()))
    return {plain(word(a)): word(listed[u & 0x0FFF]) for a, u in zip(aliases, untagged)}, plain


def wanted(items):
    """Whether an item stays, by name."""
    of, plain = converters(items["cnvalias.icu"])
    chosen = set()
    for label in ENCODINGS:
        name = of.get(plain(label))
        if name is None:
            raise Refused(f"ICU does not know the encoding {label}")
        chosen.add(name)
    # A converter can be written as what it adds to another, and names that one in itself.
    known = {n[:-4] for n in items if n.endswith(".cnv")}
    chosen &= known  # ISO-2022 is code around Shift JIS, and ISO-8859-16 ICU never had.
    if len(chosen) < 30:
        raise Refused(f"only {len(chosen)} encodings have data")
    waiting = list(chosen)
    while waiting:
        body = items[waiting.pop() + ".cnv"]
        more = {n for n in known - chosen if n.encode() + b"\0" in body}
        chosen |= more
        waiting += more

    language = lambda n: re.split(r"[_.]", n)[0] in LANGUAGES

    def stays(name):
        folder, _, leaf = name.rpartition("/")
        if folder not in FOLDERS:
            raise Refused(f"a folder this script does not know: {folder}")
        stem, _, kind = leaf.rpartition(".")
        if kind == "cnv":
            return stem in chosen
        if kind == "res":
            if folder == "translit":
                return stem in ("root", "en", "el", "res_index")
            if stem not in SHARED and not re.fullmatch(r"[a-z]{2,3}(_\w*)?", stem):
                raise Refused(f"a resource this script does not know: {name}")
            return language(stem) or stem in SHARED
        if kind == "dict":
            return False
        if folder == "brkitr" and kind != "brk":
            raise Refused(f"a kind of file this script does not know: {name}")
        return leaf != "unames.icu"

    return stays, language


def slim(data):
    header, prefix, items = items_of(data)
    stays, language = wanted(items)
    out = {}
    for name, body in items.items():
        if stays(name):
            folder, _, leaf = name.rpartition("/")
            listed = leaf == "res_index.res" and folder != "translit"
            out[name] = cut_list(body, items.get(f"{folder}/pool.res".lstrip("/")), language) if listed else body
    return package(header, prefix, out), len(items), len(out)


# ------------------------------------------------------------------ the library around it

def sections_of(elf):
    """The section headers, each a list of its ten fields."""
    offset, = struct.unpack_from("<Q", elf, 40)
    size, count = struct.unpack_from("<HH", elf, 58)
    if count and size != 64 or offset + 64 * count > len(elf):
        raise Refused("its section headers are not where the header says")
    return [list(struct.unpack_from("<IIQQQQIIQQ", elf, offset + 64 * i)) for i in range(count)]


def check_loads(elf):
    """Refuse what Android's linker refuses. It loads by segments like any other, but from API 26 it
    asks for the sections too: without them the server ends in `has invalid e_shstrndx`."""
    phoff, = struct.unpack_from("<Q", elf, 32)
    size, count = struct.unpack_from("<HH", elf, 54)
    heads = [struct.unpack_from("<IIQQQQQQ", elf, phoff + size * i) for i in range(count)]
    dynamic = next(h for h in heads if h[0] == 2)
    sections = sections_of(elf)
    names, = struct.unpack_from("<H", elf, 62)
    if not 0 < names < len(sections):
        raise Refused("no names of sections, which Android's linker asks for")
    found = [s for s in sections if s[1] == 6]
    if len(found) != 1 or (found[0][4], found[0][5]) != (dynamic[2], dynamic[5]):
        raise Refused("no .dynamic section where the segment is, which Android's linker asks for")
    if found[0][6] >= len(sections) or sections[found[0][6]][1] != 3:
        raise Refused("no strings that belong to .dynamic, which Android's linker asks for")
    for start, length in [(h[2], h[5]) for h in heads if h[0] == 1] + [(s[4], s[5]) for s in sections if s[1] != 8]:
        if start + length > len(elf):
            raise Refused("a part of it is behind the end of the file")
    for h in heads:
        if h[0] == 1 and (h[3] - h[2]) % h[7]:
            raise Refused("a segment cannot be mapped where it belongs")


def rewrite(elf, slim=slim):
    """The library with `slim(data)`, or None where that was done before."""
    if elf[:6] != b"\x7fELF\x02\x01":
        raise Refused("this is no 64-bit little-endian ELF file")
    phoff, = struct.unpack_from("<Q", elf, 32)
    size, count = struct.unpack_from("<HH", elf, 54)
    heads = [list(struct.unpack_from("<IIQQQQQQ", elf, phoff + size * i)) for i in range(count)]
    loads = [h for h in heads if h[0] == 1]
    dynamic = next(h for h in heads if h[0] == 2)
    if len(loads) != 2 or not loads[1][2] <= dynamic[2] < loads[1][2] + loads[1][5]:
        raise Refused("not the two segments that a library of data has")
    tags = dict(struct.unpack_from("<QQ", elf, dynamic[2] + 16 * i) for i in range(dynamic[5] // 16))
    symbols, strings = tags[6], tags[5]
    found = None
    for i in range((strings - symbols) // 24):
        name, info, other, section, value, length = struct.unpack_from("<IBBHQQ", elf, symbols + 24 * i)
        text = elf[strings + name:elf.index(b"\0", strings + name)].decode()
        if re.fullmatch(r"icudt\d+_dat", text):
            found = (symbols + 24 * i, value, length)
            break  # What follows the symbols, up to the strings, is another table.
    if not found or loads[0][2] or loads[0][3]:
        raise Refused("no icudt*_dat in it")
    where, start, length = found
    if start + length != loads[0][5]:
        raise Refused("something follows the data")
    data, before, after = slim(elf[start:start + length])
    if before == after:
        return None
    out = bytearray(elf[:start] + data)
    old = loads[1][2]
    align = loads[1][7]
    # A segment stands in the file where it stands in memory, but for whole pages.
    out += b"\0" * ((loads[1][3] - len(out)) % align)
    moved = len(out)
    out += elf[old:old + loads[1][5]]
    for i, h in enumerate(heads):
        if h is loads[0]:
            h[5] = h[6] = start + len(data)
        elif old <= h[2] and h[2] < old + loads[1][5] and h[0] != 0x6474E551:
            h[2] += moved - old
        struct.pack_into("<IIQQQQQQ", out, phoff + size * i, *h)
    struct.pack_into("<Q", out, where + 16, len(data))
    sections = sections_of(elf)
    for s in sections:
        if s[1] == 0:
            continue
        if not s[2] & 2:  # Not in memory: the names, and the compiler's comment.
            body = elf[s[4]:s[4] + s[5]]
            s[4] = len(out)
            out += body
        elif s[3] >= loads[1][3]:
            s[4] += moved - old
        elif s[3] <= start < s[3] + s[5]:
            s[5] = start + len(data) - s[3]
        elif s[3] >= start + length:  # An empty one behind the data.
            s[3] = s[4] = start + len(data)
    out += b"\0" * (-len(out) % 8)
    struct.pack_into("<Q", out, 40, len(out))
    for s in sections:
        out += struct.pack("<IIQQQQIIQQ", *s)
    check_loads(out)
    return bytes(out), before, after


def small_library(data):
    """A library of data as the linker of the NDK lays it out, small enough to look at."""
    names = b"\0.dynsym\0.dynstr\0.rodata\0.text\0.dynamic\0.shstrtab\0"
    strings = b"\0icudt79_dat\0"
    symbols, start = 64 + 56 * 3, 0x200
    text = symbols + 48
    end = start + len(data)
    tags = struct.pack("<QQQQQQ", 5, text, 6, symbols, 0, 0)
    out = bytearray(b"\x7fELF\x02\x01\x01".ljust(16, b"\0"))
    after = end + len(tags) + len(names)
    after += -after % 8
    out += struct.pack("<HHIQQQIHHHHHH", 3, 183, 1, 0, 64, after, 0, 64, 56, 3, 64, 7, 6)
    out += struct.pack("<IIQQQQQQ", 1, 4, 0, 0, 0, end, end, 0x4000)
    out += struct.pack("<IIQQQQQQ", 1, 6, end, end + 0x4000, end + 0x4000, len(tags), len(tags), 0x4000)
    out += struct.pack("<IIQQQQQQ", 2, 6, end, end + 0x4000, end + 0x4000, len(tags), len(tags), 8)
    out += b"\0" * 24 + struct.pack("<IBBHQQ", 1, 0x11, 0, 3, start, len(data)) + strings
    out = out.ljust(start, b"\0") + data + tags + names
    out = out.ljust(after, b"\0") + b"\0" * 64
    for name, kind, flags, address, offset, length, link in (
        (b".dynsym", 11, 2, symbols, symbols, 48, 2), (b".dynstr", 3, 2, text, text, len(strings), 0),
        (b".rodata", 1, 2, start, start, len(data), 0), (b".text", 1, 6, end, end, 0, 0),
        (b".dynamic", 6, 3, end + 0x4000, end, len(tags), 2),
        (b".shstrtab", 3, 0, 0, end + len(tags), len(names), 0),
    ):
        out += struct.pack("<IIQQQQIIQQ", names.index(name), kind, flags, address, offset, length, link, 0, 1, 0)
    return bytes(out)


def self_test():
    header = struct.pack("<HHHHBBBB4s4s4s", 32, 0x27DA, 20, 0, 0, 0, 2, 0, b"CmnD", b"\1\0\0\0", b"\3\0\0\0") + b"\0" * 8
    items = {"b.res": b"12345", "a.icu": b"x" * 16, "coll/en.res": b""}
    made = package(header, "icudt79l/", items)
    _, prefix, read = items_of(made)
    assert prefix == "icudt79l/" and list(read) == sorted(items)
    assert all(read[n].rstrip(b"\xaa") == items[n] for n in items)
    assert package(header, prefix, read) == made
    for bad in (b"", b"\x7fELF\x01\x01" + b"\0" * 64):
        try:
            rewrite(bad)
        except Refused:
            continue
        raise AssertionError("this is no library of ICU")
    library = small_library(b"0123456789abcdef" * 4096)
    check_loads(library)
    cut, _, _ = rewrite(library, lambda data: (data[:4096], 2, 1))
    old, new = sections_of(library), sections_of(cut)
    assert [s[:3] for s in old] == [s[:3] for s in new] and new[3][5] == 4096 and len(cut) < len(library)
    for i in (1, 2, 5, 6):  # Nothing but the data is another; only its symbol says how long it is.
        was, now = (e[s[i][4]:s[i][4] + s[i][5]] for e, s in ((library, old), (cut, new)))
        assert was[:40] == now[:40] and (i == 1 or was == now)
    assert new[5][3] == old[5][3], "the dynamic section stays where it is in memory"
    for offset, form, value in ((62, "<H", 0), (60, "<H", 0), (40, "<Q", 0)):
        bad = bytearray(cut)
        struct.pack_into(form, bad, offset, value)
        try:
            check_loads(bad)
        except Refused:
            continue
        raise AssertionError("Android's linker does not load this")
    print("ok: the package is read back as it was written, the library around it loads, and what is none is refused")


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("library", nargs="?", type=pathlib.Path)
    parser.add_argument("--self-test", action="store_true")
    options = parser.parse_args()
    if options.self_test:
        self_test()
        return
    if not options.library:
        parser.error("which library?")
    elf = options.library.read_bytes()
    try:
        done = rewrite(elf)
    except Refused as error:
        sys.exit(f"  ERROR: {options.library.name}: {error}. Look at what changed in ICU before this is shipped.")
    if not done:
        print(f"  {options.library.name}: was cut before")
        return
    out, before, after = done
    options.library.write_bytes(out)
    print(f"  {options.library.name}: {len(elf) / 1e6:.1f} -> {len(out) / 1e6:.1f} MB, {after} of {before} items")


if __name__ == "__main__":
    main()
