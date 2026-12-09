FROM alpine:3.20
RUN apk add --no-cache autossh openssh-client
ENV AUTOSSH_GATETIME=0
# Publishes the NAS proxy (127.0.0.1:3128) on the VM's Docker bridge (172.17.0.1:3128).
CMD exec autossh -M 0 -N \
  -o ServerAliveInterval=30 -o ServerAliveCountMax=3 \
  -o ExitOnForwardFailure=yes -o StrictHostKeyChecking=yes \
  -o UserKnownHostsFile=/keys/known_hosts -o IdentitiesOnly=yes \
  -i /keys/id_ed25519 -p "${RELAY_VM_SSH_PORT:-22}" \
  -R 172.17.0.1:3128:127.0.0.1:3128 \
  "${RELAY_VM_USER:-ipasen-tunnel}@${RELAY_VM_HOST:?RELAY_VM_HOST is not set}"
