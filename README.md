# MSI Shift Mode

A GNOME Shell panel indicator for MSI laptops running Linux with the
[msi-ec](https://github.com/MControlSuite/msi-ec) kernel module.

- Shows the current **performance mode** (eco / comfort / turbo) and the **GPU temperature** in the top bar
- Switches the mode from a menu, like MSI Center does on Windows
- Shows the **GPU fan speed** and whether the **NVIDIA GPU is active or suspended**
- Toggles **Cooler Boost** (fans at full speed)

The NVIDIA GPU is never queried directly (no `nvidia-smi`, no NVML): the
temperature and fan speed come from the embedded controller (EC), and the GPU
state is read from its runtime power management status. A suspended GPU stays
suspended, so the indicator doesn't drain the battery on hybrid graphics
laptops.

## Why

On Windows, MSI Center sets the EC "shift mode" at every boot. On Linux,
nothing does, and the EC can be left in a power-saving state. On the test
machine below, the EC came up in shift mode `0xC0` (`sport` on other
firmwares, but not supported on this one, so msi-ec reports `unknown (192)`)
and the RTX 4060 was stuck in P3 at 780 MHz, even at 100 % load:

| EC mode | GPU clock under load | GPU power | Local LLM generation (Qwen 3.5 9B, Ollama) |
|---|---|---|---|
| boot default (`0xC0`) | 780 MHz (P3) | ~30 W | 19 tokens/s |
| comfort | 1.3 – 1.9 GHz | ~45 – 50 W | 27 – 30 tokens/s |
| turbo | 1.8 – 2.5 GHz (P0) | ~60 – 68 W | 35 tokens/s |

Your numbers will differ, but if your GPU seems slow under Linux, check the EC
mode first.

## Requirements

- GNOME Shell 45 to 49
- An MSI laptop whose EC firmware is supported by msi-ec
  ([supported devices](https://github.com/MControlSuite/msi-ec/discussions/277))
- The **GitHub version of msi-ec** (installed with DKMS). The mainline kernel
  driver only exposes battery thresholds: shift modes, fan data and Cooler
  Boost are only available in the GitHub version.
- For NVIDIA GPUs: the proprietary NVIDIA driver with the `nvidia-powerd`
  service enabled. According to the
  [MControlCenter](https://github.com/dmitry-s93/MControlCenter) project,
  the GPU power limits don't follow the EC mode without it. Check with
  `systemctl is-active nvidia-powerd`.

Check that the driver is loaded and recognises your firmware:

```sh
cat /sys/devices/platform/msi-ec/fw_version
cat /sys/devices/platform/msi-ec/available_shift_modes
```

## Installation

### 1. Allow your user to change the mode

The msi-ec sysfs files are only writable by root. The extension runs as your
user, so give a dedicated group write access to them at every boot:

```sh
sudo groupadd --system msi-ec
sudo usermod -aG msi-ec "$USER"
sudo cp system/msi-shift-mode-permissions.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now msi-shift-mode-permissions.service
```

Log out and back in for the group membership to apply, then check:

```sh
ls -l /sys/devices/platform/msi-ec/shift_mode   # -rw-rw-r-- root msi-ec
id -nG | grep -w msi-ec
```

Security note: any program running as a member of the `msi-ec` group can
change the performance mode and Cooler Boost. msi-ec only accepts the values
supported by your firmware.

### 2. Install the extension

From a release:

```sh
gnome-extensions install --force msi-shift-mode@anonewk.shell-extension.zip
```

From source:

```sh
./pack.sh
gnome-extensions install --force msi-shift-mode@anonewk.shell-extension.zip
```

Log out and back in (required on Wayland), then:

```sh
gnome-extensions enable msi-shift-mode@anonewk
```

### Optional: apply a default mode at boot

To start every session in `comfort` (or `turbo`, `eco`), add a drop-in to the
service:

```sh
sudo systemctl edit msi-shift-mode-permissions.service
```

```ini
[Service]
ExecStartPre=/bin/sh -c 'echo comfort > /sys/devices/platform/msi-ec/shift_mode'
```

## Notes

- The GPU temperature comes from an EC sensor, not from the GPU die sensor. On
  the test machine it reads about 5 °C higher than `nvidia-smi`.
- If a menu entry shows "unavailable", your firmware doesn't expose that value
  through msi-ec.
- Panel shows `GPU sleep` when the NVIDIA GPU is runtime-suspended.

## Tested on

| Laptop | EC firmware | GPU | Distribution | GNOME |
|---|---|---|---|---|
| MSI Stealth 16 Studio A13VF | 15F2EMS1.109 | RTX 4060 Laptop | Pop!_OS 24.04 | 46 |

Reports from other models are welcome: open an issue with your model, EC
firmware version (`fw_version`) and GNOME version.

## Uninstall

```sh
gnome-extensions uninstall msi-shift-mode@anonewk
sudo systemctl disable --now msi-shift-mode-permissions.service
sudo rm /etc/systemd/system/msi-shift-mode-permissions.service
sudo systemctl daemon-reload
sudo groupdel msi-ec
```

## Development

The source repository is on GitLab:
<https://gitlab.com/anonewk/msi-shift-mode>. A read-only mirror may exist on
GitHub: please open issues and merge requests on GitLab.

Static checks (the same as the CI pipeline runs), with Node.js installed:

```sh
npm ci
npm run lint
python3 ci/check-metadata.py
```

Branches: `main` is always releasable and only changes through merge
requests with a passing pipeline. Work happens on short-lived branches
(`feat/...`, `fix/...`, `docs/...`). Releases are tags `vX.Y.Z` on `main`,
matching `version-name` in `metadata.json`.

## How this was made

This extension was written with the help of an AI assistant (Claude, by
Anthropic). I reviewed the code, tested it on my own laptop and maintain it.

## License

GPL-2.0-or-later. See [LICENSE](LICENSE).

This project is not affiliated with MSI or with the msi-ec project.
