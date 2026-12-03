#!/bin/sh
# Builds the installable zip (msi-shift-mode@anonewk.shell-extension.zip)
# in the repository root, using the official GNOME tool.
set -eu
cd "$(dirname "$0")/msi-shift-mode@anonewk"
gnome-extensions pack --force --out-dir=..
echo "Built: $(cd .. && pwd)/msi-shift-mode@anonewk.shell-extension.zip"
