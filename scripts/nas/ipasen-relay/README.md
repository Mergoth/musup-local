# iPasen relay (home NAS → cloud VM)

Séneca (`seneca.juntadeandalucia.es`) times out from some cloud IP ranges. This relay lets musup on the VM reach it through a home connection without opening any port at home or on the VM's public interface:

```
musup container ──HTTP CONNECT──▶ 172.17.0.1:3128 (VM Docker bridge)
        ══ reverse SSH tunnel (ipasen-tunnel user) ══▶ NAS 127.0.0.1:3128 (tinyproxy)
        ──▶ seneca.juntadeandalucia.es:443 only
```

| Piece | Where | What |
|---|---|---|
| `proxy/` | NAS | tinyproxy on loopback, CONNECT to port 443 of Séneca only |
| `tunnel/` | NAS | autossh `-R 172.17.0.1:3128:127.0.0.1:3128` to the VM |
| `vm/setup-ipasen-tunnel.sh` | VM | restricted `ipasen-tunnel` user, sshd `Match` block, iptables rule |

## Setup

1. **NAS:** copy this folder (e.g. to `/volume1/docker/ipasen-relay`), then create the tunnel key and pin the VM host key:

   ```bash
   mkdir -m 700 keys
   ssh-keygen -t ed25519 -N '' -C ipasen-relay -f keys/id_ed25519
   ssh-keyscan -t ed25519 <vm-host> > keys/known_hosts   # check the fingerprint
   cp .env.example .env                                   # set RELAY_VM_HOST
   ```

2. **VM:** copy `keys/id_ed25519.pub` and `vm/setup-ipasen-tunnel.sh` over, then run `sudo ./setup-ipasen-tunnel.sh id_ed25519.pub`. It:
   - creates the `ipasen-tunnel` system user (shell `nologin`) whose key is limited to `restrict,port-forwarding,permitlisten="172.17.0.1:3128"`;
   - appends a `Match User ipasen-tunnel` block to `sshd_config` (keys only, remote forwarding of that one address, no TTY, no agent/X11, `ForceCommand nologin`), checks it with `sshd -t` and reloads sshd;
   - inserts `-A INPUT -s 172.16.0.0/12 -d 172.17.0.1/32 -p tcp --dport 3128 -j ACCEPT` before the default REJECT, so only Docker networks reach the port, and saves it with `netfilter-persistent`.

3. **NAS:** `docker compose up -d --build`. On the VM, `ss -ltn | grep 3128` should show `172.17.0.1:3128`.

4. **musup:** set `IPASEN_PROXY_URL=http://host.docker.internal:3128` in `.env` and redeploy. `compose.prod.yml` already maps `host.docker.internal` to the Docker bridge.

## Check

```bash
# on the VM host
curl -sS -o /dev/null -w "%{http_code}\n" -x http://172.17.0.1:3128 https://seneca.juntadeandalucia.es/   # an HTTP status (e.g. 307)
curl -sS -o /dev/null -x http://172.17.0.1:3128 https://example.com/   # CONNECT tunnel failed, response 403
```

The private key, `known_hosts` and `.env` stay on the NAS (`keys/` and `.env` are git-ignored).
