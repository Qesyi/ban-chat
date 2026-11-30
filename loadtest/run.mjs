#!/usr/bin/env node
// Load test for BorakApaNi?!  Usage (from the repo root, with the prod stack running):
//   node loadtest/run.mjs                       -> ramps 50,100,200,400 people against http://localhost
//   node loadtest/run.mjs --steps 25,50 --hold 20
//   node loadtest/run.mjs --base https://ban.ameeraqasyah.dev --local-db=false   (see docs/LOADTEST.md)
//
// ELI5: we hire N pretend people. Each one walks in with a ticket we print ourselves (a signed
// login token), sits in a room of --room-size people, and says one line every --every seconds.
// Every line carries a timestamp, so every listener can compute "how long did this take to reach
// me?". We keep adding people until the answers get slow or messages go missing.
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import WebSocket from "ws";

// ---------- settings ----------
// Accepts both "--steps=10,20" and "--steps 10,20".
const args = {};
{
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith("--")) continue;
    const [k, inline] = argv[i].slice(2).split("=");
    if (inline !== undefined) args[k] = inline;
    else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith("--")) args[k] = argv[++i];
    else args[k] = "true";
  }
}
const BASE = args.base ?? "http://localhost";
const STEPS = (args.steps ?? "50,100,200,400").split(",").map(Number);
if (STEPS.some((n) => !Number.isInteger(n) || n < 1)) throw new Error("--steps must be like 10,20,50");
const ROOM_SIZE = Number(args["room-size"] ?? 10);
const EVERY_S = Number(args.every ?? 8); // one message per person per this many seconds
const HOLD_S = Number(args.hold ?? 30); // how long each step keeps talking
const MAX_P95_MS = Number(args["max-p95"] ?? 1000);
const ENV_FILE = args.env ?? ".env.prod";
const COMPOSE = ["compose", "-f", "docker-compose.prod.yml", "--env-file", ENV_FILE];
const RUN = randomBytes(2).toString("hex");

// ---------- secrets (never printed) ----------
function readEnvFile(path) {
  const out = {};
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^['"]|['"]$/g, "");
  }
  return out;
}
const env = readEnvFile(ENV_FILE);
if (!env.JWT_SECRET) throw new Error(`JWT_SECRET missing in ${ENV_FILE}`);
const DB_USER = env.POSTGRES_USER || "chat";
const DB_NAME = env.POSTGRES_DB || "chat";

// A login token signed the same way the server does it (HS256). Only possible because WE hold
// the secret: this is a test of OUR throw-away stack, never of someone else's server.
const b64 = (x) => Buffer.from(x).toString("base64url");
function mintToken(userId) {
  const now = Math.floor(Date.now() / 1000);
  const head = b64(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64(JSON.stringify({ sub: userId, jti: randomUUID(), iat: now, exp: now + 3600 }));
  const sig = createHmac("sha256", env.JWT_SECRET).update(`${head}.${body}`).digest("base64url");
  return `${head}.${body}.${sig}`;
}

// ---------- database (through the postgres container; its port is not published) ----------
function sql(statement) {
  return execFileSync(
    "docker",
    [...COMPOSE, "exec", "-T", "postgres", "psql", "-U", DB_USER, "-d", DB_NAME, "-v", "ON_ERROR_STOP=1", "-q"],
    { input: statement, maxBuffer: 64 * 1024 * 1024 },
  ).toString();
}
const cleanup = () =>
  sql(`delete from users where email like '%@loadtest.invalid'; delete from rooms where name like 'loadtest\\_%';`);

function seed(total) {
  const people = [];
  const roomIds = [];
  for (let i = 0; i < total; i++) {
    const room = Math.floor(i / ROOM_SIZE);
    if (!roomIds[room]) roomIds[room] = randomUUID();
    people.push({ i, id: randomUUID(), room: roomIds[room], roomIdx: room });
  }
  const q = (s) => `'${s}'`;
  const statements = [
    "begin;",
    `insert into users (id, username, email, password_hash) values ${people
      .map((p) => `(${q(p.id)}, ${q(`lt_${RUN}_${p.i}`)}, ${q(`lt${RUN}_${p.i}@loadtest.invalid`)}, 'x')`)
      .join(",")};`,
    `insert into rooms (id, type, name) values ${roomIds.map((r, k) => `(${q(r)}, 'group', ${q(`loadtest_${RUN}_${k}`)})`).join(",")};`,
    `insert into room_members (room_id, user_id) values ${people.map((p) => `(${q(p.room)}, ${q(p.id)})`).join(",")};`,
    "commit;",
  ];
  sql(statements.join("\n"));
  return people;
}

// ---------- measuring ----------
const pct = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] : NaN);
const fmt = (n) => (Number.isFinite(n) ? n.toFixed(0) : "-");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Runs in the background (execFile, NOT execFileSync): a synchronous call would freeze this whole
// script for ~2 s while `docker stats` thinks, and every message arriving meanwhile would be
// measured as 2 s late. (That was a real bug in the first version.)
function dockerStats() {
  return new Promise((resolve) => {
    execFile(
      "docker",
      ["stats", "--no-stream", "--format", "{{.Name}}  cpu {{.CPUPerc}}  mem {{.MemUsage}}"],
      { timeout: 20000 },
      (err, out) =>
        resolve(
          err
            ? "(docker stats unavailable)"
            : out.split(/\r?\n/).filter((l) => /^ban-/.test(l)).join("\n      "),
        ),
    );
  });
}

async function runStep(n, people) {
  const wsBase = BASE.replace(/^http/, "ws");
  const origin = new URL(BASE).origin;
  const crew = people.slice(0, n);
  const roomJoined = new Map(); // room id -> how many are in it right now
  const fan = []; // ms until OTHER people got a message
  const ack = []; // ms until the sender got its own copy back
  const errors = {};
  let sent = 0, expected = 0, got = 0, joined = 0, connectFail = 0, dropped = 0, ending = false;
  const sockets = [];
  const timers = [];

  // Hire everyone, a few per tick (a stampede of 400 at the same millisecond is not "realistic").
  for (const p of crew) {
    const ws = new WebSocket(`${wsBase}/ws`, { headers: { cookie: `token=${mintToken(p.id)}`, origin } });
    sockets.push(ws);
    p.ws = ws;
    ws.on("unexpected-response", (_req, res) => {
      connectFail++;
      errors[`http_${res.statusCode}`] = (errors[`http_${res.statusCode}`] ?? 0) + 1;
    });
    ws.on("error", () => {});
    ws.on("close", () => {
      if (!ending && p.joined) dropped++;
    });
    ws.on("message", (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.type === "welcome") ws.send(JSON.stringify({ type: "join", roomId: p.room }));
      else if (m.type === "joined") {
        p.joined = true;
        joined++;
        roomJoined.set(p.room, (roomJoined.get(p.room) ?? 0) + 1);
      } else if (m.type === "message" && typeof m.message?.content === "string" && m.message.content.startsWith("LT|")) {
        const [, ts, who] = m.message.content.split("|");
        const ms = performance.now() - Number(ts);
        if (Number(who) === p.i) ack.push(ms);
        else {
          fan.push(ms);
          got++;
        }
      } else if (m.type === "error") errors[m.code] = (errors[m.code] ?? 0) + 1;
    });
    await sleep(8);
  }

  // Wait until everybody is seated (or give up after 30 s).
  const deadline = Date.now() + 30000;
  while (joined + connectFail < n && Date.now() < deadline) await sleep(100);

  // Everybody talks, each on their own jittered rhythm.
  let seq = 0;
  const t0 = performance.now();
  for (const p of crew) {
    if (!p.joined) continue;
    const say = () => {
      if (ending || p.ws.readyState !== WebSocket.OPEN) return;
      sent++;
      expected += (roomJoined.get(p.room) ?? 1) - 1;
      p.ws.send(JSON.stringify({ type: "send", roomId: p.room, content: `LT|${performance.now()}|${p.i}|${seq++}` }));
    };
    timers.push(
      setTimeout(() => {
        say();
        timers.push(setInterval(say, EVERY_S * 1000 * (0.9 + Math.random() * 0.2)));
      }, Math.random() * EVERY_S * 1000),
    );
  }
  await sleep((HOLD_S * 1000) / 2);
  const statsPromise = dockerStats(); // sampled in the background while people keep talking
  await sleep((HOLD_S * 1000) / 2);
  const stats = await statsPromise;
  ending = true;
  timers.forEach((t) => (clearTimeout(t), clearInterval(t)));
  await sleep(3000); // let the last messages arrive
  const seconds = (performance.now() - t0) / 1000;
  sockets.forEach((s) => s.terminate());
  await sleep(1500);

  fan.sort((a, b) => a - b);
  ack.sort((a, b) => a - b);
  const loss = expected ? (100 * (expected - got)) / expected : 0;
  const row = {
    people: n,
    seated: joined,
    connectFail,
    dropped,
    msgPerSec: +(sent / seconds).toFixed(1),
    deliveriesPerSec: +(got / seconds).toFixed(0),
    loss: +loss.toFixed(2),
    p50: pct(fan, 50), p95: pct(fan, 95), p99: pct(fan, 99), max: fan[fan.length - 1],
    ackP95: pct(ack, 95),
    errors,
  };
  const ok = joined === n && connectFail === 0 && dropped === 0 && loss < 1 && row.p95 < MAX_P95_MS;
  console.log(
    `\n[${ok ? "PASS" : "FAIL"}] ${n} people | seated ${joined} | failed connects ${connectFail} | dropped ${dropped}\n` +
      `      ${row.msgPerSec} msg/s sent, ${row.deliveriesPerSec} deliveries/s, loss ${row.loss}%\n` +
      `      delivery latency ms: p50 ${fmt(row.p50)}  p95 ${fmt(row.p95)}  p99 ${fmt(row.p99)}  max ${fmt(row.max)}   (sender's own echo p95 ${fmt(row.ackP95)})\n` +
      (Object.keys(errors).length ? `      server errors: ${JSON.stringify(errors)}\n` : "") +
      `      ${stats}`,
  );
  return { ok, row };
}

// ---------- main ----------
async function main() {
  console.log(`Load test against ${BASE}: steps ${STEPS.join(", ")}, rooms of ${ROOM_SIZE}, one message per person every ~${EVERY_S}s, ${HOLD_S}s per step, run ${RUN}`);
  cleanup(); // leftovers from a crashed earlier run
  const total = Math.max(...STEPS);
  const people = seed(total);
  console.log(`Seeded ${total} test people in ${Math.ceil(total / ROOM_SIZE)} rooms.`);
  let lastGood = null;
  try {
    for (const n of STEPS) {
      const { ok, row } = await runStep(n, people);
      if (!ok) break;
      lastGood = row;
    }
  } finally {
    cleanup();
    console.log("\nCleaned up all test people, rooms and messages.");
  }
  console.log(
    lastGood
      ? `\nRESULT: held ${lastGood.people} people at p95 ${fmt(lastGood.p95)} ms (p50 ${fmt(lastGood.p50)} ms), ${lastGood.msgPerSec} msg/s, loss ${lastGood.loss}%.`
      : "\nRESULT: the first step already failed. Look at the errors above.",
  );
}

process.on("SIGINT", () => {
  try {
    cleanup();
  } catch {}
  process.exit(130);
});
main().catch((err) => {
  console.error(err);
  try {
    cleanup();
  } catch {}
  process.exit(1);
});
