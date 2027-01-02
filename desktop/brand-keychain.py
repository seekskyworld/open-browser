#!/usr/bin/env python3
"""Verify the compiled macOS keychain identity without editing the binary."""
import argparse
import mmap
import os
from pathlib import Path
import plistlib
import struct

VERSION = '161.0.8217.0'
REVISION = '9e1c716984a430f19d25b9f7ba02dc99d01f1a30'
FRAMEWORK = 'Chromium Framework'
SOURCE = b'Chromium Safe Storage'
DEV = os.environ.get('OPEN_BROWSER_BUILD_PROFILE', '').strip().lower() == 'dev'
STABLE_PRODUCT = b'open-browser Keychain'
DEV_PRODUCT = b'open-browser Dev Safe'
PRODUCT = DEV_PRODUCT if DEV else STABLE_PRODUCT
EXPECTED_BUNDLE = 'local.open-browser-dev.chromium' if DEV else 'local.open-browser.chromium'


def in_readonly_constants(data, offset):
    command = 32  # mach_header_64
    for _ in range(struct.unpack_from('<I', data, 16)[0]):
        kind, length = struct.unpack_from('<II', data, command)
        if kind == 0x19:  # LC_SEGMENT_64
            protections, count = struct.unpack_from('<II', data, command + 60)
            for n in range(count):
                section = command + 72 + 80 * n
                name, segment, _, size, start = struct.unpack_from('<16s16sQQI', data, section)
                flags, = struct.unpack_from('<I', data, section + 64)
                if (name.rstrip(b'\0') == b'__const' and segment.rstrip(b'\0') == b'__TEXT'
                        and not protections & 2 and not flags & 0x80000400
                        and start <= offset and offset + len(SOURCE) < start + size):
                    return True
        command += length
    return False


def verify(bundle):
    bundle = bundle.resolve(strict=True)
    with (bundle / 'Contents/Info.plist').open('rb') as stream:
        info = plistlib.load(stream)
    expected_name = 'open-browser-dev.app' if DEV else 'open-browser.app'
    if (bundle.name != expected_name or info.get('CFBundleIdentifier') != EXPECTED_BUNDLE
            or info.get('CFBundleShortVersionString') != VERSION
            or info.get('SCMRevision', '').split('-')[0] != REVISION):
        raise ValueError('Expected the staged open-browser Chromium bundle at the pinned upstream revision')
    binary = bundle / 'Contents/Frameworks' / (FRAMEWORK + '.framework') / 'Versions' / VERSION / FRAMEWORK
    if binary.resolve(strict=True) != binary:
        raise ValueError('Expected a regular framework binary inside the staged bundle')
    with binary.open('rb') as source, mmap.mmap(source.fileno(), 0, access=mmap.ACCESS_READ) as data:
        magic, cpu = struct.unpack_from('<II', data)
        if magic != 0xFEEDFACF or cpu not in (0x0100000C, 0x01000007):
            raise ValueError('Unrecognized framework architecture')
        offset = data.find(PRODUCT + b'\0')
        other = STABLE_PRODUCT if DEV else DEV_PRODUCT
        if (offset < 1 or not in_readonly_constants(data, offset)
                or data[offset-1] != 0 or data.find(PRODUCT, offset + 1) >= 0
                or data.find(other) >= 0 or data.find(SOURCE + b'\0') >= 0):
            raise ValueError('Expected a source-built keychain service for the selected profile')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('bundle', type=Path)
    args = parser.parse_args()
    verify(args.bundle)
