import { DurableObject } from "cloudflare:workers";

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const TWO_HOURS_MS = 2 * 60 * 60 * 1000;

const MAPS = [
  { name: "Cyber Laser Core", arenaSize: 3200, barrierColor: "#ff2a75", barriers: [{ x: 900, y: 900, w: 180, h: 40 }, { x: 2100, y: 2100, w: 40, h: 180 }] },
  { name: "Emerald Grid", arenaSize: 3200, barrierColor: "#00ff9d", barriers: [{ x: 1450, y: 700, w: 300, h: 32 }, { x: 1450, y: 2450, w: 300, h: 32 }] },
  { name: "Solar Forge", arenaSize: 3200, barrierColor: "#ff9e00", barriers: [{ x: 750, y: 2150, w: 220, h: 36 }, { x: 2250, y: 950, w: 220, h: 36 }] },
  { name: "Frost Vault", arenaSize: 3200, barrierColor: "#00e5ff", barriers: [{ x: 1200, y: 1200, w: 120, h: 120 }, { x: 1880, y: 1880, w: 120, h: 120 }] },
  { name: "Open Neon", arenaSize: 3200, barrierColor: "#b829ff", barriers: [] }
];

const PUBLIC_STARTERS = [
  { id: "ca-east-1", location: "Canada (Toronto)", region: "Canada", lat: 43.65, lon: -79.38 },
  { id: "us-east-1", location: "US East (Virginia)", region: "US East", lat: 38.9, lon: -77.04 },
  { id: "us-west-1", location: "US West (California)", region: "US West", lat: 37.77, lon: -122.42 },
  { id: "eu-west-1", location: "Europe (London)", region: "Europe", lat: 51.5, lon: -0.12 }
];

function nowTimeStr() {
  return new Date().toTimeString().slice(0, 8);
}

function makeInviteCode(countryCode = "CA") {
  const cc = String(countryCode || "CA").replace(/[^A-Za-z]/g, "").toUpperCase().slice(0, 2) || "CA";
  const digits = String(Math.floor(100000 + Math.random() * 900000));
  return `${cc.toLowerCase()}${digits}`;
}

export class GameHub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
    this.profiles = {};
    this.bans = {};
    this.appeals = [];
    this.servers = {};
    this.nikoyOwner = null;
    this.mods = { taunts: true, noKill: false, noBoundary: false };

    this.ctx.blockConcurrencyWhile(async () => {
      this.profiles = (await this.ctx.storage.get("profiles")) || {};
      this.bans = (await this.ctx.storage.get("bans")) || {};
      this.appeals = (await this.ctx.storage.get("appeals")) || [];
      this.servers = (await this.ctx.storage.get("servers")) || {};
      this.nikoyOwner = (await this.ctx.storage.get("nikoyOwner")) || null;
      this.mods = { taunts: true, noKill: false, noBoundary: false, ...((await this.ctx.storage.get("mods")) || {}) };
      this.ensureDefaultServers();
    });
  }

  ensureDefaultServers() {
    const now = Date.now();
    for (const s of PUBLIC_STARTERS) {
      if (!this.servers[s.id]) {
        this.servers[s.id] = {
          id: s.id,
          inviteCode: s.id,
          isPrivate: false,
          privacyMode: "public",
          location: s.location,
          region: s.region,
          lat: s.lat,
          lon: s.lon,
          mapName: MAPS[0].name,
          humans: 0,
          maxHumans: 50,
          botCount: 10,
          roundMinutes: 10,
          createdAt: now,
          resetAt: now + TWO_HOURS_MS
        };
      }
    }
  }

  getActiveBan(username, ip, deviceCode) {
    const now = Date.now();
    const u = String(username || "").trim().toLowerCase();
    for (const [key, b] of Object.entries(this.bans)) {
      if (b.expiresAt && now >= b.expiresAt) {
        delete this.bans[key];
        continue;
      }
      const nameMatch = u && b.username && b.username.toLowerCase() === u;
      const ipMatch = ip && Array.isArray(b.ips) && b.ips.includes(ip);
      const devMatch = deviceCode && Array.isArray(b.devices) && b.devices.includes(deviceCode);
      if (nameMatch || ipMatch || devMatch) return b;
    }
    return null;
  }

  getLeaderboardList() {
    return Object.values(this.profiles)
      .filter((p) => p.name && p.name.toLowerCase() !== "nikoy")
      .map((p) => ({
        name: p.name,
        bestScore: Number(p.bestScore || 0),
        allTimeKills: Number(p.allTimeKills || 0),
        allTimeFood: Number(p.allTimeFood || 0),
        wins: Number(p.wins || 0),
        deviceType: p.deviceType || "Windows"
      }))
      .sort((a, b) => b.bestScore - a.bestScore || b.allTimeKills - a.allTimeKills)
      .slice(0, 50);
  }

  getServersList() {
    const now = Date.now();
    this.ensureDefaultServers();
    return Object.values(this.servers)
      .filter((s) => !s.isPrivate)
      .map((s) => ({
        ...s,
        resetInSeconds: Math.max(1, Math.round(((s.resetAt || now + TWO_HOURS_MS) - now) / 1000))
      }));
  }

  getAdminBanSummary() {
    return Object.values(this.bans).map((b) => ({
      username: b.username,
      reason: b.reason || "Rule violation",
      ipCount: (b.ips || []).length,
      deviceCount: (b.devices || []).length,
      expiresAt: b.expiresAt
    }));
  }

  async persist() {
    await this.ctx.storage.put({
      profiles: this.profiles,
      bans: this.bans,
      appeals: this.appeals,
      servers: this.servers,
      nikoyOwner: this.nikoyOwner,
      mods: this.mods
    });
  }

  async fetch(request) {
    const url = new URL(request.url);
    const body = request.method === "POST" ? await request.json().catch(() => ({})) : {};
    const clientIp = request.headers.get("CF-Connecting-IP") || request.headers.get("X-Forwarded-For") || body.ip || "0.0.0.0";

    if (url.pathname === "/hub/init") {
      let pid = body.profileId;
      let acc = pid && this.profiles[pid] ? this.profiles[pid] : null;
      if (!acc && body.transferCode) {
        acc = Object.values(this.profiles).find((p) => p.transferCode === String(body.transferCode).toUpperCase());
      }
      if (!acc) {
        pid = "prof_" + Math.random().toString(36).slice(2, 10);
        acc = {
          profileId: pid,
          transferCode: body.transferCode || Math.random().toString(36).slice(2, 14).toUpperCase(),
          nickname: "",
          deviceType: body.deviceLabel || "Windows",
          bestScore: 0,
          totalKills: 0,
          allTimeKills: 0,
          foodCollected: 0,
          allTimeFood: 0,
          roundWins: 0,
          wins: 0,
          friends: [],
          ips: [clientIp]
        };
        this.profiles[pid] = acc;
        await this.persist();
      }
      return Response.json({
        account: acc,
        region: "Canada",
        servers: this.getServersList(),
        leaderboard: this.getLeaderboardList(),
        maps: MAPS,
        mods: this.mods
      });
    }

    if (url.pathname === "/hub/commit-name") {
      const nick = String(body.nickname || "").trim();
      const pid = body.profileId;
      const devCode = String(body.transferCode || "").toUpperCase();
      if (pid && this.profiles[pid]) {
        this.profiles[pid].ips = Array.from(new Set([...(this.profiles[pid].ips || []), clientIp]));
      }
      if (nick.toLowerCase() === "nikoy") {
        if (!this.nikoyOwner) {
          this.nikoyOwner = { ip: clientIp, deviceCode: devCode, profileId: pid };
          await this.persist();
        }
        const authorized =
          this.nikoyOwner.profileId === pid ||
          this.nikoyOwner.ip === clientIp ||
          (devCode && this.nikoyOwner.deviceCode === devCode);
        if (authorized) {
          if (pid && this.profiles[pid]) {
            this.profiles[pid].nickname = "Nikoy";
            await this.persist();
          }
          return Response.json({
            nikoyUnlocked: true,
            bans: this.getAdminBanSummary(),
            appeals: this.appeals,
            mods: this.mods
          });
        }
        return Response.json({ nikoyUnlocked: false, notice: "This @Nikoy account is already locked to its owner." });
      }
      if (pid && this.profiles[pid]) {
        this.profiles[pid].nickname = nick;
        await this.persist();
      }
      return Response.json({ nikoyUnlocked: false, notice: `Saved nickname "${nick}".` });
    }

    if (url.pathname === "/hub/check-join") {
      const ban = this.getActiveBan(body.nickname, clientIp, body.transferCode);
      if (ban) return Response.json({ banned: ban });
      return Response.json({ ok: true, mods: this.mods });
    }

    if (url.pathname === "/hub/create-server") {
      const isPrivate = body.visibility === "private";
      const inviteCode = makeInviteCode(body.countryCode || "CA");
      const roomId = isPrivate ? `priv-${inviteCode}` : `pub-${inviteCode}`;
      const now = Date.now();
      const srv = {
        id: roomId,
        inviteCode,
        isPrivate,
        privacyMode: body.privacyMode || "code_friends_party",
        location: `${body.countryCode || "CA"} Custom`,
        region: body.countryCode || "CA",
        lat: 43.65,
        lon: -79.38,
        mapName: MAPS[0].name,
        humans: 0,
        maxHumans: Math.max(2, Math.min(50, Number(body.maxPlayers) || 50)),
        botCount: Math.max(0, Math.min(10, Number(body.botCount) ?? 10)),
        roundMinutes: Math.max(1, Math.min(30, Number(body.roundMinutes) || 10)),
        createdAt: now,
        resetAt: now + TWO_HOURS_MS
      };
      this.servers[roomId] = srv;
      await this.persist();
      return Response.json({ server: srv, servers: this.getServersList() });
    }

    if (url.pathname === "/hub/resolve-code") {
      const code = String(body.code || "").trim().toLowerCase();
      const found = Object.values(this.servers).find((s) => String(s.inviteCode || "").toLowerCase() === code);
      return Response.json({ server: found || null });
    }

    if (url.pathname === "/hub/sync-profile") {
      const pid = body.profileId;
      if (pid && this.profiles[pid]) {
        const p = this.profiles[pid];
        if (body.nickname) p.nickname = body.nickname;
        if (body.deviceType) p.deviceType = body.deviceType;
        if (body.transferCode) p.transferCode = body.transferCode;
        if (Array.isArray(body.friends)) p.friends = body.friends;
        await this.persist();
      }
      return Response.json({ ok: true });
    }

    if (url.pathname === "/hub/record-stats") {
      if (body.isPrivateRoom) return Response.json({ ok: true });
      const pid = body.profileId;
      const nick = String(body.nickname || "").trim();
      let acc = pid && this.profiles[pid] ? this.profiles[pid] : null;
      if (!acc && nick) {
        acc = Object.values(this.profiles).find((p) => (p.nickname || "").toLowerCase() === nick.toLowerCase());
      }
      if (acc) {
        acc.name = nick || acc.nickname || acc.name;
        acc.nickname = acc.name;
        acc.bestScore = Math.max(Number(acc.bestScore || 0), Number(body.score || 0));
        acc.totalKills = Number(acc.totalKills || 0) + Number(body.killsDelta || 0);
        acc.allTimeKills = acc.totalKills;
        acc.foodCollected = Number(acc.foodCollected || 0) + Number(body.foodDelta || 0);
        acc.allTimeFood = acc.foodCollected;
        acc.roundWins = Number(acc.roundWins || 0) + Number(body.winsDelta || 0);
        acc.wins = acc.roundWins;
        await this.persist();
      }
      return Response.json({ ok: true });
    }

    if (url.pathname === "/hub/ban") {
      const target = String(body.target || "").trim();
      if (!target) return Response.json({ ok: false });
      const key = target.toLowerCase();
      const matchedProfile = Object.values(this.profiles).find((p) => (p.nickname || p.name || "").toLowerCase() === key);
      const now = Date.now();
      this.bans[key] = {
        username: target,
        reason: body.reason || "Banned by @Nikoy",
        ips: body.banIp !== false ? (matchedProfile?.ips || []) : [],
        devices: body.banDevice !== false && matchedProfile?.transferCode ? [matchedProfile.transferCode] : [],
        bannedAt: now,
        expiresAt: now + THIRTY_DAYS_MS
      };
      await this.persist();
      return Response.json({ bans: this.getAdminBanSummary(), appeals: this.appeals });
    }

    if (url.pathname === "/hub/unban") {
      delete this.bans[String(body.target || "").trim().toLowerCase()];
      await this.persist();
      return Response.json({ bans: this.getAdminBanSummary(), appeals: this.appeals });
    }

    if (url.pathname === "/hub/set-mod") {
      if (body.mod in this.mods) {
        this.mods[body.mod] = Boolean(body.value);
        await this.persist();
      }
      return Response.json({ mods: this.mods });
    }

    if (url.pathname === "/hub/submit-appeal") {
      const username = String(body.username || "").trim();
      const existingBan = this.getActiveBan(username, clientIp, body.transferCode);
      const now = Date.now();
      const ap = {
        id: "APP-" + Math.random().toString(36).slice(2, 7).toUpperCase(),
        username,
        message: String(body.message || "").trim(),
        banReason: existingBan?.reason || "Account ban",
        status: "Pending",
        reply: "",
        createdAt: now,
        expiresAt: existingBan?.expiresAt || now + THIRTY_DAYS_MS
      };
      this.appeals.unshift(ap);
      await this.persist();
      return Response.json({ appeal: ap, appeals: this.appeals });
    }

    if (url.pathname === "/hub/reply-appeal") {
      const ap = this.appeals.find((a) => a.id === body.appealId);
      if (ap) {
        if (typeof body.reply === "string") ap.reply = body.reply;
        if (body.approveUnbanAndRecover) {
          ap.status = "Approved (Unbanned & Stats Recovered)";
          delete this.bans[String(ap.username || "").trim().toLowerCase()];
        } else {
          ap.status = "Replied";
        }
        await this.persist();
      }
      return Response.json({ appeal: ap, appeals: this.appeals, bans: this.getAdminBanSummary() });
    }

    if (url.pathname === "/hub/delete-account") {
      if (body.profileId && this.profiles[body.profileId]) {
        delete this.profiles[body.profileId];
        await this.persist();
      }
      return Response.json({ ok: true });
    }

    return Response.json({ ok: true });
  }
}

export class GameRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
    this.roomId = "ca-east-1";
    this.mapIndex = 0;
    this.map = MAPS[0];
    this.arenaSize = 3200;
    this.phase = "PLAYING";
    this.timer = 600;
    this.roundDuration = 600;
    this.votes = [0, 0, 0, 0, 0];
    this.votedClients = new Set();
    this.snakes = new Map();
    this.foods = [];
    this.isPrivate = false;
    this.inviteCode = "";
    this.privacyMode = "code_friends_party";
    this.hostId = null;
    this.maxPlayers = 50;
    this.botCount = 10;
    this.mods = { taunts: true, noKill: false, noBoundary: false };
    this.tickCounter = 0;
    this.refillFood();
  }

  getHumanCount() {
    let humans = 0;
    for (const s of this.snakes.values()) {
      if (!s.isBot) humans++;
    }
    return humans;
  }

  refillFood() {
    const palette = ["#ffe66d", "#00ff9d", "#00e5ff", "#ff4d6d", "#b829ff"];
    while (this.foods.length < 200) {
      this.foods.push({
        x: Math.round(80 + Math.random() * (this.arenaSize - 160)),
        y: Math.round(80 + Math.random() * (this.arenaSize - 160)),
        r: Math.random() < 0.15 ? 8 : 5,
        c: palette[Math.floor(Math.random() * palette.length)]
      });
    }
  }

  ensureBots() {
    let bots = 0;
    for (const s of this.snakes.values()) if (s.isBot) bots++;
    while (bots < this.botCount) {
      const id = "bot_" + Math.random().toString(36).slice(2, 7);
      this.snakes.set(id, {
        id,
        name: `Bot_${Math.floor(10 + Math.random() * 89)}`,
        isBot: true,
        alive: true,
        score: Math.floor(15 + Math.random() * 60),
        kills: 0,
        foodEaten: 0,
        angle: Math.random() * Math.PI * 2,
        steer: 0,
        boosting: false,
        ghostMode: false,
        ghostGraceLeft: 0,
        respawnTimer: 0,
        killedBy: "",
        skin: { colors: ["#ff0000", "#ff7f00", "#ffe66d", "#00ff9d", "#00e5ff"], effect: "rainbow" },
        segments: this.makeSegments(400 + Math.random() * 2200, 400 + Math.random() * 2200, 14)
      });
      bots++;
    }
  }

  makeSegments(x, y, count) {
    const segs = [];
    for (let i = 0; i < count; i++) segs.push([Math.round(x - i * 6), Math.round(y)]);
    return segs;
  }

  async scheduleNextTick() {
    if (this.getHumanCount() === 0 || this.ctx.getWebSockets().length === 0) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    await this.ctx.storage.setAlarm(Date.now() + 80);
  }

  async alarm() {
    const sockets = this.ctx.getWebSockets();
    if (sockets.length === 0 || this.getHumanCount() === 0) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    this.tick(sockets);
    await this.ctx.storage.setAlarm(Date.now() + 80);
  }

  tick(sockets) {
    this.tickCounter++;
    this.ensureBots();
    this.refillFood();

    if (this.tickCounter % 12 === 0) {
      this.timer = Math.max(0, this.timer - 1);
      if (this.timer === 0) {
        if (this.phase === "PLAYING") {
          this.phase = "VOTING";
          this.timer = 15;
          this.votes = [0, 0, 0, 0, 0];
          this.votedClients.clear();
        } else {
          let bestIdx = 0;
          for (let i = 1; i < this.votes.length; i++) if (this.votes[i] > this.votes[bestIdx]) bestIdx = i;
          this.mapIndex = bestIdx;
          this.map = MAPS[bestIdx] || MAPS[0];
          this.arenaSize = this.map.arenaSize || 3200;
          this.phase = "PLAYING";
          this.timer = this.roundDuration;
          this.broadcastJson({ type: "round_started", map: this.map });
        }
      }
    }

    for (const s of this.snakes.values()) {
      if (!s.alive) {
        if (this.tickCounter % 12 === 0 && s.respawnTimer > 0) {
          s.respawnTimer -= 1;
          if (s.respawnTimer <= 0) {
            s.alive = true;
            s.killedBy = "";
            s.score = 0;
            s.segments = this.makeSegments(500 + Math.random() * 2000, 500 + Math.random() * 2000, 14);
          }
        }
        continue;
      }

      if (s.ghostMode && s.ghostGraceLeft > 0 && this.tickCounter % 12 === 0) {
        s.ghostGraceLeft = Math.max(0, s.ghostGraceLeft - 1);
      }
      if (s.isBot && Math.random() < 0.12) s.steer = (Math.random() - 0.5) * 1.4;

      s.angle += s.steer * 0.22;
      const canBoost = s.boosting && s.score >= 5;
      const speed = canBoost ? 12.5 : 8.0;
      if (canBoost && this.tickCounter % 3 === 0) s.score = Math.max(0, s.score - 1);

      const head = s.segments[0] || [1600, 1600];
      let nx = head[0] + Math.cos(s.angle) * speed;
      let ny = head[1] + Math.sin(s.angle) * speed;

      if (!this.mods.noBoundary) {
        if (nx < 16 || nx > this.arenaSize - 16 || ny < 16 || ny > this.arenaSize - 16) {
          this.eliminateSnake(s, "Arena Wall");
          continue;
        }
        let hitBarrier = false;
        for (const b of this.map.barriers || []) {
          if (nx >= b.x && nx <= b.x + b.w && ny >= b.y && ny <= b.y + b.h) {
            hitBarrier = true;
            break;
          }
        }
        if (hitBarrier) {
          this.eliminateSnake(s, this.map.name);
          continue;
        }
      }

      nx = Math.max(16, Math.min(this.arenaSize - 16, nx));
      ny = Math.max(16, Math.min(this.arenaSize - 16, ny));

      const targetLen = Math.min(85, 14 + Math.floor(s.score / 12));
      s.segments.unshift([Math.round(nx), Math.round(ny)]);
      while (s.segments.length > targetLen) s.segments.pop();

      for (let i = this.foods.length - 1; i >= 0; i--) {
        const f = this.foods[i];
        const dx = nx - f.x;
        const dy = ny - f.y;
        if (dx * dx + dy * dy < 440) {
          s.score += f.r >= 8 ? 20 : 10;
          s.foodEaten += 1;
          s.totalSessionFood = (s.totalSessionFood || 0) + 1;
          this.foods.splice(i, 1);
        }
      }

      if (!this.mods.noKill && !s.ghostMode) {
        for (const other of this.snakes.values()) {
          if (!other.alive || other.id === s.id || other.ghostMode) continue;
          for (let i = 2; i < other.segments.length; i += 2) {
            const seg = other.segments[i];
            const dx = nx - seg[0];
            const dy = ny - seg[1];
            if (dx * dx + dy * dy < 190) {
              other.kills = (other.kills || 0) + 1;
              other.totalSessionKills = (other.totalSessionKills || 0) + 1;
              other.score += 35;
              other.bestSessionScore = Math.max(other.bestSessionScore || 0, other.score);
              this.eliminateSnake(s, other.name);
              break;
            }
          }
          if (!s.alive) break;
        }
      }
      if (!s.isBot) s.bestSessionScore = Math.max(s.bestSessionScore || 0, s.score);
    }

    this.broadcastState(sockets);
  }

  eliminateSnake(snake, killerName) {
    snake.alive = false;
    snake.respawnTimer = 4;
    snake.killedBy = killerName || "";
    for (let i = 0; i < snake.segments.length; i += 3) {
      const seg = snake.segments[i];
      this.foods.push({ x: seg[0], y: seg[1], r: 8, c: "#ffe66d" });
    }
    if (!snake.isBot) {
      this.sendToClient(snake.id, { type: "eliminated_by", killedBy: killerName });
    }
  }

  flushPlayerStatsToHub(snake) {
    if (!snake || snake.isBot || this.isPrivate) return;
    if (!snake.bestSessionScore && !snake.totalSessionKills && !snake.totalSessionFood) return;
    this.ctx.waitUntil(
      this.env.GAME_HUB.get(this.env.GAME_HUB.idFromName("global")).fetch("https://hub/hub/record-stats", {
        method: "POST",
        body: JSON.stringify({
          profileId: snake.profileId,
          nickname: snake.name,
          isPrivateRoom: this.isPrivate,
          score: snake.bestSessionScore || snake.score || 0,
          killsDelta: snake.totalSessionKills || 0,
          foodDelta: snake.totalSessionFood || 0,
          winsDelta: 0
        })
      })
    );
  }

  broadcastState(sockets) {
    const allSnakesArr = Array.from(this.snakes.values());
    const rSq = 1350 * 1350;
    const humanCount = this.getHumanCount();

    for (const ws of sockets) {
      const meta = ws.deserializeAttachment() || {};
      const me = meta.clientId ? this.snakes.get(meta.clientId) : null;
      const camX = me && me.segments[0] ? me.segments[0][0] : this.arenaSize / 2;
      const camY = me && me.segments[0] ? me.segments[0][1] : this.arenaSize / 2;

      const culledFoods = [];
      for (const f of this.foods) {
        const dx = f.x - camX;
        const dy = f.y - camY;
        if (dx * dx + dy * dy <= rSq) culledFoods.push(f);
      }

      const culledSnakes = allSnakesArr
        .filter((s) => {
          const head = s.segments[0] || [camX, camY];
          const dx = head[0] - camX;
          const dy = head[1] - camY;
          return s.id === meta.clientId || dx * dx + dy * dy <= rSq * 1.4;
        })
        .map((s) => ({
          id: s.id,
          name: s.name,
          isBot: s.isBot,
          alive: s.alive,
          score: s.score,
          kills: s.kills || 0,
          x: s.segments[0]?.[0] ?? 1600,
          y: s.segments[0]?.[1] ?? 1600,
          segments: s.segments,
          skin: s.skin,
          ghostMode: Boolean(s.ghostMode),
          ghostGraceLeft: s.ghostGraceLeft || 0,
          respawnTimer: s.respawnTimer || 0,
          killedBy: s.killedBy || ""
        }));

      try {
        ws.send(
          JSON.stringify({
            type: "game_state",
            arenaSize: this.arenaSize,
            barriers: this.map.barriers || [],
            map: this.map,
            mods: this.mods,
            phase: this.phase,
            timer: this.timer,
            votes: this.votes,
            humanCount,
            maxPlayers: this.maxPlayers,
            snakes: culledSnakes,
            foods: culledFoods
          })
        );
      } catch (_) {}
    }
  }

  broadcastJson(obj) {
    const raw = JSON.stringify(obj);
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.send(raw); } catch (_) {}
    }
  }

  sendToClient(clientId, obj) {
    const raw = JSON.stringify(obj);
    for (const ws of this.ctx.getWebSockets()) {
      if ((ws.deserializeAttachment() || {}).clientId === clientId) {
        try { ws.send(raw); } catch (_) {}
      }
    }
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected WebSocket", { status: 426 });
    }

    const roomParam = url.searchParams.get("room");
    if (roomParam) this.roomId = roomParam;
    if (url.searchParams.get("isPrivate") === "1") this.isPrivate = true;
    if (url.searchParams.get("inviteCode")) this.inviteCode = url.searchParams.get("inviteCode");
    if (url.searchParams.get("privacyMode")) this.privacyMode = url.searchParams.get("privacyMode");
    if (url.searchParams.get("maxPlayers")) this.maxPlayers = Math.max(2, Math.min(50, Number(url.searchParams.get("maxPlayers")) || 50));
    if (url.searchParams.has("botCount")) this.botCount = Math.max(0, Math.min(10, Number(url.searchParams.get("botCount")) || 0));
    if (url.searchParams.get("roundMinutes")) {
      const mins = Math.max(1, Math.min(30, Number(url.searchParams.get("roundMinutes")) || 10));
      this.roundDuration = mins * 60;
      if (this.getHumanCount() === 0) this.timer = this.roundDuration;
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    const clientId = "c_" + Math.random().toString(36).slice(2, 9);
    const sessionId = "s_" + Math.random().toString(36).slice(2, 9);
    const ip = request.headers.get("CF-Connecting-IP") || "0.0.0.0";
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ clientId, sessionId, ip, name: "Player", profileId: "" });
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch (_) { return; }
    if (!msg || typeof msg.type !== "string") return;
    const meta = ws.deserializeAttachment() || {};

    if (msg.type === "join_player") {
      if (this.snakes.has(meta.clientId)) return; // Already joined on this socket

      if (this.getHumanCount() >= this.maxPlayers) {
        ws.send(JSON.stringify({ type: "room_full", sessionId: meta.sessionId, message: `Room is full (${this.maxPlayers}/${this.maxPlayers} players).` }));
        ws.close(1013, "Room full");
        return;
      }

      const hubRes = await this.env.GAME_HUB.get(this.env.GAME_HUB.idFromName("global")).fetch("https://hub/hub/check-join", {
        method: "POST",
        body: JSON.stringify({
          nickname: msg.nickname,
          transferCode: msg.transferCode,
          ip: meta.ip
        })
      });
      const check = await hubRes.json().catch(() => ({}));
      if (check.banned) {
        ws.send(JSON.stringify({ type: "player_banned_screen", sessionId: meta.sessionId, ban: check.banned }));
        ws.close(1008, "Banned");
        return;
      }
      if (check.mods) this.mods = { ...this.mods, ...check.mods };

      if (!this.hostId && this.isPrivate) this.hostId = meta.clientId;
      const name = String(msg.nickname || "Player").trim().slice(0, 18) || "Player";
      this.snakes.set(meta.clientId, {
        id: meta.clientId,
        profileId: msg.profileId || "",
        name,
        isBot: false,
        alive: true,
        score: 0,
        bestSessionScore: 0,
        kills: 0,
        totalSessionKills: 0,
        foodEaten: 0,
        totalSessionFood: 0,
        angle: Math.random() * Math.PI * 2,
        steer: 0,
        boosting: false,
        ghostMode: false,
        ghostGraceLeft: 0,
        respawnTimer: 0,
        killedBy: "",
        skin: msg.skin || { colors: ["#ff0000", "#ff7f00", "#ffe66d", "#00ff9d", "#00e5ff"], effect: "rainbow" },
        segments: this.makeSegments(1400 + Math.random() * 400, 1400 + Math.random() * 400, 14)
      });
      ws.serializeAttachment({ ...meta, name, profileId: msg.profileId || "" });
      ws.send(
        JSON.stringify({
          type: "joined_room",
          sessionId: meta.sessionId,
          playerId: meta.clientId,
          roomId: this.roomId,
          isPrivate: this.isPrivate,
          inviteCode: this.inviteCode,
          privacyMode: this.privacyMode,
          hostId: this.hostId,
          maxPlayers: this.maxPlayers,
          botCount: this.botCount,
          roundDuration: this.roundDuration,
          arenaSize: this.arenaSize,
          map: this.map,
          maps: MAPS,
          region: "Canada",
          location: this.roomId
        })
      );
      await this.scheduleNextTick();
    } else if (msg.type === "player_input") {
      const s = this.snakes.get(meta.clientId);
      if (s && Number.isFinite(Number(msg.steer))) {
        s.steer = Math.max(-1, Math.min(1, Number(msg.steer)));
        s.boosting = Boolean(msg.boosting);
      }
    } else if (msg.type === "send_chat") {
      const text = String(msg.text || "").trim().slice(0, 220);
      if (text) this.broadcastJson({ type: "chat_message", from: meta.name || "Player", text, time: nowTimeStr() });
    } else if (msg.type === "send_taunt") {
      const taunt = String(msg.tauntText || "").trim().slice(0, 60);
      if (taunt && this.mods.taunts) {
        this.broadcastJson({ type: "player_taunt", from: meta.name || "Player", text: taunt });
      }
    } else if (msg.type === "cast_vote") {
      if (this.phase === "VOTING" && !this.votedClients.has(meta.clientId)) {
        const idx = Number(msg.mapIndex);
        if (Number.isInteger(idx) && idx >= 0 && idx < this.votes.length) {
          this.votes[idx] += 1;
          this.votedClients.add(meta.clientId);
          ws.send(JSON.stringify({ type: "vote_confirmed" }));
        }
      }
    } else if (msg.type === "private_host_update_settings") {
      if (!this.isPrivate || this.hostId !== meta.clientId) return;
      if (msg.privacyMode) this.privacyMode = msg.privacyMode;
      if (msg.maxPlayers) this.maxPlayers = Math.max(2, Math.min(50, Number(msg.maxPlayers) || 50));
      if (typeof msg.botCount === "number") this.botCount = Math.max(0, Math.min(10, msg.botCount));
      if (msg.roundMinutes) this.roundDuration = Math.max(1, Math.min(30, Number(msg.roundMinutes) || 10)) * 60;
      const me = this.snakes.get(meta.clientId);
      if (me && typeof msg.ghostMode === "boolean") {
        if (msg.ghostMode && !me.ghostMode) me.ghostGraceLeft = 20;
        me.ghostMode = msg.ghostMode;
      }
      this.broadcastJson({
        type: "private_settings_updated",
        privacyMode: this.privacyMode,
        maxPlayers: this.maxPlayers,
        botCount: this.botCount,
        roundMinutes: Math.round(this.roundDuration / 60),
        ghostMode: Boolean(me && me.ghostMode)
      });
    } else if (msg.type === "private_host_kick_player") {
      if (!this.isPrivate || this.hostId !== meta.clientId || msg.targetId === meta.clientId) return;
      const kicked = this.snakes.get(msg.targetId);
      if (kicked) this.flushPlayerStatsToHub(kicked);
      this.snakes.delete(msg.targetId);
      this.sendToClient(msg.targetId, { type: "kicked_from_private_room", message: "Removed by private server host." });
    } else if (msg.type === "room_vc_join" || msg.type === "room_vc_signal" || msg.type === "room_vc_leave") {
      for (const sock of this.ctx.getWebSockets()) {
        const m = sock.deserializeAttachment() || {};
        if (m.clientId === meta.clientId) continue;
        try {
          if (msg.type === "room_vc_join") {
            sock.send(JSON.stringify({ type: "room_vc_peer_joined", peerId: meta.clientId }));
          } else if (msg.type === "room_vc_leave") {
            sock.send(JSON.stringify({ type: "room_vc_peer_left", peerId: meta.clientId }));
          } else if (msg.type === "room_vc_signal" && (!msg.to || msg.to === m.clientId)) {
            sock.send(JSON.stringify({ type: "room_vc_signal", from: meta.clientId, signal: msg.signal }));
          }
        } catch (_) {}
      }
    }
  }

  async webSocketClose(ws) {
    const meta = ws.deserializeAttachment() || {};
    if (meta.clientId) {
      const leaving = this.snakes.get(meta.clientId);
      if (leaving) this.flushPlayerStatsToHub(leaving);
      this.snakes.delete(meta.clientId);
      if (this.hostId === meta.clientId) {
        const nextHuman = Array.from(this.snakes.values()).find((s) => !s.isBot);
        this.hostId = nextHuman ? nextHuman.id : null;
      }
      this.broadcastJson({ type: "room_vc_peer_left", peerId: meta.clientId });
    }
    if (this.ctx.getWebSockets().length === 0 || this.getHumanCount() === 0) {
      await this.ctx.storage.deleteAlarm();
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const hub = env.GAME_HUB.get(env.GAME_HUB.idFromName("global"));

    if (url.pathname === "/health") return Response.json({ ok: true });
    if (url.pathname.startsWith("/hub/")) return hub.fetch(request);
    if (url.pathname === "/ws") {
      const roomName = url.searchParams.get("room") || "ca-east-1";
      const roomStub = env.GAME_ROOM.get(env.GAME_ROOM.idFromName(roomName));
      return roomStub.fetch(request);
    }
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response("Not found", { status: 404 });
  }
};
