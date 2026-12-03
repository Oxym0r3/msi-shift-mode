// SPDX-License-Identifier: GPL-2.0-or-later
// SPDX-FileCopyrightText: 2026 anonewk
//
// MSI Shift Mode: panel indicator for MSI laptops driven by the msi-ec module.
// - switches the EC shift mode (eco / comfort / turbo)
// - shows the GPU temperature and fan speed reported by the EC
// - toggles Cooler Boost
// The NVIDIA GPU itself is never queried: only its runtime PM state is read,
// so a suspended GPU stays suspended.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

Gio._promisify(Gio.File.prototype, 'load_contents_async');
Gio._promisify(Gio.File.prototype, 'open_readwrite_async');
Gio._promisify(Gio.File.prototype, 'enumerate_children_async');
Gio._promisify(Gio.FileEnumerator.prototype, 'next_files_async');
Gio._promisify(Gio.FileEnumerator.prototype, 'close_async');
Gio._promisify(Gio.OutputStream.prototype, 'write_bytes_async');
Gio._promisify(Gio.IOStream.prototype, 'close_async');

const EC_DIR = '/sys/devices/platform/msi-ec';
const PATHS = {
    shiftMode: `${EC_DIR}/shift_mode`,
    availableModes: `${EC_DIR}/available_shift_modes`,
    gpuTemp: `${EC_DIR}/gpu/realtime_temperature`,
    gpuFan: `${EC_DIR}/gpu/realtime_fan_speed`,
    coolerBoost: `${EC_DIR}/cooler_boost`,
};
const PCI_DIR = '/sys/bus/pci/devices';
const NVIDIA_VENDOR = '0x10de';
const DISPLAY_CLASS_PREFIX = '0x03';
const REFRESH_SECONDS = 5;

const MODES = {
    eco: {label: 'Eco', icon: 'power-profile-power-saver-symbolic'},
    comfort: {label: 'Comfort', icon: 'power-profile-balanced-symbolic'},
    turbo: {label: 'Turbo', icon: 'power-profile-performance-symbolic'},
};
const UNKNOWN_ICON = 'dialog-question-symbolic';

const decoder = new TextDecoder();
const encoder = new TextEncoder();

// Returns the trimmed content of a sysfs file, or null if it can't be read
// (attribute not supported by this firmware, driver not loaded...).
async function readSysfs(path, cancellable) {
    try {
        const [contents] = await Gio.File.new_for_path(path)
            .load_contents_async(cancellable);
        return decoder.decode(contents).trim();
    } catch {
        return null;
    }
}

// sysfs attributes can't be replaced through a temporary file, so the
// existing file is opened and written in place.
async function writeSysfs(path, value, cancellable) {
    const stream = await Gio.File.new_for_path(path)
        .open_readwrite_async(GLib.PRIORITY_DEFAULT, cancellable);
    try {
        await stream.get_output_stream().write_bytes_async(
            new GLib.Bytes(encoder.encode(value)),
            GLib.PRIORITY_DEFAULT, cancellable);
    } finally {
        await stream.close_async(GLib.PRIORITY_DEFAULT, null);
    }
}

// Finds the sysfs directory of the NVIDIA display controller, if any.
async function findNvidiaGpu(cancellable) {
    const enumerator = await Gio.File.new_for_path(PCI_DIR)
        .enumerate_children_async('standard::name',
            Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, cancellable);
    try {
        let infos = await enumerator.next_files_async(
            32, GLib.PRIORITY_DEFAULT, cancellable);
        while (infos.length > 0) {
            for (const info of infos) {
                const path = `${PCI_DIR}/${info.get_name()}`;
                const [vendor, deviceClass] = await Promise.all([
                    readSysfs(`${path}/vendor`, cancellable),
                    readSysfs(`${path}/class`, cancellable),
                ]);
                if (vendor === NVIDIA_VENDOR &&
                    deviceClass?.startsWith(DISPLAY_CLASS_PREFIX))
                    return path;
            }
            infos = await enumerator.next_files_async(
                32, GLib.PRIORITY_DEFAULT, cancellable);
        }
        return null;
    } finally {
        await enumerator.close_async(GLib.PRIORITY_DEFAULT, null);
    }
}

const MsiGpuIndicator = GObject.registerClass(
class MsiGpuIndicator extends PanelMenu.Button {
    _init(name) {
        super._init(0.5, name);
        this._name = name;
        this._cancellable = new Gio.Cancellable();
        this._gpuPath = null;
        this._modeItems = new Map();
        this._boostItem = null;

        const box = new St.BoxLayout({style_class: 'panel-status-menu-box'});
        this._icon = new St.Icon({
            icon_name: UNKNOWN_ICON,
            style_class: 'system-status-icon',
        });
        this._label = new St.Label({
            text: '…',
            y_align: Clutter.ActorAlign.CENTER,
        });
        box.add_child(this._icon);
        box.add_child(this._label);
        this.add_child(box);

        this._tempItem = new PopupMenu.PopupMenuItem('', {reactive: false});
        this._fanItem = new PopupMenu.PopupMenuItem('', {reactive: false});
        this._stateItem = new PopupMenu.PopupMenuItem('', {reactive: false});
        this.menu.addMenuItem(this._tempItem);
        this.menu.addMenuItem(this._fanItem);
        this.menu.addMenuItem(this._stateItem);

        this.menu.addMenuItem(
            new PopupMenu.PopupSeparatorMenuItem('Performance mode'));
        this._modesSection = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._modesSection);

        this._boostSection = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._boostSection);

        this.menu.connect('open-state-changed', (_menu, open) => {
            if (open)
                this._refresh();
        });

        this._timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT,
            REFRESH_SECONDS, () => {
                this._refresh();
                return GLib.SOURCE_CONTINUE;
            });

        this._setup().catch(e => {
            if (!this._cancellable.is_cancelled())
                console.error(`${this._name}:`, e);
        });
    }

    async _setup() {
        this._gpuPath = await findNvidiaGpu(this._cancellable);

        const available =
            await readSysfs(PATHS.availableModes, this._cancellable);
        if (this._cancellable.is_cancelled())
            return;
        const modes = available
            ? available.split('\n').map(s => s.trim()).filter(Boolean)
            : Object.keys(MODES);
        for (const mode of modes) {
            const item = new PopupMenu.PopupMenuItem(MODES[mode]?.label ?? mode);
            item.connect('activate', () => this._write(PATHS.shiftMode, mode));
            this._modesSection.addMenuItem(item);
            this._modeItems.set(mode, item);
        }

        const boost = await readSysfs(PATHS.coolerBoost, this._cancellable);
        if (this._cancellable.is_cancelled())
            return;
        if (boost !== null) {
            this._boostSection.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            this._boostItem = new PopupMenu.PopupSwitchMenuItem('Cooler Boost', false);
            this._boostItem.connect('toggled', (_item, state) =>
                this._write(PATHS.coolerBoost, state ? 'on' : 'off'));
            this._boostSection.addMenuItem(this._boostItem);
        }

        await this._refresh();
    }

    async _refresh() {
        const cancellable = this._cancellable;
        const [mode, temp, fan, runtime, boost] = await Promise.all([
            readSysfs(PATHS.shiftMode, cancellable),
            readSysfs(PATHS.gpuTemp, cancellable),
            readSysfs(PATHS.gpuFan, cancellable),
            this._gpuPath
                ? readSysfs(`${this._gpuPath}/power/runtime_status`, cancellable)
                : null,
            this._boostItem ? readSysfs(PATHS.coolerBoost, cancellable) : null,
        ]);
        if (cancellable.is_cancelled())
            return;

        const suspended = runtime === 'suspended';

        let modeLabel = 'msi-ec?';
        if (mode !== null)
            modeLabel = MODES[mode]?.label ?? mode;

        let gpuText = '?';
        if (suspended)
            gpuText = 'sleep';
        else if (temp !== null)
            gpuText = `${temp}°`;

        this._label.text = `${modeLabel} · GPU ${gpuText}`;
        this._icon.icon_name = MODES[mode]?.icon ?? UNKNOWN_ICON;

        this._tempItem.label.text = temp === null
            ? 'GPU temperature: unavailable'
            : `GPU temperature: ${temp} °C (EC sensor)`;
        this._fanItem.label.text = fan === null
            ? 'GPU fan: unavailable'
            : `GPU fan: ${fan} %`;

        let state = 'unknown';
        if (runtime !== null)
            state = suspended ? 'suspended' : 'active';
        this._stateItem.label.text = `NVIDIA GPU: ${state}`;

        for (const [itemMode, item] of this._modeItems) {
            item.setOrnament(itemMode === mode
                ? PopupMenu.Ornament.DOT
                : PopupMenu.Ornament.NONE);
        }

        this._boostItem?.setToggleState(boost === 'on');
    }

    async _write(path, value) {
        try {
            await writeSysfs(path, value, this._cancellable);
        } catch (e) {
            if (this._cancellable.is_cancelled())
                return;
            Main.notifyError(this._name,
                `Cannot write "${value}" to ${path}: ${e.message}`);
        }
        await this._refresh();
    }

    destroy() {
        this._cancellable.cancel();
        if (this._timeoutId) {
            GLib.source_remove(this._timeoutId);
            this._timeoutId = 0;
        }
        super.destroy();
    }
});

export default class MsiGpuModeExtension extends Extension {
    enable() {
        this._indicator = new MsiGpuIndicator(this.metadata.name);
        Main.panel.addToStatusArea(this.uuid, this._indicator);
    }

    disable() {
        this._indicator?.destroy();
        this._indicator = null;
    }
}
