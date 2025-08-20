
(() => {
  const $ = (s)=>document.querySelector(s);
  const $$ = (s)=>Array.from(document.querySelectorAll(s));
  const socket = io();
  let myName = "Player??";
  let code = null;
  let snapshotAck = 0;
  let grid = 30;
  let snakes = {};
  let food = {x:10,y:10};
  let alive = [];
  let players = {};
  let obstacles = [];
  let level = 1;
  let chatLog = [];
  let myId = null;

  // prediction state
  let mySeq = 0;
  let pendingInputs = []; // {seq, dir}

  // UI refs
  const nameInput = $("#nameInput");
  const saveNameBtn = $("#saveName");
  const matchBtn = $("#matchBtn");
  const soloBtn = $("#soloBtn");
  const joinCodeInput = $("#joinCode");
  const joinBtn = $("#joinBtn");
  const startBtn = $("#startBtn");
  const roomBox = $("#roomBox");
  const roomCodeSpan = $("#roomCode");
  const playersList = $("#players");
  const chatInput = $("#chatInput");
  const chatSend = $("#chatSend");
  const chatArea = $("#chatArea");
  const canvas = $("#canvas");
  const ctx = canvas.getContext("2d");
  const leaderboardList = $("#leaderboard");
  const lobbyRooms = $("#lobbyRooms");
  const levelSpan = $("#level");

  // helpers
  function showRoomUI(r) {
    roomBox.classList.remove("hidden");
    roomCodeSpan.textContent = r.code;
    playersList.innerHTML = "";
    (r.players||[]).forEach(p => {
      const li = document.createElement("li");
      li.textContent = `${p.name} (${p.score}|${p.wins})`;
      playersList.appendChild(li);
    });
  }

  function renderChat() {
    chatArea.innerHTML = chatLog.map(m=>`<div><b>${escapeHtml(m.name)}</b>: ${escapeHtml(m.text)}</div>`).join("");
    chatArea.scrollTop = chatArea.scrollHeight;
  }
  function escapeHtml(s) { return (s||"").replace(/[&<>"']/g, c=>({"&":"&amp;","<":"&lt;",
">":"&gt;","\"":"&quot;","'":"&#39;"}[c])); }

  function dirFromKey(code) {
    return {
      ArrowUp:{x:0,y:-1},KeyW:{x:0,y:-1},
      ArrowDown:{x:0,y:1},KeyS:{x:0,y:1},
      ArrowLeft:{x:-1,y:0},KeyA:{x:-1,y:0},
      ArrowRight:{x:1,y:0},KeyD:{x:1,y:0}
    }[code];
  }

  // send input with sequencing
  function sendDir(dir) {
    mySeq += 1;
    pendingInputs.push({ seq: mySeq, dir });
    socket.emit("input", { seq: mySeq, dir });
    // client-side predict immediately
    const body = snakes[myId];
    const curDir = lastDirCache || {x:1,y:0};
    const nd = clampDir(dir, curDir);
    lastDirCache = nd;
    predictMove(myId, nd);
    draw();
  }

  function clampDir(nd, cd) {
    if (!cd) return nd;
    if (nd.x === -cd.x && nd.y === -cd.y) return cd;
    return nd;
  }

  // simple prediction: move my snake locally one step
  function predictMove(id, dir) {
    if (!snakes[id]) return;
    const body = snakes[id].map(seg=>({x:seg.x,y:seg.y}));
    const head = body[0];
    const next = { x: head.x + dir.x, y: head.y + dir.y };
    body.unshift(next);
    // naive: don't pop (will be corrected by server), to reduce jitter pop last
    body.pop();
    snakes[id] = body;
  }

  let lastDirCache = null;
  window.addEventListener("keydown", (e)=>{
    const d = dirFromKey(e.code);
    if (!d) return;
    e.preventDefault();
    sendDir(d);
  });

  // touch controls
  $$(".ctrl").forEach(btn => {
    btn.addEventListener("click", ()=>{
      const d = dirFromKey(btn.dataset.key);
      if (d) sendDir(d);
    });
  });

  saveNameBtn.onclick = () => {
    myName = nameInput.value.trim() || myName;
    socket.emit("setName", myName);
  };
  matchBtn.onclick = () => socket.emit("matchmake", {});
  if (soloBtn) soloBtn.onclick = () => socket.emit("startSolo");
  joinBtn.onclick = () => socket.emit("joinCode", { code: joinCodeInput.value, spectator:false });
  startBtn.onclick = () => socket.emit("start");

  chatSend.onclick = () => {
    const t = chatInput.value.trim();
    if (!t) return;
    socket.emit("chat", t);
    chatInput.value = "";
  };

  socket.on("connect", () => { myId = socket.id; });
  socket.on("connected", (p) => {
    myName = p.name;
    nameInput.value = myName;
    fetch('/api/leaderboard').then(r=>r.json()).then(data=>{
      leaderboardList.innerHTML = data.map((e,i)=>`<li>#${i+1} ${escapeHtml(e.name)} — ${e.score} pts (${e.wins} wins)</li>`).join("");
    });
  });

  socket.on("lobbyList", ({ rooms }) => {
    lobbyRooms.innerHTML = rooms.map(r=>`<li>${r.code} — ${r.players.length}P ${r.playing?"(遊戲中)":""}</li>`).join("");
  });

  socket.on("room", (r) => {
    code = r.code;
    showRoomUI(r);
  });

  socket.on("chatLog", (log) => {
    chatLog = log;
    renderChat();
  });

  socket.on("roundStarted", () => {
    mySeq = 0;
    pendingInputs = [];
    lastDirCache = null;
  });

  socket.on("snapshot", (snap) => {
    grid = snap.grid;
    level = snap.level || 1;
    food = snap.food;
    obstacles = snap.obstacles || [];
    alive = snap.alive;
    players = snap.players;
    // server reconciliation
    snakes = snap.snakes;
    const ack = (players[myId] && players[myId].ack) || 0;
    snapshotAck = ack;
    // reapply inputs that server hasn't seen
    let i=0;
    while (i < pendingInputs.length && pendingInputs[i].seq <= ack) i++;
    const unapplied = pendingInputs.slice(i);
    // simple recompute: apply their directions step by step on my own snake
    let curDir = lastDirCache;
    unapplied.forEach(inp => {
      curDir = clampDir(inp.dir, curDir||{x:1,y:0});
      predictMove(myId, curDir);
    });
    draw();
  });

  socket.on("roundFinished", ({ winnerName, players: ps }) => {
    // refresh leaderboard
    fetch('/api/leaderboard').then(r=>r.json()).then(data=>{
      leaderboardList.innerHTML = data.map((e,i)=>`<li>#${i+1} ${escapeHtml(e.name)} — ${e.score} pts (${e.wins} wins)</li>`).join("");
    });
  });

  function draw() {
    const W=canvas.width, H=canvas.height;
    const cw=W/grid, ch=H/grid;
    if (levelSpan) levelSpan.textContent = String(level);
    // background
    ctx.fillStyle = "#0a0f1f"; ctx.fillRect(0,0,W,H);
    ctx.strokeStyle="#162750"; ctx.lineWidth=1;
    for (let i=0;i<=grid;i++) {
      ctx.beginPath(); ctx.moveTo(i*cw,0); ctx.lineTo(i*cw,H); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(0,i*ch); ctx.lineTo(W,i*ch); ctx.stroke();
    }
    // obstacles
    ctx.fillStyle="#7a8499";
    obstacles.forEach(o=>{
      ctx.fillRect(o.x*cw+2, o.y*ch+2, cw-4, ch-4);
    });
    // food
    ctx.fillStyle="#ffd166";
    ctx.fillRect(food.x*cw+2, food.y*ch+2, cw-4, ch-4);
    // snakes
    const palette=["#7c9cff","#5cd6a4","#ff9ad5","#f28f85","#b28dff","#8bd1ff"];
    let pidx=0;
    for (const [sid, body] of Object.entries(snakes)) {
      ctx.fillStyle = palette[pidx++ % palette.length];
      for (let i=0;i<body.length;i++) {
        const s=body[i];
        const r = i===0 ? 4 : 6;
        ctx.fillRect(s.x*cw+r/2, s.y*ch+r/2, cw-r, ch-r);
      }
    }
  }
})();
