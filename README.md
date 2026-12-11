<h1 align="center">musup</h1>

<p align="center">
  <b>Your noisy WhatsApp groups, summarised by AI — delivered to Telegram or WhatsApp.</b><br/>
  Self-hosted. One container. Runs on your NAS, a home server, or a free cloud VM.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white" alt="TypeScript"/>
  <img src="https://img.shields.io/badge/Docker-2496ED?logo=docker&logoColor=white" alt="Docker"/>
  <img src="https://img.shields.io/badge/LLM-OpenAI--compatible-412991" alt="OpenAI-compatible"/>
  <a href="https://ko-fi.com/Mergoth"><img src="https://img.shields.io/badge/Ko--fi-support-FF5E5B?logo=ko-fi&logoColor=white" alt="Ko-fi"/></a>
</p>

---

## Why

School chats, house committees, family groups — hundreds of messages a day, three of which matter. **musup** links to your WhatsApp as a device, quietly reads the chats you pick, and sends you a short digest on your schedule.

```
WhatsApp chats ──▶ musup (NAS / server / cloud VM) ──▶ LLM ──▶ Telegram / WhatsApp digest
```

- 🔒 **Private** — messages stay on a host you control; only the digest prompt goes to the LLM you choose
- ☁️ **Runs anywhere** — anything with Docker: Synology/QNAP, a Raspberry Pi, Oracle Cloud Always Free, any VPS
- 🧠 **Any LLM** — OpenAI, Gemini, Ollama, or anything OpenAI-compatible
- 🌍 **Any language** — summaries in your language, whatever the chat speaks
- 🖼️ **Pictures & voice notes** — flyers and screenshots get described, voice notes transcribed; worthwhile pictures arrive with the digest
- 🖥️ **Web UI** — link, pick chats, schedule, edit the prompt; no config files

## Install

```bash
git clone https://github.com/Mergoth/musup-local.git musup && cd musup
docker compose up -d --build
```

Open **http://localhost:8787** and set an admin password. Data lives in `./data`; change the volume in `compose.yml` to move it, e.g. on a NAS.

The same works on any cloud VM or VPS with Docker. For Oracle Cloud there's a ready-made script:

<details open>
<summary><b>Deploy to an Oracle Cloud Always Free VM</b></summary>

```bash
cp scripts/oracle/deploy.local.sh.example scripts/oracle/deploy.local.sh   # host, user, SSH key
scripts/oracle/deploy.sh setup    # once: Docker + swap
scripts/oracle/deploy.sh          # build, ship, restart
scripts/oracle/deploy.sh tunnel   # UI at http://localhost:8787 via SSH
```

</details>

## Use

1. **Whatsapp** → scan the QR in WhatsApp → *Linked Devices*, then subscribe the chats you care about.
2. **Config** → LLM endpoint + API key and summary language. Optionally fill the **Vision** and **Transcription** tabs to read pictures and voice notes (e.g. Gemini via AI Studio: `https://generativelanguage.googleapis.com/v1beta/openai/chat/completions`; a URL ending in `/audio/transcriptions` uses Whisper-style APIs). "⇉ copy to all" reuses a value across the three.
3. **Config** → digest times, e.g. `08:00`, `21:00` (local time), and **About you**: who you are in these chats (e.g. *parent of a colour belt, not a coach*), so the digest keeps only requests meant for you.
4. **Config** → Telegram bot token + chat IDs, and/or a WhatsApp delivery chat.
5. **Config** → enable summarisation. Done — digests land in **Summaries** too.

Need one now? **Monitor → Test trigger**, or `POST /jobs/whatsapp-summary`.

<details>
<summary><b>REST API</b></summary>

All routes except `/health` and `/api/auth/*` need the `musup_session` cookie.

| Method | Route | Purpose |
|---|---|---|
| `POST` | `/api/auth/login` | Log in, set cookie |
| `GET` | `/api/status` | WhatsApp state, counters |
| `GET` / `PUT` | `/api/chats`, `/api/chats/:jid/subscription` | List / subscribe chats |
| `POST` | `/api/chats/:jid/backfill` | Best-effort history backfill |
| `GET` / `PUT` | `/api/settings` | Read / update settings |
| `GET` / `PUT` | `/api/prompts/summary` | Prompt template |
| `GET` | `/api/summaries`, `/api/events` | Summary journal, event log |
| `POST` | `/jobs/whatsapp-summary` | Trigger a digest |

```bash
curl -c jar -H 'Content-Type: application/json' -d '{"password":"…"}' http://localhost:8787/api/auth/login
curl -b jar -X POST http://localhost:8787/jobs/whatsapp-summary
```

</details>

<details>
<summary><b>iPasen through a proxy (<code>IPASEN_PROXY_URL</code>)</b></summary>

Séneca (`seneca.juntadeandalucia.es`) does not answer some cloud IP ranges, e.g. Oracle Cloud in France: connections just time out. Set `IPASEN_PROXY_URL` in `.env` to an HTTP proxy that can reach it; only iPasen traffic (login, API, attachment downloads) goes through it, while WhatsApp, the LLM and Telegram stay direct. Leave it unset to connect directly.

```bash
IPASEN_PROXY_URL=http://<proxy-host>:3128
```

One way to get such a proxy without opening anything to the internet: put the VM and a machine at home (e.g. a Synology NAS) on the same [Tailscale](https://tailscale.com/) tailnet and run an HTTP proxy at home that accepts connections only from the Tailscale range (`100.64.0.0/10`).

- **Home side (Synology):** install the *Tailscale* package and log in, then install the *Proxy Server* package, enable it on port 3128 with no authentication, and restrict its allowed clients to `100.64.0.0/10`. Do not forward the port on the router.
- **VM side:** install Tailscale (`curl -fsSL https://tailscale.com/install.sh | sudo sh`, then `sudo tailscale up --accept-dns=false`). Containers reach the tailnet through the VM's routing, so no extra Docker setup is needed.
- Set `IPASEN_PROXY_URL=http://<home Tailscale IP>:3128` in the `.env` that `deploy.sh` uploads (a repo-root `.env` overwrites the one on the VM).

Check from the VM: `curl -x http://<home Tailscale IP>:3128 https://ifconfig.me` should print the home IP, and `curl -x ... -o /dev/null -w '%{http_code}' https://seneca.juntadeandalucia.es/` should print an HTTP status (e.g. 307).

</details>

<details>
<summary><b>Storage</b></summary>

| Path | Contents | Kept |
|---|---|---|
| `data/musup.db` | Settings, chats, events | forever |
| `data/messages/` | Raw messages (NDJSON) | 24 h after summary, 7 d otherwise |
| `data/summaries/` | Digest journal | 36 h |
| `data/prompts/` | Custom prompt | forever |
| `data/auth/` | WhatsApp session | until logout |

</details>

## Credits

Original idea and GCP implementation by **[Andrii Artemenko](https://github.com/ArtemenkoAndrii)** — [collector](https://github.com/ArtemenkoAndrii/musup-collector) · [firestore-pump](https://github.com/ArtemenkoAndrii/musup-firestore-pump) · [processor](https://github.com/ArtemenkoAndrii/musup-processor).

**Maintainers:** [Oleksandr Nogai](https://github.com/onogai) · [Vlad](https://github.com/Mergoth)
