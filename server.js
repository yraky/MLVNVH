const os = require("os");
const path = require("path");
const express = require("express");
const QRCode = require("qrcode");
const http = require("http");
const { Server } = require("socket.io");

const QUESTIONS = require("./questions.js");

const PORT = process.env.PORT || 3000;

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, "public")));

app.get("/", (req, res) => res.redirect("/play"));
app.get("/host", (req, res) =>
  res.sendFile(path.join(__dirname, "public", "host.html"))
);
app.get("/play", (req, res) =>
  res.sendFile(path.join(__dirname, "public", "play.html"))
);

// Virtual/VPN/container adapters whose names commonly start with these
// should not be auto-selected as the LAN address participants connect to.
const DEPRIORITIZED_NAME_HINTS = [
  "vethernet", "virtualbox", "vmware", "docker", "wsl",
  "tailscale", "zerotier", "loopback", "hyper-v", "npcap",
];

function listIPv4Candidates() {
  const ifaces = os.networkInterfaces();
  const candidates = [];
  for (const name of Object.keys(ifaces)) {
    for (const iface of ifaces[name]) {
      if (iface.family === "IPv4" && !iface.internal) {
        const lower = name.toLowerCase();
        const deprioritized = DEPRIORITIZED_NAME_HINTS.some((h) =>
          lower.includes(h)
        );
        candidates.push({ name, address: iface.address, deprioritized });
      }
    }
  }
  // Prefer real adapters (Ethernet/Wi-Fi) over virtual ones
  candidates.sort((a, b) => Number(a.deprioritized) - Number(b.deprioritized));
  return candidates;
}

function getDefaultLanIp() {
  const candidates = listIPv4Candidates();
  return candidates.length > 0 ? candidates[0].address : "localhost";
}

const PUBLIC_URL = (process.env.PUBLIC_URL || "").replace(/\/+$/, "");

app.get("/network-info", (req, res) => {
  if (PUBLIC_URL) {
    res.json({
      port: PORT,
      public: true,
      candidates: [{ name: "Internet (public URL)", address: PUBLIC_URL, url: `${PUBLIC_URL}/play` }],
    });
    return;
  }
  const candidates = listIPv4Candidates();
  res.json({
    port: PORT,
    public: false,
    candidates: candidates.map((c) => ({
      name: c.name,
      address: c.address,
      url: `http://${c.address}:${PORT}/play`,
    })),
  });
});

app.get("/qr", async (req, res) => {
  try {
    let url;
    if (PUBLIC_URL) {
      url = `${PUBLIC_URL}/play`;
    } else {
      const ip = (req.query.ip || getDefaultLanIp()).toString();
      url = `http://${ip}:${PORT}/play`;
    }
    const dataUrl = await QRCode.toDataURL(url, { width: 480, margin: 2 });
    res.json({ url, dataUrl });
  } catch (err) {
    res.status(500).json({ error: "qr_generation_failed" });
  }
});

// ---------------- Quiz state ----------------
const state = {
  phase: "lobby", // lobby | question | reveal | end
  currentIndex: -1,
  questionStartAt: null,
  revealTimer: null,
  players: new Map(), // socketId -> {id, nickname, score, answeredThisQ, history: []}
};

const SCORED_TOTAL = QUESTIONS.filter((q) => !q.practice).length;

function publicQuestion(q) {
  // displayIndex counts only scored questions (practice questions show no number)
  const displayIndex = QUESTIONS.slice(0, state.currentIndex).filter(
    (x) => !x.practice
  ).length;
  return {
    index: displayIndex,
    total: SCORED_TOTAL,
    practice: Boolean(q.practice),
    id: q.id,
    image: q.image,
    prompt: q.prompt,
    hint: q.hint,
    choices: q.choices,
    timeLimitSec: q.timeLimitSec,
  };
}

function leaderboard(limit = 10) {
  return [...state.players.values()]
    .map((p) => ({ nickname: p.nickname, score: p.score }))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

function playerList() {
  return [...state.players.values()].map((p) => ({
    id: p.id,
    nickname: p.nickname,
    score: p.score,
    answered: p.answeredThisQ,
  }));
}

function broadcastPlayers() {
  io.to("host-room").emit("players-update", playerList());
}

function startQuestion(index) {
  if (index < 0 || index >= QUESTIONS.length) return;
  clearTimeout(state.revealTimer);
  state.currentIndex = index;
  state.phase = "question";
  state.questionStartAt = Date.now();
  for (const p of state.players.values()) {
    p.answeredThisQ = false;
  }
  const q = QUESTIONS[index];
  io.emit("question", publicQuestion(q));
  broadcastPlayers();

  state.revealTimer = setTimeout(() => {
    revealCurrent();
  }, q.timeLimitSec * 1000 + 300);
}

function answerCounts(q) {
  const counts = new Array(q.choices.length).fill(0);
  for (const p of state.players.values()) {
    const entry = p.history.find((h) => h.qIndex === state.currentIndex);
    if (entry && entry.choiceIndex >= 0 && entry.choiceIndex < counts.length) {
      counts[entry.choiceIndex] += 1;
    }
  }
  return counts;
}

function revealCurrent() {
  if (state.phase !== "question") return;
  clearTimeout(state.revealTimer);
  state.phase = "reveal";
  const q = QUESTIONS[state.currentIndex];
  const displayIndex = QUESTIONS.slice(0, state.currentIndex).filter(
    (x) => !x.practice
  ).length;

  io.emit("reveal", {
    index: displayIndex,
    practice: Boolean(q.practice),
    choices: q.choices,
    answerIndex: q.answerIndex,
    counts: answerCounts(q),
    leaderboard: leaderboard(10),
  });
  broadcastPlayers();
}

function maybeAutoReveal() {
  if (state.phase !== "question") return;
  if (state.players.size === 0) return;
  const allAnswered = [...state.players.values()].every(
    (p) => p.answeredThisQ
  );
  if (allAnswered) revealCurrent();
}

io.on("connection", (socket) => {
  socket.on("host-join", () => {
    socket.join("host-room");
    socket.emit("state-sync", {
      phase: state.phase,
      currentIndex: state.currentIndex,
      total: QUESTIONS.length,
      players: playerList(),
      leaderboard: leaderboard(10),
    });
  });

  socket.on("player-join", (nickname) => {
    const clean = (nickname || "").toString().trim().slice(0, 12) || "참가자";
    state.players.set(socket.id, {
      id: socket.id,
      nickname: clean,
      score: 0,
      answeredThisQ: false,
      history: [],
    });
    socket.emit("joined", { id: socket.id, nickname: clean });
    broadcastPlayers();

    // If a question is already running, let the late joiner see waiting state
    if (state.phase === "question") {
      socket.emit("question", publicQuestion(QUESTIONS[state.currentIndex]));
    }
  });

  socket.on("submit-answer", ({ choiceIndex }) => {
    const p = state.players.get(socket.id);
    if (!p) return;
    if (state.phase !== "question") return;
    if (p.answeredThisQ) return;

    const q = QUESTIONS[state.currentIndex];
    const now = Date.now();
    const elapsedMs = now - state.questionStartAt;
    const timeLimitMs = q.timeLimitSec * 1000;
    const correct = Number(choiceIndex) === q.answerIndex;

    let gained = 0;
    if (correct && !q.practice) {
      const remainingFrac = Math.max(0, 1 - elapsedMs / timeLimitMs);
      gained = Math.round(300 + 700 * remainingFrac);
    }

    p.answeredThisQ = true;
    p.score += gained;
    p.history.push({
      qIndex: state.currentIndex,
      choiceIndex,
      correct,
      gained,
      elapsedMs,
    });

    socket.emit("answer-ack", { correct, gained, totalScore: p.score });
    broadcastPlayers();
    maybeAutoReveal();
  });

  socket.on("host-start-question", (index) => {
    startQuestion(index);
  });

  socket.on("host-reveal-now", () => {
    revealCurrent();
  });

  socket.on("host-next", () => {
    const next = state.currentIndex + 1;
    if (next >= QUESTIONS.length) {
      state.phase = "end";
      io.emit("quiz-end", { leaderboard: leaderboard(10) });
    } else {
      startQuestion(next);
    }
  });

  socket.on("host-reset", () => {
    clearTimeout(state.revealTimer);
    state.phase = "lobby";
    state.currentIndex = -1;
    state.questionStartAt = null;
    for (const p of state.players.values()) {
      p.score = 0;
      p.answeredThisQ = false;
      p.history = [];
    }
    io.emit("quiz-reset");
    broadcastPlayers();
  });

  socket.on("disconnect", () => {
    if (state.players.has(socket.id)) {
      state.players.delete(socket.id);
      broadcastPlayers();
    }
  });
});

server.listen(PORT, () => {
  console.log(`Quiz server running: http://localhost:${PORT}`);
  for (const c of listIPv4Candidates()) {
    console.log(`  Candidate player URL [${c.name}]: http://${c.address}:${PORT}/play`);
  }
  console.log(`Host console: http://localhost:${PORT}/host`);
});
