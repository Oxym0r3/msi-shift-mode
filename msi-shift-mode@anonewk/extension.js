// SPDX-License-Identifier: GPL-2.0-or-later
// SPDX-FileCopyrightText: 2026 anonewk
//
// MSI Shift Mode: panel indicator for MSI laptops driven by the msi-ec module.
// - switches the EC shift mode (eco / comfort / turbo)
// - shows the GPU temperature and fan speed reported by the EC
// - toggles Cooler Boost
// - while the menu is open and the NVIDIA GPU is already awake, shows its
//   P-state, clocks and power draw (nvidia-smi)
// Otherwise the NVIDIA GPU itself is never queried: only its runtime PM state
// is read, so a suspended GPU stays suspended.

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
Gio._promisify(Gio.Subprocess.prototype, 'communicate_utf8_async');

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
// nvidia-smi is only run while the menu is open, at this interval.
const CLOCKS_REFRESH_SECONDS = 2;
const NVIDIA_SMI_QUERY = [
    '--query-gpu=pstate,clocks.gr,clocks.mem,power.draw,memory.used,memory.total',
    '--format=csv,noheader,nounits',
];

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
        // A failing close must not hide the error of the write itself.
        await stream.close_async(GLib.PRIORITY_DEFAULT, null).catch(() => {});
    }
}

// Runs nvidia-smi and returns {pstate, gpuClock, memClock, power, vramUsed,
// vramTotal} (power may be null, VRAM in MiB may be NaN), or null if the
// output can't be parsed.
async function queryNvidiaSmi(nvidiaSmi, cancellable) {
    const proc = Gio.Subprocess.new([nvidiaSmi, ...NVIDIA_SMI_QUERY],
        Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
    const onCancel = cancellable.connect(() => proc.force_exit());
    try {
        const [stdout] = await proc.communicate_utf8_async(null, cancellable);
        if (!proc.get_successful())
            return null;
        const fields = stdout.trim().split('\n')[0].split(',').map(f => f.trim());
        if (fields.length < 6 || !/^P\d+$/.test(fields[0]))
            return null;
        const [pstate, gpuClock, memClock, power, vramUsed, vramTotal] = fields;
        const watts = Number.parseFloat(power);
        return {
            pstate,
            gpuClock,
            memClock,
            power: Number.isFinite(watts) ? watts.toFixed(1) : null,
            vramUsed: Number.parseFloat(vramUsed),
            vramTotal: Number.parseFloat(vramTotal),
        };
    } finally {
        cancellable.disconnect(onCancel);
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
        await enumerator.close_async(GLib.PRIORITY_DEFAULT, null).catch(() => {});
    }
}

const MsiShiftModeIndicator = GObject.registerClass(
class MsiShiftModeIndicator extends PanelMenu.Button {
    _init(name) {
        super._init(0.5, name);
        this._name = name;
        this._cancellable = new Gio.Cancellable();
        this._gpuPath = null;
        this._modeItems = new Map();
        this._boostItem = null;
        this._timeoutId = 0;
        this._refreshGen = 0;
        this._nvidiaSmi = GLib.find_program_in_path('nvidia-smi');
        this._clocksTimeoutId = 0;
        this._clocksBusy = false;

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
        this._clocksItem = new PopupMenu.PopupMenuItem('', {reactive: false});
        this._clocksItem.visible = false;
        this.menu.addMenuItem(this._clocksItem);
        this._vramItem = new PopupMenu.PopupMenuItem('', {reactive: false});
        this._vramItem.visible = false;
        this.menu.addMenuItem(this._vramItem);

        this.menu.addMenuItem(
            new PopupMenu.PopupSeparatorMenuItem('Performance mode'));
        this._modesSection = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._modesSection);

        this._boostSection = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._boostSection);

        this.menu.connect('open-state-changed', (_menu, open) => {
            if (open)
                this._refreshSafe();
            this._setClocksPolling(open);
        });

        this._setup().catch(e => {
            if (!this._cancellable.is_cancelled())
                console.error(`${this._name}:`, e);
        });
    }

    async _setup() {
        try {
            this._gpuPath = await findNvidiaGpu(this._cancellable);
        } catch (e) {
            if (this._cancellable.is_cancelled())
                return;
            // Without a GPU path the mode menu and Cooler Boost still work.
            console.warn(`${this._name}: cannot look for the NVIDIA GPU:`, e);
            this._gpuPath = null;
        }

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
        if (this._cancellable.is_cancelled())
            return;

        // Started only now, so that no refresh runs on a half-built menu.
        this._timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT,
            REFRESH_SECONDS, () => {
                this._refreshSafe();
                return GLib.SOURCE_CONTINUE;
            });
    }

    _refreshSafe() {
        this._refresh().catch(e => {
            if (!this._cancellable.is_cancelled())
                console.error(`${this._name}:`, e);
        });
    }

    async _refresh() {
        const cancellable = this._cancellable;
        // Refreshes can overlap (timer, menu opening, after a write): only the
        // most recent one updates the UI, so an older read can't win.
        const gen = ++this._refreshGen;
        const [mode, temp, fan, runtime, boost] = await Promise.all([
            readSysfs(PATHS.shiftMode, cancellable),
            readSysfs(PATHS.gpuTemp, cancellable),
            readSysfs(PATHS.gpuFan, cancellable),
            this._gpuPath
                ? readSysfs(`${this._gpuPath}/power/runtime_status`, cancellable)
                : null,
            this._boostItem ? readSysfs(PATHS.coolerBoost, cancellable) : null,
        ]);
        if (cancellable.is_cancelled() || gen !== this._refreshGen)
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

    // nvidia-smi wakes a suspended GPU and resets the idle timer of an awake
    // one, so it only runs while the menu is open, and only if the GPU is
    // already awake according to its runtime PM status.
    _setClocksPolling(enabled) {
        if (this._clocksTimeoutId) {
            GLib.source_remove(this._clocksTimeoutId);
            this._clocksTimeoutId = 0;
        }
        if (!enabled || !this._nvidiaSmi)
            return;
        this._refreshClocksSafe();
        this._clocksTimeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT,
            CLOCKS_REFRESH_SECONDS, () => {
                this._refreshClocksSafe();
                return GLib.SOURCE_CONTINUE;
            });
    }

    _refreshClocksSafe() {
        if (this._clocksBusy)
            return;
        this._clocksBusy = true;
        this._refreshClocks().catch(e => {
            if (!this._cancellable.is_cancelled())
                console.error(`${this._name}:`, e);
        }).finally(() => {
            this._clocksBusy = false;
        });
    }

    async _refreshClocks() {
        const cancellable = this._cancellable;
        if (!this._gpuPath)
            return;
        const runtime = await readSysfs(
            `${this._gpuPath}/power/runtime_status`, cancellable);
        if (cancellable.is_cancelled())
            return;
        this._clocksItem.visible = true;
        if (runtime !== 'active') {
            this._clocksItem.label.text = 'GPU clocks: not queried (GPU asleep)';
            this._vramItem.visible = false;
            return;
        }

        let info = null;
        try {
            info = await queryNvidiaSmi(this._nvidiaSmi, cancellable);
        } catch (e) {
            if (cancellable.is_cancelled())
                return;
            console.warn(`${this._name}: nvidia-smi failed:`, e);
        }
        if (cancellable.is_cancelled())
            return;
        if (!info) {
            this._clocksItem.label.text = 'GPU clocks: unavailable';
            this._vramItem.visible = false;
            return;
        }
        const power = info.power === null ? '' : ` · ${info.power} W`;
        this._clocksItem.label.text =
            `${info.pstate} · ${info.gpuClock} MHz (mem ${info.memClock} MHz)${power}`;

        const {vramUsed, vramTotal} = info;
        this._vramItem.visible = Number.isFinite(vramUsed) &&
            Number.isFinite(vramTotal) && vramTotal > 0;
        if (this._vramItem.visible) {
            const gib = mib => (mib / 1024).toFixed(1);
            const percent = Math.round(vramUsed / vramTotal * 100);
            this._vramItem.label.text =
                `VRAM: ${gib(vramUsed)} / ${gib(vramTotal)} GiB (${percent} %)`;
        }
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
        this._refreshSafe();
    }

    // PanelMenu.Button connects 'destroy' to _onDestroy(), so this runs
    // whoever destroys the actor (disable() or GNOME Shell itself).
    _onDestroy() {
        this._cancellable.cancel();
        this._setClocksPolling(false);
        if (this._timeoutId) {
            GLib.source_remove(this._timeoutId);
            this._timeoutId = 0;
        }
        super._onDestroy();
    }
});

export default class MsiShiftModeExtension extends Extension {
    enable() {
        this._indicator = new MsiShiftModeIndicator(this.metadata.name);
        Main.panel.addToStatusArea(this.uuid, this._indicator);
    }

    disable() {
        this._indicator?.destroy();
        this._indicator = null;
    }
}
