#!/usr/bin/env bash
# Run on the musup VM (Ubuntu) with sudo. Idempotent.
#   sudo ./setup-ipasen-tunnel.sh /path/to/id_ed25519.pub
# Creates the ipasen-tunnel user that may only publish 172.17.0.1:3128 through a
# reverse tunnel, and lets Docker containers (only) reach that port.
set -euo pipefail

PUBKEY_FILE="${1:?usage: $0 <relay public key file>}"
TUNNEL_USER=ipasen-tunnel
LISTEN=172.17.0.1:3128
SSHD_CONFIG=/etc/ssh/sshd_config

[[ $EUID -eq 0 ]] || { echo "run with sudo"; exit 1; }

# 1. Locked-down system user, no shell.
id "$TUNNEL_USER" >/dev/null 2>&1 || useradd --system --create-home --shell /usr/sbin/nologin "$TUNNEL_USER"
home="$(getent passwd "$TUNNEL_USER" | cut -d: -f6)"
install -d -m 700 -o "$TUNNEL_USER" -g "$TUNNEL_USER" "$home/.ssh"
printf 'restrict,port-forwarding,permitlisten="%s" %s\n' "$LISTEN" "$(cat "$PUBKEY_FILE")" > "$home/.ssh/authorized_keys"
chown "$TUNNEL_USER:$TUNNEL_USER" "$home/.ssh/authorized_keys"
chmod 600 "$home/.ssh/authorized_keys"

# 2. sshd: remote forwarding of that one address only. Match blocks must stay at the end of sshd_config.
if ! grep -q "^Match User $TUNNEL_USER" "$SSHD_CONFIG"; then
  cp "$SSHD_CONFIG" "$SSHD_CONFIG.bak-$(date +%Y%m%d-%H%M%S)"
  cat >> "$SSHD_CONFIG" <<CONF

# musup -> iPasen relay: reverse tunnel from home, port forwarding only.
Match User $TUNNEL_USER
    PasswordAuthentication no
    KbdInteractiveAuthentication no
    AllowTcpForwarding remote
    GatewayPorts clientspecified
    PermitListen $LISTEN
    PermitOpen none
    AllowAgentForwarding no
    AllowStreamLocalForwarding no
    X11Forwarding no
    PermitTTY no
    ForceCommand /usr/sbin/nologin
CONF
  sshd -t
  systemctl reload ssh
fi

# 3. Firewall: accept the port from Docker networks only, before the final REJECT
#    of Oracle's default INPUT chain, and persist it (iptables-persistent).
RULE=(INPUT -s 172.16.0.0/12 -d "${LISTEN%:*}/32" -p tcp -m tcp --dport "${LISTEN#*:}" -j ACCEPT)
if ! iptables -C "${RULE[@]}" 2>/dev/null; then
  reject_line="$(iptables -L INPUT --line-numbers -n | awk '$2=="REJECT"{print $1; exit}')"
  if [[ -n "$reject_line" ]]; then
    iptables -I "${RULE[0]}" "$reject_line" "${RULE[@]:1}"
  else
    iptables -A "${RULE[@]}"
  fi
  if command -v netfilter-persistent >/dev/null; then
    [[ -f /etc/iptables/rules.v4 ]] && cp /etc/iptables/rules.v4 "/etc/iptables/rules.v4.bak-$(date +%Y%m%d-%H%M%S)"
    netfilter-persistent save
  else
    echo "WARNING: netfilter-persistent not installed; the iptables rule will not survive a reboot."
  fi
fi

echo "ipasen-tunnel ready: the relay may publish $LISTEN"
