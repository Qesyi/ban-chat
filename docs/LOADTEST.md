# Load test

`loadtest/run.mjs` answers one question: **how many people can one small server chat with at the same time, and how fast does a message reach everyone?**

## How it works

1. It inserts N throw-away users and N/10 rooms (10 people each) straight into Postgres. Registering them through the app would, rightly, hit the auth rate limit.
2. It signs a login token for each (HS256, with the `JWT_SECRET` from `.env.prod`; the secret is never printed).
3. Every user opens a real WebSocket through Caddy, joins their room, and says one line about every 8 seconds (a typical chatty pace, not a flood).
4. Each line carries a timestamp. Everyone else in the room measures how long it took to arrive (p50 / p95 / p99). The script also counts lost messages, failed connections and dropped connections, and samples CPU/RAM of every container while people are talking.
5. It ramps up in steps and stops at the first step that fails (any failed/dropped connection, loss >= 1%, or p95 >= 1000 ms), then deletes everything it created.

## Run it

```powershell
docker compose -f docker-compose.prod.yml --env-file .env.prod up -d --build
node loadtest/run.mjs                      # 50, 100, 200, 400 people
node loadtest/run.mjs --steps 400,800,1600 # your own steps
node loadtest/run.mjs --hold 60 --every 5  # longer steps, chattier people
```

Options: `--steps`, `--room-size` (10), `--every` seconds per message (8), `--hold` seconds per step (30), `--max-p95` ms (1000), `--base` URL (default `http://localhost`), `--env` file (`.env.prod`).

It needs the production stack (it seeds through the `postgres` container). Only run it against a stack you own: it signs its own tokens.

## Result (local production stack, Docker Desktop on a Windows laptop)

| People online | Messages/s | Deliveries/s | Loss | p50 | p95 | p99 | Server CPU* | Server RAM |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 400 | 45.8 | 412 | 0% | 10 ms | 16 ms | 18 ms | 17% | 79 MB |
| 800 | 91.3 | 822 | 0% | 8 ms | 16 ms | 19 ms | 22% | 93 MB |
| 1,600 | 181.6 | 1,634 | 0% | 8 ms | 16 ms | 27 ms | 32% | 98 MB |

\* percent of one core, sampled once mid-step.

**Headline: 1,600 simultaneous WebSocket users on one small server, about 180 messages/s sent (about 1,600 deliveries/s), zero lost messages, p95 delivery time 16 ms.**

## Honest caveats

- **The load generator and the server shared one laptop**, so the real server has more headroom than shown. A rerun from a second machine against the deployed host is still to do.
- **We did not find the ceiling.** In a 2,400-person step only 1,988 people got seated within 30 s, with no refused or dropped connections and the server at 41% CPU. The same cap (1,988) appeared in a 3,200 step. The server (1,048,576 open files allowed) and Caddy (same) are not the limit, so it is somewhere on the Windows / Docker Desktop path between the script and the containers. Not claimed as a server limit.
- **Pace matters.** One message per person per 8 s models normal chatting. Rooms of 10 mean every message is delivered to 9 others. Huge rooms or bursts behave differently.
- **A bug in the first version of the script** measured a fake 2-second maximum: sampling `docker stats` froze the script itself. It is fixed (sampling is asynchronous); the numbers above are from the fixed version.
- Secret messages, replies, reactions, typing and presence were not part of the load; this measures plain group messages.
