# GPU power policy: keep the passthrough GPU out of runtime D3

This host passes an AMD GPU and its HDMI/DP audio function to the app VM. Both
functions are kept out of runtime D3 (BACO) power states inside the app and on
the host. Dynamic clock and voltage management stays enabled: this is a targeted
change to the runtime suspend path, not a general reduction of GPU power
features.

## Why

A controlled trial entered real runtime D3 and then failed to wake up. After the
guest's workload service stopped and released its device handles, the GPU went
to `suspended`/D3hot (1,710 ms suspended time). The host kernel then logged:

```
vfio-pci 0000:04:00.1: Refused to change power state from D3hot to D0
```

The audio function's BAR is at `0x81400000`. QEMU failed to map its DMA region
(`-14`, bad address) and failed to set up the MSI file descriptors and MSI
interrupts. The VM ended up `paused` with a QMP `internal-error`; no shutdown was
requested and both functions were left in D3hot. The audio wake was the direct
failure point; this is not evidence that the audio driver alone is responsible.
The two previous successful shutdown/restart cycles had zero accumulated
runtime-suspend time, so the wake path had never been exercised.

The conclusion is operational, not a verdict that the hardware is permanently
defective: the reproduced suspend/resume path is not used.

## Host configuration

`vfio-pci`'s `disable_idle_d3=1` is already set on the host, but it only covers
windows where the device is unassigned — it does not stop a power transition
requested while the device is bound to a guest. The app requires its own
settings from the first moments of boot:

- `options amdgpu runpm=0` in `/etc/modprobe.d/gpu-runtime-pm.conf`, disabling GPU runtime powerdown.
- `snd_hda_intel.power_save=0` and `snd_hda_intel.power_save_controller=N` for
  the audio function.
- ID-matched udev rules setting `power/control` to `on` for both PCI functions.

The initramfs hook copies the udev rules into each boot image, alongside the
module options, so the policy applies during enumeration and binding. The
system `gpu-power.service` reapplies and verifies the policy after udev settles,
before the app user manager or host libvirt starts. This also covers drivers
that call runtime-PM allow after the first device event. The iGPU is not included in this policy, and parent
bridge power states are not changed without separate verification.

## Shutdown handoff

Shutdown is more than writing `on`. The existing helper, run after the user
manager stops, must verify the GPU and audio are actually in D0 and active, then
unbind the audio and GPU functions in the previously validated order, and
confirm that the host sees a valid PCI device in D0 for the handoff. The device
must not re-enter a low-power state during that sequence, and the systemd
shutdown ordering has to reflect the real reverse-stop order.

## Restore

Returning to the previous behaviour is a deliberate configuration rollback
(kernel parameters, udev rules, initramfs contents), performed with an approved
recovery path available. Do not force runtime power management back to `auto`
on a live system during operation.

## Status and limits

The `gpu` tag has been deployed successfully to both vmm and app. A fresh app
boot loaded `amdgpu.runpm=0`, audio power-save `0`/controller `N`, and the boot
service left both PCI functions `on`, active and D0.

With Quartermaster stopped and no GPU/KFD/audio handles left open, both
functions stayed active/D0 with zero accumulated suspend time throughout a
90-second observation. Twelve power samples at 0% GPU utilization were 7 W
(minimum, mean and maximum), measured by the internal AMD SoC sensor. After
restoring Quartermaster, a synthetic `qwen3.8-27b` request returned `OK` while
AMD GPU utilization reached 100%.

Two normal VM shutdown/restart cycles passed; host PCI headers and active/D0
states remained valid immediately after shutdown and 30 seconds later. App
autostart is enabled again. This avoids the reproduced D3 wake failure; it does not
repair or validate that wake path. A new host reboot after deploying the new
boot service has not been performed. Long-term operation and host cold-boot
autostart remain separate observations.

For historical context: an earlier read-only sample of ten AMD SoC power sensor
values (sensor `power1`, interval 16:07:14–16:16:14 KST) read 8 W throughout,
while the guest reported D0/active. That is the GPU's internal SoC average, not
wall power and not a before/after difference, so it cannot be used to size the
consumption added by this policy.

## Apply

Both host and guest settings are maintained by
`ansible/roles/nodes/tasks/gpu.yaml`; the deployment tag is `gpu`:

```sh
cd ansible
ansible-playbook playbooks/nodes/vmm.yaml --tags gpu
ansible-playbook playbooks/nodes/app.yaml --tags gpu
```

The task updates installed initramfs images when the policy changes. New module
options require a fresh guest boot; writing the files does not change an already
loaded driver. For ordinary deployment, run Ansible while the recovered guest is running,
then reboot the guest to load new module options. Do not substitute custom
offline disk edits for that deployment path. Never resume a guest frozen midway
through a failed wake experiment as if that experiment had completed.

The existing `app-gpu-quiesce.service` stops after the user manager. It explicitly
checks active/D0 before detaching audio and GPU, and records completion in
`/var/lib/app-gpu-quiesce/events.log`. A failing shutdown service does not veto
system poweroff; inspect failures and preserve evidence instead of relying on
that unit as an unconditional shutdown safety interlock.

## Host PCIe link guard

On 2026-12-01, the host PCIe root port (`0000:00:06.2`) and Navi 31 upstream
switch (`0000:02:00.0`) were observed stuck at Gen 1 (`2.5 GT/s PCIe x4`,
dropping Strata's host-to-device `PCIe probe` from `6.6 GB/s` to `0.7 GB/s` and
`IQ3_XXS` decode from `30–46 t/s` to `11–15 t/s`) with zero AER errors. Direct
Gen 1 to Gen 4 link retraining stayed at Gen 1, whereas stepping through Gen 3
(`target_spd=3`, `8.0 GT/s`) and restoring `target_spd=4` recovered `16.0 GT/s
PCIe x4` (`6.6 GB/s`).

To prevent recurrence, the `gpu` tag deploys `/usr/local/sbin/gpu-pcie-link-guard`
and `/etc/libvirt/hooks/qemu` on `vmm`:

- On `app` `prepare`, the guard checks the host root port before QEMU attaches
  the GPU; if already at max speed (`Gen 4`), it exits without touching PCI
  config space, and otherwise steps `Gen 1 -> Gen 3 -> Gen 4`.
- On `app` `started`, an asynchronous transient unit (`systemd-run --no-block`)
  re-checks after 25 seconds once guest `amdgpu` init settles.
