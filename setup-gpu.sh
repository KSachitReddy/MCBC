#!/usr/bin/env bash
# One-time setup so Ollama can run models on this iMac's AMD GPU (Radeon HD 7850 class, GCN 1.0).
#
#   sudo bash setup-gpu.sh      then reboot
#
# What it does:
#   1. Moves the GPU from the old 'radeon' kernel driver to 'amdgpu'. Only amdgpu has the
#      RADV Vulkan driver, and that's how Ollama uses AMD cards that ROCm doesn't support.
#   2. Turns on Ollama's Vulkan backend (OLLAMA_VULKAN=1) for the ollama system service.
#   3. Installs vulkan-tools so you can check the GPU with `vulkaninfo --summary`.
#
# To undo: delete the two si_support words from GRUB_CMDLINE_LINUX_DEFAULT in /etc/default/grub,
# delete /etc/modprobe.d/amdgpu-si.conf, then run update-grub and update-initramfs -u.
# If the screen stays black after the reboot: at the GRUB menu press 'e', delete
# "radeon.si_support=0 amdgpu.si_support=1" from the 'linux' line, and press Ctrl+X.
set -euo pipefail

[ "$(id -u)" -eq 0 ] || { echo "Run with sudo: sudo bash $0"; exit 1; }

PARAMS="radeon.si_support=0 amdgpu.si_support=1"

echo "== 1/3 kernel driver: radeon -> amdgpu"
if grep -q 'amdgpu.si_support=1' /etc/default/grub; then
    echo "   already in /etc/default/grub"
else
    cp /etc/default/grub /etc/default/grub.bak-robin
    sed -i -E "s/^(GRUB_CMDLINE_LINUX_DEFAULT=\"[^\"]*)\"/\1 $PARAMS\"/" /etc/default/grub
    echo "   added '$PARAMS' (backup: /etc/default/grub.bak-robin)"
fi
cat > /etc/modprobe.d/amdgpu-si.conf <<'EOF'
# Robin: drive the GCN 1.0 GPU with amdgpu (Vulkan) instead of radeon.
options radeon si_support=0
options amdgpu si_support=1
EOF
update-grub
update-initramfs -u

echo "== 2/3 Ollama: Vulkan backend"
mkdir -p /etc/systemd/system/ollama.service.d
cat > /etc/systemd/system/ollama.service.d/gpu.conf <<'EOF'
[Service]
Environment="OLLAMA_VULKAN=1"
EOF
systemctl daemon-reload

echo "== 3/3 vulkan-tools"
apt-get install -y vulkan-tools mesa-vulkan-drivers >/dev/null && echo "   installed"

cat <<'EOF'

Done. Now REBOOT. Afterwards, check:
  lspci -k -s 01:00.0 | grep 'driver in use'   -> amdgpu
  vulkaninfo --summary | grep deviceName       -> AMD Radeon ... (RADV PITCAIRN)
  ollama run llama3.2:3b hi && ollama ps       -> PROCESSOR shows some % GPU
EOF
