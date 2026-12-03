#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
"""Sanity checks on the extension's metadata.json.

Usage: check-metadata.py [TAG]
With TAG (e.g. v1.0.0), also checks that it matches "version-name".
"""
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
UUID = 'msi-shift-mode@anonewk'
EXT_DIR = ROOT / UUID
REQUIRED = ('uuid', 'name', 'description', 'shell-version', 'url')

errors = []


def fail(msg):
    errors.append(msg)


try:
    meta = json.loads((EXT_DIR / 'metadata.json').read_text(encoding='utf-8'))
except (OSError, json.JSONDecodeError) as e:
    sys.exit(f'metadata.json: cannot be read: {e}')

for key in REQUIRED:
    if not meta.get(key):
        fail(f'missing or empty key: {key}')

if meta.get('uuid') != UUID:
    fail(f'uuid is {meta.get("uuid")!r}, expected {UUID!r} (the folder name)')

versions = meta.get('shell-version', [])
if not isinstance(versions, list) or not all(
        isinstance(v, str) and re.fullmatch(r'\d+', v) for v in versions):
    fail(f'shell-version must be a list of major versions as strings: {versions!r}')
elif any(int(v) < 45 for v in versions):
    fail('shell-version lists a version below 45, but the code uses ES modules (45+)')

if not str(meta.get('url', '')).startswith('https://'):
    fail(f'url must be an https URL: {meta.get("url")!r}')

version_name = meta.get('version-name')
if version_name is not None and not re.fullmatch(r'\d+\.\d+\.\d+', version_name):
    fail(f'version-name is not MAJOR.MINOR.PATCH: {version_name!r}')

if len(sys.argv) > 1:
    tag = sys.argv[1]
    if tag != f'v{version_name}':
        fail(f'tag {tag!r} does not match version-name {version_name!r}')

if not (EXT_DIR / 'extension.js').is_file():
    fail('extension.js is missing')

if errors:
    for e in errors:
        print(f'metadata.json: {e}', file=sys.stderr)
    sys.exit(1)
print(f'metadata.json OK ({meta["name"]} {version_name}, GNOME {", ".join(versions)})')
