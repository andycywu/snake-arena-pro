
import 'dotenv/config';
import path from 'path';
import fs from 'fs';
import express from 'express';
import httpPkg from 'http';
import { Server } from 'socket.io';
import { fileURLToPath } from 'url';
import { createClient } from '@supabase/supabase-js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const server = httpPkg.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

const PORT = process.env.PORT || 3000;
app.use(express.static(path.join(__dirname, 'public')));

/** ================= Leaderboard (KV with optional Supabase) ================= */
const supabaseUrl = process.env.SUPABASE_URL || '';
const supabaseKey = process.env.SUPABASE_ANON_KEY || '';
const supabaseTable = process.env.SUPABASE_TABLE || 'snake_leaderboard';
const supabase = (supabaseUrl && supabaseKey) ? createClient(supabaseUrl, supabaseKey) : null;

const localKVPath = path.join(__dirname, "leaderboard.json");
let localKV = [];
try { localKV = JSON.parse(fs.readFileSync(localKVPath, 'utf-8')); } catch { localKV = []; }

async function addScore(entry) {
  // entry: { name, score, wins, ts }
  if (supabase) {
    try {
      await supabase.from(supabaseTable).insert(entry);
    } catch (e) {
      console.error("Supabase insert error:", e.message);
    }
  } else {
    localKV.push(entry);
    fs.writeFileSync(localKVPath, JSON.stringify(localKV.slice(-500), null, 2));
  }
}

async function topScores(limit=20) {
  if (supabase) {
    const { data, error } = await supabase
      .from(supabaseTable)
      .select('*')
      .order('score', { ascending: false })
      .limit(limit);
    if (error) {
      console.error("Supabase select error:", error.message);
      return [];
    }
    return data || [];
  } else {
    return localKV.sort((a,b)=>b.score-a.score).slice(0, limit);
  }
}

app.get('/api/leaderboard', async (req, res) => {
  res.json(await topScores(30));
});

/** ================= Game: constants & helpers ================= */
const GRID = 30;
const TICK_MS = 100;
const MIN_TICK_MS = 60;
const LEVEL_FOOD_TARGET = 4; // foods per level
const SPEEDUP_MS = 5; // reduce tick ms per level
const OBSTACLES_PER_LEVEL = 1;
const MAX_OBSTACLES = 200;
const MAX_PLAYERS_PER_ROOM = 4;
const INPUT_RATE_LIMIT_MS = 30; // prevent turn-spam
const ROOM_IDLE_CLEANUP_MS = 60 * 60 * 1000;

const LOBBY = { // public matching lobby
  waiting: new Set(), // socketIds waiting for seat
  rooms: new Map(), // code -> room
};

function now() { return Date.now(); }

function genCode() {
  const a = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let s = "";
  for (let i=0;i<4;i++) s += a[Math.floor(Math.random()*a.length)];
  return s;
}

function initialSpawn(idx) {
  const m=3, p=[
    {x:m,y:m,dir:{x:1,y:0}},
    {x:GRID-m-1,y:GRID-m-1,dir:{x:-1,y:0}},
    {x:GRID-m-1,y:m,dir:{x:-1,y:0}},
    {x:m,y:GRID-m-1,dir:{x:1,y:0}},
  ][idx%4];
  return { body:[{x:p.x,y:p.y},{x:p.x-p.dir.x,y:p.y-p.dir.y}], dir:p.dir };
}

function randomFood(snakes, obstacles=[]) {
  while (true) {
    const c = { x: Math.floor(Math.random()*GRID), y: Math.floor(Math.random()*GRID) };
    let occ = false;
    for (const body of snakes.values()) {
      if (body.some(seg=>seg.x===c.x&&seg.y===c.y)) { occ=true; break; }
    }
    if (!occ && obstacles.some(o=>o.x===c.x && o.y===c.y)) occ = true;
    if (!occ) return c;
  }
}

function isObstacleAt(r, cell) {
  return r.obstacles.some(o => o.x === cell.x && o.y === cell.y);
}

function placeObstacle(r) {
  if (r.obstacles.length >= MAX_OBSTACLES) return;
  const c = randomFood(r.snakes, r.obstacles);
  r.obstacles.push(c);
}

function clampDir(newDir, curDir) {
  if (!curDir) return newDir;
  if (newDir.x === -curDir.x && newDir.y === -curDir.y) return curDir; // no 180 reverse
  return newDir;
}

function newRoom(code) {
  return {
    code,
    createdAt: now(),
    hostId: null,
    mode: 'versus', // 'versus' | 'solo'
    players: new Map(), // socketId -> { name, lastInputAt, seq, score, wins }
    spectators: new Set(), // socketIds
    snakes: new Map(), // socketId -> [{x,y}...]
    dirs: new Map(), // socketId -> {x,y}
    pendingInputs: new Map(), // socketId -> [ {seq, dir} ]
    alive: new Set(),
    food: null,
    obstacles: [], // {x,y}[]
    level: 1,
    foods: 0,
    tickMs: TICK_MS,
    playing: false,
    interval: null,
    chat: [], // last 50 messages
    snapshotVersion: 0,
  };
}

function roomSummary(r) {
  return {
    code: r.code,
    players: Array.from(r.players.entries()).map(([id,p])=>({id, name:p.name, score:p.score||0, wins:p.wins||0})),
    spectators: Array.from(r.spectators),
    playing: r.playing,
  };
}

function broadcastLobby() {
  const rooms = Array.from(LOBBY.rooms.values()).map(roomSummary);
  io.emit("lobbyList", { rooms });
}

/** ================= Matchmaking ================= */
function seatPlayer(socket, preferredCode=null) {
  // if preferredCode exists and has seat, join; else pick a room with seat; else create
  if (preferredCode && LOBBY.rooms.has(preferredCode)) {
    const r = LOBBY.rooms.get(preferredCode);
    if (r.players.size < MAX_PLAYERS_PER_ROOM && !r.playing) {
      joinRoom(socket, r.code); return;
    }
  }
  for (const r of LOBBY.rooms.values()) {
    if (r.players.size < MAX_PLAYERS_PER_ROOM && !r.playing) {
      joinRoom(socket, r.code); return;
    }
  }
  const code = genCode();
  const r = newRoom(code);
  LOBBY.rooms.set(code, r);
  r.hostId = socket.id;
  joinRoom(socket, code);
}

function joinRoom(socket, code, asSpectator=false) {
  const r = LOBBY.rooms.get(code);
  if (!r) return socket.emit("errorMsg", "找不到房間");
  socket.join(code);
  socket.data.code = code;

  if (!asSpectator && r.players.size < MAX_PLAYERS_PER_ROOM && !r.playing) {
    r.players.set(socket.id, { name: socket.data.name || "Player", lastInputAt: 0, seq: 0, score: 0, wins: 0 });
  } else {
    r.spectators.add(socket.id);
  }

  if (!r.hostId || !r.players.has(r.hostId)) r.hostId = socket.id;
  emitRoom(r);
  broadcastLobby();
}

function leaveRoom(socket) {
  const code = socket.data.code;
  if (!code) return;
  const r = LOBBY.rooms.get(code);
  if (!r) return;

  r.players.delete(socket.id);
  r.snakes.delete(socket.id);
  r.dirs.delete(socket.id);
  r.pendingInputs.delete(socket.id);
  r.alive.delete(socket.id);
  r.spectators.delete(socket.id);
  socket.leave(code);
  socket.data.code = null;

  if (r.hostId === socket.id) {
    r.hostId = r.players.size ? Array.from(r.players.keys())[0] : null;
  }

  if (r.players.size === 0 && r.spectators.size === 0) {
    if (r.interval) clearInterval(r.interval);
    LOBBY.rooms.delete(code);
  } else {
    if (r.playing && r.alive.size <= 1) finishRound(r);
    emitRoom(r);
  }
  broadcastLobby();
}

/** ================= Chat ================= */
function pushChat(r, name, text) {
  const msg = { t: now(), name: (name||"Player").slice(0,18), text: (text||"").slice(0,140) };
  r.chat.push(msg);
  if (r.chat.length > 50) r.chat.shift();
}

/** ================= Game Loop ================= */
function startRound(r) {
  if (r.playing) return;
  if (r.players.size < 2 && r.mode !== 'solo') return;
  r.playing = true;
  r.alive = new Set(Array.from(r.players.keys()));
  r.snakes = new Map();
  r.dirs = new Map();
  r.pendingInputs = new Map();
  r.level = 1;
  r.foods = 0;
  r.tickMs = TICK_MS;
  r.obstacles = [];
  r.snapshotVersion = 0;

  let i=0;
  for (const [sid, p] of r.players.entries()) {
    const init = initialSpawn(i++);
    r.snakes.set(sid, init.body);
    r.dirs.set(sid, init.dir);
    r.pendingInputs.set(sid, []);
  }
  r.food = randomFood(r.snakes, r.obstacles);

  if (r.interval) clearInterval(r.interval);
  r.interval = setInterval(()=>tick(r), r.tickMs);
  io.to(r.code).emit("roundStarted");
  emitRoom(r);
}

function finishRound(r, winnerId=null) {
  r.playing = false;
  if (r.interval) clearInterval(r.interval);
  r.interval = null;
  let winnerName = null;
  if (winnerId && r.players.get(winnerId)) {
    winnerName = r.players.get(winnerId).name;
    const p = r.players.get(winnerId);
    if (r.mode !== 'solo') {
      p.wins = (p.wins||0)+1;
      p.score = (p.score||0)+10;
    }
    addScore({ name: p.name, score: p.score||0, wins: p.wins||0, ts: new Date().toISOString() });
  } else if (r.mode === 'solo') {
    const onlyId = Array.from(r.players.keys())[0];
    if (onlyId && r.players.get(onlyId)) {
      const p = r.players.get(onlyId);
      addScore({ name: p.name, score: p.score||0, wins: p.wins||0, ts: new Date().toISOString() });
    }
  }
  io.to(r.code).emit("roundFinished", { winnerId, winnerName, players: roomSummary(r).players });
  emitRoom(r);
}

function applyInputs(r) {
  // apply queued inputs with sequence numbers to dirs
  for (const [sid, queue] of r.pendingInputs.entries()) {
    if (!r.alive.has(sid)) continue;
    if (queue.length === 0) continue;
    const cur = r.dirs.get(sid);
    // process only the last input this tick
    const { seq, dir } = queue.pop();
    r.players.get(sid).seq = seq; // ack
    r.dirs.set(sid, clampDir(dir, cur));
    queue.length = 0;
  }
}

function tick(r) {
  if (!r.playing) return;
  applyInputs(r);

  const nextBodies = new Map();
  const deaths = [];
  let eaterSid = null;

  for (const sid of r.alive) {
    const body = r.snakes.get(sid);
    const dir = r.dirs.get(sid);
    const head = body[0];
    const next = { x: head.x + dir.x, y: head.y + dir.y };
    // wall
    if (next.x < 0 || next.y < 0 || next.x >= GRID || next.y >= GRID) { deaths.push(sid); continue; }
    // obstacle
    if (isObstacleAt(r, next)) { deaths.push(sid); continue; }
    const newBody = [next, ...body];
    let ate = (next.x === r.food.x && next.y === r.food.y);
    if (ate) eaterSid = sid;
    if (!ate) newBody.pop();
    nextBodies.set(sid, newBody);
  }

  // collisions
  function collide(cell, skipSid) {
    for (const [sid, body] of nextBodies.entries()) {
      const start = (sid === skipSid) ? 1 : 0;
      for (let i=start;i<body.length;i++) {
        if (body[i].x===cell.x && body[i].y===cell.y) return true;
      }
    }
    return false;
  }

  for (const sid of Array.from(r.alive)) {
    if (!nextBodies.has(sid)) continue;
    const head = nextBodies.get(sid)[0];
    if (collide(head, sid)) deaths.push(sid);
  }

  for (const sid of deaths) r.alive.delete(sid);
  for (const [sid, body] of nextBodies.entries()) {
    if (r.alive.has(sid)) r.snakes.set(sid, body);
  }
  // food
  let eaten = false;
  for (const [sid, body] of nextBodies.entries()) {
    if (!r.alive.has(sid)) continue;
    const head = body[0];
    if (head.x===r.food.x && head.y===r.food.y) { eaten = true; break; }
  }
  if (eaten) {
    if (eaterSid && r.players.get(eaterSid)) {
      const p = r.players.get(eaterSid);
      p.score = (p.score||0) + 1;
    }
    r.foods = (r.foods||0) + 1;
    if (r.foods >= LEVEL_FOOD_TARGET) {
      r.level = (r.level||1) + 1;
      r.foods = 0;
      for (let i=0;i<OBSTACLES_PER_LEVEL;i++) placeObstacle(r);
      const newMs = Math.max(MIN_TICK_MS, r.tickMs - SPEEDUP_MS);
      if (newMs !== r.tickMs) {
        r.tickMs = newMs;
        if (r.interval) { clearInterval(r.interval); r.interval = setInterval(()=>tick(r), r.tickMs); }
      }
    }
    r.food = randomFood(r.snakes, r.obstacles);
  }

  // end?
  if (r.alive.size <= 1) {
    const winnerId = r.alive.size === 1 ? Array.from(r.alive)[0] : null;
    finishRound(r, winnerId); return;
  }

  r.snapshotVersion++;
  const snapshot = {
    v: r.snapshotVersion,
    grid: GRID,
    level: r.level,
    food: r.food,
    obstacles: r.obstacles,
    alive: Array.from(r.alive),
    snakes: Object.fromEntries(r.snakes.entries()),
    players: Object.fromEntries(Array.from(r.players.entries()).map(([id,p])=>[id, {name:p.name, score:p.score||0, wins:p.wins||0, ack:p.seq||0}])),
  };
  io.to(r.code).emit("snapshot", snapshot);
}

function emitRoom(r) {
  const payload = roomSummary(r);
  io.to(r.code).emit("room", payload);
}

/** ================= Sockets ================= */
io.on("connection", (socket) => {
  socket.data.name = `Player${String(Math.floor(Math.random()*90)+10)}`;
  socket.data.code = null;
  socket.data.lastInputAt = 0;

  socket.emit("connected", { name: socket.data.name });
  broadcastLobby();

  socket.on("setName", (name) => {
    socket.data.name = String(name || "").slice(0, 16) || socket.data.name;
    const code = socket.data.code;
    if (code && LOBBY.rooms.has(code)) {
      const r = LOBBY.rooms.get(code);
      if (r.players.has(socket.id)) {
        r.players.get(socket.id).name = socket.data.name;
        emitRoom(r);
      }
    }
  });

  socket.on("matchmake", ({ preferredCode }={}) => {
    seatPlayer(socket, preferredCode);
  });

  socket.on("joinCode", ({ code, spectator }) => {
    if (!code) return;
    const c = code.toUpperCase().trim();
    if (!LOBBY.rooms.has(c)) {
      LOBBY.rooms.set(c, newRoom(c));
    }
    joinRoom(socket, c, !!spectator);
  });

  socket.on("leave", () => leaveRoom(socket));

  socket.on("start", () => {
    const c = socket.data.code; if (!c) return;
    const r = LOBBY.rooms.get(c); if (!r) return;
    if (socket.id !== r.hostId) return socket.emit("errorMsg", "只有房主可以開始");
    if (r.players.size < 2 && r.mode !== 'solo') return socket.emit("errorMsg", "至少需要 2 名玩家");
    startRound(r);
  });
  socket.on("startSolo", () => {
    if (socket.data.code) leaveRoom(socket);
    const code = genCode();
    const r = newRoom(code);
    r.mode = 'solo';
    LOBBY.rooms.set(code, r);
    r.hostId = socket.id;
    joinRoom(socket, code);
    startRound(r);
  });

  socket.on("chat", (text) => {
    const c = socket.data.code; if (!c) return;
    const r = LOBBY.rooms.get(c); if (!r) return;
    pushChat(r, socket.data.name, text);
    io.to(c).emit("chatLog", r.chat);
  });

  socket.on("input", ({ seq, dir }) => {
    const c = socket.data.code; if (!c) return;
    const r = LOBBY.rooms.get(c); if (!r || !r.playing) return;
    if (!r.players.has(socket.id)) return; // spectators can't move
    // rate limit
    const p = r.players.get(socket.id);
    const nowMs = Date.now();
    if (p.lastInputAt && nowMs - p.lastInputAt < INPUT_RATE_LIMIT_MS) return;
    p.lastInputAt = nowMs;
    // queue input
    const q = r.pendingInputs.get(socket.id);
    if (q) q.push({ seq: Math.max(0, seq|0), dir });
  });

  socket.on("disconnect", () => {
    leaveRoom(socket);
  });
});

// periodic cleanup
setInterval(() => {
  const t = now();
  for (const [code, r] of LOBBY.rooms) {
    if (r.players.size===0 && r.spectators.size===0 && t - r.createdAt > ROOM_IDLE_CLEANUP_MS) {
      if (r.interval) clearInterval(r.interval);
      LOBBY.rooms.delete(code);
    }
  }
  broadcastLobby();
}, 30000);

server.listen(PORT, () => {
  console.log(`Snake Arena Pro running: http://localhost:${PORT}`);
});
