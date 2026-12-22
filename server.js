const express = require("express");
const http = require("http");
const path = require("path");
const cors = require("cors");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { Pool } = require("pg");
const { Server } = require("socket.io");
const { OAuth2Client } = require("google-auth-library");
const multer = require("multer");
const fs = require("fs");

const app = express();
const server = http.createServer(app);

const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || "change-this-secret";
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID;

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL
    ? { rejectUnauthorized: false }
    : false
});

const googleClient = new OAuth2Client(GOOGLE_CLIENT_ID);

app.use(cors());
app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, "public")));

const io = new Server(server, {
  cors: { origin: "*" }
});

const uploadDir = process.env.UPLOAD_DIR || "/tmp/uploads";
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

app.use("/uploads", express.static(uploadDir));

const storage = multer.diskStorage({
  destination: uploadDir,
  filename: (req, file, cb) => {
    cb(null, Date.now() + "-" + file.originalname.replace(/[^a-zA-Z0-9._-]/g, "_"));
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 50 * 1024 * 1024 }
});

async function initDatabase() {
  await pool.query(`CREATE TABLE IF NOT EXISTS video_duels (
  id SERIAL PRIMARY KEY,
  challenger_id INTEGER REFERENCES users(id),
  opponent_id INTEGER REFERENCES users(id),
  challenger_video TEXT,
  opponent_video TEXT,
  status TEXT DEFAULT 'waiting',
  expires_at TIMESTAMP,
  created_at TIMESTAMP DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS video_duel_votes (
  id SERIAL PRIMARY KEY,
  duel_id INTEGER REFERENCES video_duels(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  choice INTEGER NOT NULL,
  UNIQUE(duel_id, user_id)
);
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password TEXT,
      avatar TEXT,
      created_at TIMESTAMP DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS posts (
      id SERIAL PRIMARY KEY,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      content TEXT,
      media_url TEXT,
      media_type TEXT,
      created_at TIMESTAMP DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS likes (
      id SERIAL PRIMARY KEY,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      post_id INTEGER REFERENCES posts(id) ON DELETE CASCADE,
      UNIQUE(user_id, post_id)
    );

    CREATE TABLE IF NOT EXISTS comments (
      id SERIAL PRIMARY KEY,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      post_id INTEGER REFERENCES posts(id) ON DELETE CASCADE,
      content TEXT NOT NULL,
      created_at TIMESTAMP DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS messages (
      id SERIAL PRIMARY KEY,
      sender_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      receiver_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      content TEXT NOT NULL,
      created_at TIMESTAMP DEFAULT NOW()
    );
  `);

  console.log("Database ready");
}
function authenticate(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ")
    ? header.slice(7)
    : "";

  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    res.status(401).json({
      error: "Autentificare necesară"
    });
  }
}
// CREDENTIALE VIDEO TURNIX
app.get("/api/turn-credentials", authenticate, async (req, res) => {
  try {
    if (!process.env.TURNIX_API_TOKEN) {
      return res.status(503).json({
        error: "Tokenul Turnix nu este configurat."
      });
    }

    const clientIp = String(
      req.headers["x-forwarded-for"] || req.ip
    ).split(",")[0].trim();

    const response = await fetch(
      "https://turnix.io/api/v1/credentials/ice",
      {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${process.env.TURNIX_API_TOKEN}`,
          "Content-Type": "application/json",
          "X-TURN-CLIENT-IP": clientIp
        },
        body: JSON.stringify({ ttl: 3600 })
      }
    );

    if (!response.ok) {
      console.error("Eroare Turnix:", response.status);
      return res.status(502).json({
        error: "Nu s-au putut obține serverele video."
      });
    }

    const data = await response.json();

    res.json({
      iceServers: data.iceServers,
      expiresAt: data.expiresAt
    });

  } catch (error) {
    console.error("Eroare conexiune Turnix:", error);
    res.status(500).json({
      error: "Eroare la conectarea serverului video."
    });
  }
});
app.post("/api/duels", authenticate, upload.single("video"), async (req, res) => {
  try {
    const opponentId = Number(req.body.opponentId);

    if (!opponentId || opponentId === Number(req.user.id) || !req.file) {
      return res.status(400).json({error:"Alege un adversar și încarcă videoclipul."});
    }

    const opponent = await pool.query("SELECT id FROM users WHERE id=$1", [opponentId]);
    if (!opponent.rowCount) {
      return res.status(404).json({error:"Adversarul nu există."});
    }

    const result = await pool.query(
      `INSERT INTO video_duels(challenger_id,opponent_id,challenger_video)
       VALUES($1,$2,$3) RETURNING id`,
      [req.user.id, opponentId, "/uploads/" + req.file.filename]
    );

    res.json({message:"Provocare trimisă!", duelId:result.rows[0].id});
  } catch(e) {
    console.error(e);
    res.status(500).json({error:"Nu s-a putut crea duelul."});
  }
});

app.post("/api/duels/:id/submit", authenticate, upload.single("video"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({error:"Încarcă un videoclip."});

    const result = await pool.query(
      `UPDATE video_duels
       SET opponent_video=$1, status='active',
           expires_at=NOW() + INTERVAL '2 minutes'
       WHERE id=$2 AND opponent_id=$3 AND status='waiting'
       RETURNING id`,
      ["/uploads/" + req.file.filename, req.params.id, req.user.id]
    );

    if (!result.rowCount) return res.status(404).json({error:"Duelul nu există sau nu este pentru contul tău."});

    res.json({message:"Duelul a început! Aveți 2 minute de vot."});
  } catch(e) {
    console.error(e);
    res.status(500).json({error:"Nu s-a putut trimite videoclipul."});
  }
});
app.get("/api/health", (req, res) => {
  res.json({ status: "online", app: "Social_Treaba_Mea" });
});

app.post("/api/register", async (req, res) => {
  try {
    const { name, email, password } = req.body;
    if (!name || !email || !password || password.length < 8) {
      return res.status(400).json({ error: "Date invalide. Parola trebuie să aibă minimum 8 caractere." });
    }

    const hash = await bcrypt.hash(password, 12);
    const result = await pool.query(
      "INSERT INTO users(name,email,password) VALUES($1,$2,$3) RETURNING id,name,email",
      [name, email.toLowerCase(), hash]
    );

    const user = result.rows[0];
    const token = jwt.sign({ id: user.id, email: user.email }, JWT_SECRET);
    res.json({ user, token });
  } catch (e) {
    res.status(400).json({ error: "Contul există deja sau datele sunt invalide." });
  }
});

app.post("/api/login", async (req, res) => {
  try {
    const { email, password } = req.body;
    const result = await pool.query(
      "SELECT * FROM users WHERE email=$1",
      [email.toLowerCase()]
    );

    const user = result.rows[0];
    if (!user || !user.password || !(await bcrypt.compare(password, user.password))) {
      return res.status(401).json({ error: "Email sau parolă incorectă" });
    }

    const token = jwt.sign({ id: user.id, email: user.email }, JWT_SECRET);
    res.json({
      user: { id: user.id, name: user.name, email: user.email },
      token
    });
  } catch {
    res.status(500).json({ error: "Eroare server" });
  }
});

app.post("/api/google-login", async (req, res) => {
  try {
    const ticket = await googleClient.verifyIdToken({
      idToken: req.body.credential,
      audience: GOOGLE_CLIENT_ID
    });

    const payload = ticket.getPayload();
    const result = await pool.query(
      `INSERT INTO users(name,email,avatar)
       VALUES($1,$2,$3)
       ON CONFLICT(email) DO UPDATE SET
       name=EXCLUDED.name, avatar=EXCLUDED.avatar
       RETURNING id,name,email,avatar`,
      [payload.name, payload.email.toLowerCase(), payload.picture]
    );

    const user = result.rows[0];
    const token = jwt.sign({ id: user.id, email: user.email }, JWT_SECRET);
    res.json({ user, token });
  } catch {
    res.status(401).json({ error: "Autentificare Google eșuată" });
  }
});

app.get("/api/me", authenticate, async (req, res) => {
  const result = await pool.query(
    "SELECT id,name,email,avatar FROM users WHERE id=$1",
    [req.user.id]
  );
  res.json(result.rows[0] || null);
});

app.post("/api/posts", authenticate, upload.single("media"), async (req, res) => {
  try {
    const media = req.file ? "/uploads/" + req.file.filename : null;
    const type = req.file
      ? (req.file.mimetype.startsWith("video/") ? "video" : "image")
      : null;

    const result = await pool.query(
      `INSERT INTO posts(user_id,content,media_url,media_type)
       VALUES($1,$2,$3,$4) RETURNING *`,
      [req.user.id, req.body.content || "", media, type]
    );
    res.json(result.rows[0]);
  } catch {
    res.status(500).json({ error: "Postarea nu a putut fi publicată" });
  }
});

app.get("/api/posts", async (req, res) => {
  const result = await pool.query(`
    SELECT p.*, u.name, u.avatar,
    (SELECT COUNT(*) FROM likes l WHERE l.post_id=p.id) AS likes,
    (SELECT COUNT(*) FROM comments c WHERE c.post_id=p.id) AS comments
    FROM posts p
    JOIN users u ON u.id=p.user_id
    ORDER BY p.created_at DESC
  `);
  res.json(result.rows);
});

app.post("/api/posts/:id/like", authenticate, async (req, res) => {
  const result = await pool.query(
    `INSERT INTO likes(user_id,post_id)
     VALUES($1,$2)
     ON CONFLICT(user_id,post_id) DO NOTHING
     RETURNING id`,
    [req.user.id, req.params.id]
  );

  if (!result.rowCount) {
    await pool.query(
      "DELETE FROM likes WHERE user_id=$1 AND post_id=$2",
      [req.user.id, req.params.id]
    );
  }
  res.json({ liked: !!result.rowCount });
});

app.post("/api/posts/:id/comments", authenticate, async (req, res) => {
  const content = (req.body.content || "").trim();
  if (!content) return res.status(400).json({ error: "Comentariu gol" });

  const result = await pool.query(
    `INSERT INTO comments(user_id,post_id,content)
     VALUES($1,$2,$3) RETURNING *`,
    [req.user.id, req.params.id, content]
  );
  res.json(result.rows[0]);
});

app.get("/api/posts/:id/comments", async (req, res) => {
  const result = await pool.query(
    `SELECT c.*,u.name,u.avatar FROM comments c
     JOIN users u ON u.id=c.user_id
     WHERE c.post_id=$1 ORDER BY c.created_at ASC`,
    [req.params.id]
  );
  res.json(result.rows);
});


const onlineUsers = new Map();
const activeDuels = new Map();
const pendingDuelInvites = new Map();
// SISTEM LIVE CU INVITATI
const activeLives = new Map();
const liveViewers = new Map();
const pendingLiveRequests = new Map();
const pendingLiveInvitations = new Map();
function broadcastOnlineMembers() {
  const members = Array.from(onlineUsers.values()).map(user => ({
    userId: user.userId,
    name: user.name,
    avatar: user.avatar || "/default-avatar.png"
  }));

  io.emit("online-members", members);
}

io.on("connection", (socket) => {
// CERERI PENTRU LIVE
socket.on("live-request", (data) => {
  const hostId = Number(data.hostId);
  const guestId = Number(data.guestId);

  if (!hostId || !guestId) return;

  if (!pendingLiveRequests.has(hostId)) {
    pendingLiveRequests.set(hostId, new Map());
  }

  pendingLiveRequests.get(hostId).set(guestId, {
    guestId,
    guestName: data.guestName || "Utilizator"
  });

  io.to(`user-${hostId}`).emit("live-request-received", {
    guestId,
    guestName: data.guestName || "Utilizator"
  });
});
// HOSTUL ACCEPTA CEREREA
socket.on("live-accept", (data) => {
  const hostId = Number(data.hostId);
  const guestId = Number(data.guestId);

  const requests = pendingLiveRequests.get(hostId);
  if (!requests || !requests.has(guestId)) return;

  if (!activeLives.has(hostId)) {
    activeLives.set(hostId, new Set());
  }

  const guests = activeLives.get(hostId);

  if (guests.size >= 3) {
    socket.emit("live-error", "LIVE-ul permite maximum 3 invitați și gazda.");
    return;
  }

  guests.add(guestId);
  requests.delete(guestId);

  io.to(`user-${guestId}`).emit("live-accepted", { hostId });
  io.to(`user-${hostId}`).emit("live-guest-accepted", { guestId });
});

// INVITATUL ESTE PREGATIT VIDEO
socket.on("live-guest-ready", (data) => {
  if (!data || !data.hostId) return;

  const hostId = Number(data.hostId);
  const guestId = String(socket.data.userId);

  const guests = activeLives.get(hostId);
  if (!guests || !guests.has(guestId)) return;

  io.to("user-" + hostId).emit("live-guest-ready", {
    hostId,
    guestId
  });
});

// HOSTUL REFUZA CEREREA
socket.on("live-refuse", (data) => {
  const hostId = Number(data.hostId);
  const guestId = Number(data.guestId);

  const requests = pendingLiveRequests.get(hostId);
  if (!requests || !requests.has(guestId)) return;

  requests.delete(guestId);

  io.to(`user-${guestId}`).emit("live-refused", { hostId });
});
  // CERERE DE INVITATIE LA LIVE
socket.on("live-invite-request", (data) => {
  const hostId = Number(data.hostId);
  const guestId = Number(data.guestId);

  if (!hostId || !guestId) return;

  if (!pendingLiveInvitations.has(hostId)) {
    pendingLiveInvitations.set(hostId, new Map());
  }

  pendingLiveInvitations.get(hostId).set(guestId, {
    guestId,
    guestName: data.guestName || "Utilizator"
  });

  io.to(`user-${hostId}`).emit("live-invitation-request", {
    guestId,
    guestName: data.guestName || "Utilizator"
  });
});
  // ACCEPTA INVITATIA
socket.on("live-invitation-accept", (data) => {
  const hostId = Number(data.hostId);
  const guestId = Number(data.guestId);

  const requests = pendingLiveInvitations.get(hostId);
  if (!requests || !requests.has(guestId)) return;

  requests.delete(guestId);

  io.to(`user-${guestId}`).emit("live-invitation-accepted", {
    hostId
  });
});

// REFUZA INVITATIA
socket.on("live-invitation-refuse", (data) => {
  const hostId = Number(data.hostId);
  const guestId = Number(data.guestId);

  const requests = pendingLiveInvitations.get(hostId);
  if (!requests || !requests.has(guestId)) return;

  requests.delete(guestId);

  io.to(`user-${guestId}`).emit("live-invitation-refused", {
    hostId
  });
});
  // PORNIRE LIVE
socket.on("live-start", () => {
const hostId=Number(socket.data.userId);
  if (!hostId) return;

  activeLives.set(hostId, new Set());
liveViewers.set(hostId, new Map());
  io.emit("live-started",{hostId,hostName:onlineUsers.get(String(hostId))?.name||"Utilizator"});
});
// SPECTATORI LIVE
socket.on("live-watch", async data => {
  const hostId = Number(data.hostId);
  const viewerId = String(socket.data.userId);

  if (!hostId || !viewerId || hostId === Number(viewerId)) return;
  if (!activeLives.has(hostId)) return;

  if (!liveViewers.has(hostId)) {
    liveViewers.set(hostId, new Map());
  }

  const result = await pool.query(
    "SELECT id, name FROM users WHERE id=$1",
    [viewerId]
  );

  if (!result.rows.length) return;

  liveViewers.get(hostId).set(viewerId, {
    userId: viewerId,
    name: result.rows[0].name
  });
socket.to("user-" + hostId).emit("live-viewer-joined", {
  viewerId,
  viewerName: result.rows[0].name
});
  io.emit("live-viewers-update", {
    hostId,
    viewers: Array.from(liveViewers.get(hostId).values())
  });
});

// CHAT COMUN LIVE
socket.on("live-chat-message", async data => {
  try {
    const hostId = Number(data.hostId);
    const senderId = String(socket.data.userId);
    const content = String(data.content || "").trim();

    if (!hostId || !senderId || !content) return;
    if (content.length > 500) return;
    if (!activeLives.has(hostId)) return;

    const isHost = Number(senderId) === hostId;
    const viewers = liveViewers.get(hostId);

    if (!isHost && !viewers?.has(senderId)) return;

    const result = await pool.query(
      "SELECT name FROM users WHERE id=$1",
      [senderId]
    );

    if (!result.rows.length) return;

    const message = {
      hostId,
      senderId,
      senderName: result.rows[0].name,
      content,
      createdAt: new Date().toISOString()
    };

    const recipients = new Set([String(hostId)]);

    if (viewers) {
      viewers.forEach(viewer => {
        recipients.add(String(viewer.userId));
      });
    }

    recipients.forEach(userId => {
      io.to("user-" + userId).emit(
        "live-chat-message",
        message
      );
    });

  } catch (error) {
    console.error("Eroare chat LIVE:", error);
  }
});

// IEȘIRE SPECTATOR LIVE
socket.on("live-unwatch", data => {
  const hostId = Number(data.hostId);
  const viewerId = String(socket.data.userId);

  if (!liveViewers.has(hostId)) return;

  liveViewers.get(hostId).delete(viewerId);

  io.emit("live-viewers-update", {
    hostId,
    viewers: Array.from(liveViewers.get(hostId).values())
  });
});
// LISTA LIVE-URILOR ACTIVE
socket.on("live-list-request", async () => {
  const lives = [];

  for (const [hostId, guests] of activeLives.entries()) {
    const hostResult = await pool.query(
      "SELECT id, name FROM users WHERE id=$1",
      [hostId]
    );

    if (!hostResult.rows.length) continue;

    const members = [{
      userId: hostId,
      name: hostResult.rows[0].name
    }];

    for (const guestId of guests) {
      const guestResult = await pool.query(
        "SELECT id, name FROM users WHERE id=$1",
        [guestId]
      );

      if (guestResult.rows.length) {
        members.push({
          userId: guestId,
          name: guestResult.rows[0].name
        });
      }
    }

    const viewers = liveViewers.get(hostId) || new Map();

    lives.push({
      hostId,
      hostName: hostResult.rows[0].name,
      members,
      viewers: Array.from(viewers.values())
    });
  }

  socket.emit("live-list-update", lives);
});
// OPRIRE LIVE
socket.on("live-stop", () => {
  const hostId=Number(socket.data.userId);
  if (!hostId) return;

  activeLives.delete(hostId);
  liveViewers.delete(hostId);

io.emit("live-viewers-update", {
  hostId,
  viewers: []
});
  pendingLiveRequests.delete(hostId);
  pendingLiveInvitations.delete(hostId);

  io.emit("live-stopped", { hostId });
});
  
  // CONECTARE MEMBRU
  socket.on("join-user", async (userId) => {
    if (!userId) return;

    try {
      const result = await pool.query(
        "SELECT id, name, avatar FROM users WHERE id=$1",
        [userId]
      );

      if (!result.rows.length) return;

      const member = result.rows[0];
      const id = String(member.id);

      socket.data.userId = id;
      socket.join("user-" + id);

      let user = onlineUsers.get(id);

      if (!user) {
        user = {
          userId: id,
          name: member.name,
          avatar: member.avatar,
          sockets: new Set()
        };
      }

      user.sockets.add(socket.id);
      onlineUsers.set(id, user);

      broadcastOnlineMembers();

    } catch (error) {
      console.error("Eroare membri online:", error);
    }
  });

// SEMNALIZARE VIDEO LIVE
socket.on("live-signal", data => {
  if (!data || !data.hostId || !data.targetId || !data.signal) return;

  const hostId = Number(data.hostId);
  const targetId = String(data.targetId);
  const senderId = String(socket.data.userId);

  if (!hostId || !targetId || !senderId) return;

  const guests = activeLives.get(hostId);
  const viewers = liveViewers.get(hostId);

  if (!guests) return;

  const senderIsHost = senderId === String(hostId);
  const senderIsGuest = guests.has(senderId);
  const senderIsViewer = viewers && viewers.has(senderId);

  const targetIsHost = targetId === String(hostId);
  const targetIsGuest = guests.has(targetId);
  const targetIsViewer = viewers && viewers.has(targetId);

  // GAZDA ȘI INVITAȚII SE POT CONECTA ÎNTRE EI
  if (senderIsHost || senderIsGuest) {
    if (!targetIsHost && !targetIsGuest && !targetIsViewer) return;
    if (senderId === targetId) return;
  }
  // SPECTATORUL SE CONECTEAZĂ DOAR LA GAZDĂ
  else if (senderIsViewer) {
    if (!targetIsHost) return;
  } else {
    return;
  }

  io.to("user-" + targetId).emit("live-signal", {
    hostId,
    senderId,
    signal: data.signal
  });
});

  // MESAJE PRIVATE
  socket.on("private-message", (data) => {
    if (!data || !data.receiverId || !data.content) return;

    io.to("user-" + data.receiverId).emit("private-message", {
      senderId: socket.data.userId,
      content: data.content
    });
  });

  // APEL VIDEO - SEMNALIZARE
socket.on("call-user", (data) => {
  if (!data || !data.receiverId || !data.offer) return;

  const senderId = String(socket.data.userId);
  const receiverId = String(data.receiverId);

  if (!senderId || senderId === receiverId) return;

  io.to("user-" + receiverId).emit("incoming-call", {
    senderId,
    offer: data.offer
  });
});

socket.on("call-signal", (data) => {
  if (!data || !data.receiverId || !data.signal) return;

  const senderId = String(socket.data.userId);
  const receiverId = String(data.receiverId);

  if (!senderId || senderId === receiverId) return;

  io.to("user-" + receiverId).emit("call-signal", {
    senderId,
    signal: data.signal
  });
});

socket.on("end-call", (data) => {
  if (!data || !data.receiverId) return;

  const receiverId = String(data.receiverId);

  io.to("user-" + receiverId).emit("end-call", {
    senderId: String(socket.data.userId)
  });
});

  // INVITATIE LA DUEL
  socket.on("duel-invite", (data) => {
    const senderId = socket.data.userId;

    if (!senderId || !data || !data.receiverId) return;

    const receiverId = String(data.receiverId);

    if (senderId === receiverId) return;
    if (!onlineUsers.has(receiverId)) return;

    const inviteId = "invite-" + Date.now() + "-" + senderId;

    pendingDuelInvites.set(inviteId, {
      senderId,
      receiverId,
      createdAt: Date.now()
    });

    io.to("user-" + receiverId).emit("duel-invitation", {
      inviteId,
      senderId
    });
  });

  // ACCEPTARE DUEL
  socket.on("duel-accept", (data) => {
    if (!data || !data.inviteId) return;

    const invite = pendingDuelInvites.get(data.inviteId);
    const userId = socket.data.userId;

    if (!invite || userId !== invite.receiverId) return;

    pendingDuelInvites.delete(data.inviteId);

    const player1 = onlineUsers.get(invite.senderId);
    const player2 = onlineUsers.get(invite.receiverId);

    if (!player1 || !player2) return;

    const duelId = "duel-" + Date.now();

    const duel = {
      id: duelId,
      player1: {
        userId: invite.senderId,
        name: player1.name
      },
      player2: {
        userId: invite.receiverId,
        name: player2.name
      },
      viewers: [],
      scores: {},
      emojis: [],
      startedAt: Date.now(),
      duration: 120000
    };

    activeDuels.set(duelId, duel);

    io.in("user-" + invite.senderId).socketsJoin(duelId);
    io.in("user-" + invite.receiverId).socketsJoin(duelId);

    io.emit("duel-list-update", Array.from(activeDuels.values()));

    io.to("user-" + invite.senderId).emit("duel-started", duel);
    io.to("user-" + invite.receiverId).emit("duel-started", duel);

    setTimeout(() => {
      const activeDuel = activeDuels.get(duelId);
      if (!activeDuel) return;

      activeDuels.delete(duelId);

      io.to(duelId).emit("duel-finished", activeDuel);
      io.emit("duel-list-update", Array.from(activeDuels.values()));

    }, 120000);
  });

  // REFUZARE INVITATIE
  socket.on("duel-refuse", (data) => {
    if (!data || !data.inviteId) return;

    const invite = pendingDuelInvites.get(data.inviteId);
    const userId = socket.data.userId;

    if (!invite || userId !== invite.receiverId) return;

    pendingDuelInvites.delete(data.inviteId);

    io.to("user-" + invite.senderId).emit("duel-refused", {
      receiverId: userId
    });
  });

  // LISTA DUELURI
  socket.on("duel-list-request", () => {
    socket.emit(
      "duel-list-update",
      Array.from(activeDuels.values())
    );
  });

  // INTRARE SPECTATOR IN DUEL
  socket.on("duel-join", (data) => {
    if (!data || !data.duelId || !socket.data.userId) return;

    const duel = activeDuels.get(data.duelId);
    if (!duel) return;

    const userId = socket.data.userId;

    const isPlayer =
      duel.player1.userId === userId ||
      duel.player2.userId === userId;

    socket.join(data.duelId);

    if (!isPlayer && !duel.viewers.includes(userId)) {
      duel.viewers.push(userId);
    }

    io.to(data.duelId).emit(
      "duel-viewers-update",
      duel.viewers
    );
  });

  // EMOJI DUEL
  socket.on("duel-emoji", (data) => {
    if (!data || !data.duelId || !data.emoji) return;

    const duel = activeDuels.get(data.duelId);
    if (!duel || !socket.rooms.has(data.duelId)) return;

    if (!["❤️", "😂", "🔥", "👏", "😍", "👍"].includes(data.emoji)) return;

    const reaction = {
      userId: socket.data.userId,
      emoji: data.emoji
    };

    duel.emojis.push(reaction);

    io.to(data.duelId).emit("duel-new-emoji", reaction);
  });

  // INCHIDERE DUEL
  socket.on("duel-end", (data) => {
    if (!data || !data.duelId) return;

    const duel = activeDuels.get(data.duelId);
    if (!duel) return;

    const userId = socket.data.userId;

    const isPlayer =
      duel.player1.userId === userId ||
      duel.player2.userId === userId;

    if (!isPlayer) return;

    activeDuels.delete(data.duelId);

    io.to(data.duelId).emit("duel-finished", duel);
    io.emit("duel-list-update", Array.from(activeDuels.values()));
  });

  // DECONECTARE
socket.on("disconnect", () => {

    for (const [userId, user] of onlineUsers) {
      user.sockets.delete(socket.id);

      if (user.sockets.size === 0) {
        onlineUsers.delete(userId);

        // Elimină utilizatorul din toate LIVE-urile urmărite
        for (const [hostId, viewers] of liveViewers) {
          if (viewers.delete(String(userId))) {
            io.emit("live-viewers-update", {
              hostId,
              viewers: Array.from(viewers.values())
            });
          }
        }
      }
    }

    for (const duel of activeDuels.values()) {
      duel.viewers = duel.viewers.filter(
        id => id !== socket.data.userId
      );
    }

    broadcastOnlineMembers();
  });

});

// EDITARE POSTARE - doar autorul poate modifica
app.patch("/api/posts/:id", authenticate, async (req, res) => {
  try {
    const content = String(req.body.content || "").trim();

    if (!content) {
      return res.status(400).json({ error: "Textul nu poate fi gol." });
    }

    const result = await pool.query(
      "UPDATE posts SET content = $1 WHERE id = $2 AND user_id = $3 RETURNING *",
      [content, req.params.id, req.user.id]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({ error: "Postarea nu există sau nu îți aparține." });
    }

    res.json({ success: true, post: result.rows[0] });
  } catch (error) {
    console.error("Eroare editare postare:", error);
    res.status(500).json({ error: "Nu s-a putut modifica postarea." });
  }
});

// ȘTERGERE POSTARE - doar autorul poate șterge
app.delete("/api/posts/:id", authenticate, async (req, res) => {
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const post = await client.query(
      "SELECT media_url FROM posts WHERE id = $1 AND user_id = $2",
      [req.params.id, req.user.id]
    );

    if (post.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Postarea nu există sau nu îți aparține." });
    }

    await client.query("DELETE FROM comments WHERE post_id = $1", [req.params.id]);
    await client.query("DELETE FROM likes WHERE post_id = $1", [req.params.id]);
    await client.query("DELETE FROM posts WHERE id = $1 AND user_id = $2", [
      req.params.id,
      req.user.id
    ]);

    await client.query("COMMIT");

    const mediaUrl = post.rows[0].media_url;

    if (mediaUrl && mediaUrl.startsWith("/uploads/")) {
      const fs = require("fs");
      const filePath = path.join(uploadDir, path.basename(mediaUrl));

      fs.promises.unlink(filePath).catch(error => {
        if (error.code !== "ENOENT") {
          console.error("Eroare ștergere fișier:", error);
        }
      });
    }

    res.json({ success: true });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Eroare ștergere postare:", error);
    res.status(500).json({ error: "Nu s-a putut șterge postarea." });
  } finally {
    client.release();
  }
});

app.get("*", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

const startServer = () => server.listen(PORT, "0.0.0.0", () => {
  console.log("Social_Treaba_Mea online on port " + PORT);
});

initDatabase()
  .then(startServer)
  .catch(err => {
    console.error("Database startup error:", err);
    console.error("Starting the server anyway; the database must be reachable for the app to work.");
    startServer();
  });
app.post("/api/me/avatar", authenticate, async (req, res) => {
  try {
    const avatar = req.body.avatar;

    if (
      typeof avatar !== "string" ||
      !/^data:image\/(jpeg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(avatar)
    ) {
      return res.status(400).json({ error: "Alege o fotografie validă." });
    }

    if (avatar.length > 8 * 1024 * 1024) {
      return res.status(413).json({ error: "Fotografia este prea mare." });
    }

    const result = await pool.query(
      "UPDATE users SET avatar=$1 WHERE id=$2 RETURNING id,name,email,avatar",
      [avatar, req.user.id]
    );

    if (!result.rowCount) {
      return res.status(404).json({ error: "Utilizator negăsit." });
    }

    res.json({ user: result.rows[0] });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Nu s-a putut salva fotografia." });
  }
});
