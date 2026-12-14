'use strict';
/* Battle Royale 3D — servidor multiplayer WebSocket autoritativo (Node + ws).
   Eventos: AUTH, ROOM_CREATE, ROOM_JOIN, PLAYER_JOIN, PLAYER_LEAVE,
   PLAYER_MOVE, PLAYER_STATE, PLAYER_SHOOT, PLAYER_DAMAGE, PLAYER_ELIMINATED,
   MATCH_START, MATCH_END, ZONE_UPDATE, CHAT_MESSAGE, PING/PONG. */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

// ---------- env (.env.local simples, sem dependência) ----------
(function loadEnv() {
  const file = path.join(__dirname, '..', '.env.local');
  try {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  } catch { /* sem .env.local: usa variáveis do ambiente */ }
})();

const CFG = {
  port: Number(process.env.PORT || 8080),
  ownerToken: process.env.OWNER_TOKEN || '',
  maxPerRoom: Number(process.env.MAX_PLAYERS_PER_ROOM || 50),
  mapBound: 600,            // mapa de -600..600 nos eixos X/Z
  maxSpeed: 35,             // m/s (corrida + margem); acima disso o movimento é recusado
  reconnectGraceMs: 60_000, // sessão guardada p/ reconexão
  heartbeatMs: 15_000,
  msgPerSecond: 80,
};
const WEAPONS = { // dano máximo por tiro aceito pelo servidor + cadência mínima (ms)
  AK47: { dmg: 45, rate: 90 }, MP40: { dmg: 30, rate: 60 }, M1014: { dmg: 90, rate: 700 },
  AWM: { dmg: 110, rate: 1400 }, 'Desert Eagle': { dmg: 55, rate: 300 }, UMP: { dmg: 32, rate: 75 },
  SCAR: { dmg: 42, rate: 95 }, M4A1: { dmg: 40, rate: 85 }, Granada: { dmg: 100, rate: 800 },
  Soco: { dmg: 15, rate: 350 },
};
const id = (n = 8) => crypto.randomBytes(n).toString('hex');
const now = () => Date.now();
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
function tokenEq(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}
const cleanName = (s) => String(s || 'Jogador').replace(/[<>]/g, '').trim().slice(0, 24) || 'Jogador';

function createGameServer() {
  const startedAt = now();
  const sessions = new Map(); // sessionToken -> player (sobrevive à queda, p/ reconectar)
  const rooms = new Map();    // roomId -> room
  const stats = { connections: 0, disconnects: 0, messages: 0, errors: 0, matches: 0, eliminations: 0 };

  // ---------- salas ----------
  function newRoom({ privateRoom = false, hostId = null } = {}) {
    const room = {
      id: id(4), code: privateRoom ? crypto.randomBytes(3).toString('hex').toUpperCase() : null,
      privateRoom, hostId, players: new Map(), state: 'waiting', // waiting|playing|ended
      zone: { x: 0, z: 0, radius: 550, targetRadius: 550, phase: 0 },
      zoneTimer: null, createdAt: now(),
    };
    rooms.set(room.id, room);
    return room;
  }
  function roomByCode(code) { for (const r of rooms.values()) if (r.code === code) return r; return null; }
  function matchmakingRoom() {
    for (const r of rooms.values())
      if (!r.privateRoom && r.state === 'waiting' && r.players.size < CFG.maxPerRoom) return r;
    return newRoom({});
  }
  const pub = (p) => ({ id: p.id, name: p.name, isOwner: p.isOwner, verified: p.isOwner,
    hp: p.hp, alive: p.alive, kills: p.kills, pos: p.pos, rotY: p.rotY, weapon: p.weapon, anim: p.anim, connected: p.connected });
  const roomInfo = (r) => ({ id: r.id, code: r.code, privateRoom: r.privateRoom, state: r.state,
    hostId: r.hostId, maxPlayers: CFG.maxPerRoom, players: [...r.players.values()].map(pub), zone: r.zone });

  function send(ws, obj) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); }
  function broadcast(room, obj, exceptId = null) {
    for (const p of room.players.values()) if (p.id !== exceptId && p.connected) send(p.ws, obj);
  }
  const fail = (ws, code, message) => { stats.errors++; send(ws, { type: 'ERROR', code, message }); };

  function leaveRoom(player, { silent = false } = {}) {
    const room = rooms.get(player.roomId);
    if (!room) return;
    room.players.delete(player.id);
    player.roomId = null;
    if (!silent) broadcast(room, { type: 'PLAYER_LEAVE', playerId: player.id, name: player.name });
    if (room.hostId === player.id) room.hostId = room.players.keys().next().value || null;
    if (room.players.size === 0) { clearInterval(room.zoneTimer); rooms.delete(room.id); }
    else checkMatchEnd(room);
  }

  function joinRoom(player, room) {
    if (player.roomId) leaveRoom(player);
    if (room.players.size >= CFG.maxPerRoom) return fail(player.ws, 'ROOM_FULL', 'Sala cheia');
    if (!room.hostId) room.hostId = player.id;
    player.roomId = room.id;
    room.players.set(player.id, player);
    send(player.ws, { type: 'ROOM_JOINED', room: roomInfo(room), you: pub(player) });
    broadcast(room, { type: 'PLAYER_JOIN', player: pub(player) }, player.id);
  }

  // ---------- partida / zona ----------
  function startMatch(room) {
    if (room.state === 'playing') return;
    room.state = 'playing'; stats.matches++;
    room.zone = { x: 0, z: 0, radius: 550, targetRadius: 550, phase: 0 };
    for (const p of room.players.values()) { p.hp = 200; p.alive = true; p.kills = 0; }
    broadcast(room, { type: 'MATCH_START', room: roomInfo(room), startsAt: now() });
    clearInterval(room.zoneTimer);
    let tick = 0;
    room.zoneTimer = setInterval(() => {
      tick++;
      if (tick % 20 === 0 && room.zone.phase < 6) { // a cada ~20s fecha mais um pouco
        room.zone.phase++;
        room.zone.targetRadius = Math.max(30, 550 * Math.pow(0.55, room.zone.phase));
        room.zone.x = clamp(room.zone.x + (Math.random() - 0.5) * 120, -250, 250);
        room.zone.z = clamp(room.zone.z + (Math.random() - 0.5) * 120, -250, 250);
      }
      if (room.zone.radius > room.zone.targetRadius)
        room.zone.radius = Math.max(room.zone.targetRadius, room.zone.radius - 6);
      broadcast(room, { type: 'ZONE_UPDATE', zone: room.zone });
      // dano fora da zona (servidor autoritativo; OWNER imune)
      for (const p of room.players.values()) {
        if (!p.alive || p.isOwner) continue;
        const d = Math.hypot(p.pos.x - room.zone.x, p.pos.z - room.zone.z);
        if (d > room.zone.radius) applyDamage(room, null, p, 2 + room.zone.phase, 'Zona');
      }
    }, 1000);
    room.zoneTimer.unref?.();
  }
  function checkMatchEnd(room) {
    if (room.state !== 'playing') return;
    const alive = [...room.players.values()].filter((p) => p.alive);
    if (alive.length <= 1 && room.players.size > 1) {
      room.state = 'ended';
      clearInterval(room.zoneTimer);
      broadcast(room, { type: 'MATCH_END', winner: alive[0] ? pub(alive[0]) : null,
        ranking: [...room.players.values()].sort((a, b) => b.kills - a.kills).map(pub) });
      setTimeout(() => { if (rooms.has(room.id)) room.state = 'waiting'; }, 5000).unref?.();
    }
  }
  function applyDamage(room, attacker, target, amount, weapon) {
    if (!target.alive) return;
    if (target.isOwner && target.invincible) return; // vida infinita do OWNER (validada no servidor)
    target.hp = Math.max(0, target.hp - amount);
    broadcast(room, { type: 'PLAYER_DAMAGE', targetId: target.id, attackerId: attacker?.id || null,
      amount, hp: target.hp, weapon });
    if (target.hp <= 0) {
      target.alive = false; stats.eliminations++;
      if (attacker) attacker.kills++;
      broadcast(room, { type: 'PLAYER_ELIMINATED', targetId: target.id, targetName: target.name,
        attackerId: attacker?.id || null, attackerName: attacker?.name || weapon, weapon,
        aliveCount: [...room.players.values()].filter((p) => p.alive).length });
      checkMatchEnd(room);
    }
  }

  // ---------- HTTP: painel + health + stats ----------
  const dashFile = path.join(__dirname, '..', 'public', 'index.html');
  const httpServer = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }); res.end(JSON.stringify(obj)); };
    if (url.pathname === '/health')
      return json(200, { status: 'online', uptimeSec: Math.floor((now() - startedAt) / 1000),
        playersOnline: [...sessions.values()].filter((p) => p.connected).length, rooms: rooms.size });
    if (url.pathname === '/api/stats') {
      const players = [...sessions.values()];
      const pings = players.filter((p) => p.connected && p.ping != null).map((p) => p.ping);
      return json(200, { status: 'online', uptimeSec: Math.floor((now() - startedAt) / 1000),
        playersOnline: players.filter((p) => p.connected).length,
        avgPingMs: pings.length ? Math.round(pings.reduce((a, b) => a + b, 0) / pings.length) : null,
        rooms: [...rooms.values()].map((r) => ({ id: r.id, code: r.code, privateRoom: r.privateRoom,
          state: r.state, players: r.players.size, maxPlayers: CFG.maxPerRoom })),
        matchesPlayed: stats.matches, eliminations: stats.eliminations,
        connections: stats.connections, disconnects: stats.disconnects, messages: stats.messages, errors: stats.errors });
    }
    if (url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(fs.existsSync(dashFile) ? fs.readFileSync(dashFile) : '<h1>Battle Royale 3D — servidor online</h1>');
    }
    json(404, { error: 'not_found' });
  });

  // ---------- WebSocket ----------
  const wss = new WebSocketServer({ server: httpServer, maxPayload: 16 * 1024 });
  wss.on('connection', (ws) => {
    stats.connections++;
    let player = null;
    let msgWindow = { start: now(), count: 0 };
    ws.isAlive = true; ws.pingSentAt = null;
    ws.on('pong', () => { ws.isAlive = true; if (player && ws.pingSentAt) player.ping = now() - ws.pingSentAt; });

    ws.on('message', (raw) => {
      stats.messages++;
      if (now() - msgWindow.start > 1000) msgWindow = { start: now(), count: 0 };
      if (++msgWindow.count > CFG.msgPerSecond) return fail(ws, 'RATE_LIMIT', 'Muitas mensagens por segundo');
      let msg;
      try { msg = JSON.parse(raw); } catch { return fail(ws, 'BAD_JSON', 'Mensagem inválida'); }
      if (!msg || typeof msg.type !== 'string') return fail(ws, 'BAD_MESSAGE', 'Sem type');

      if (msg.type === 'PING') return send(ws, { type: 'PONG', t: msg.t ?? null, serverTime: now() });
      if (msg.type === 'PONG') { if (player && msg.t) player.ping = now() - msg.t; return; }

      if (msg.type === 'AUTH') {
        // reconexão: token de sessão devolve o mesmo jogador/estado
        if (msg.sessionToken && sessions.has(msg.sessionToken)) {
          player = sessions.get(msg.sessionToken);
          clearTimeout(player.graceTimer);
          player.ws = ws; player.connected = true;
          send(ws, { type: 'AUTH_OK', reconnected: true, sessionToken: player.sessionToken, you: pub(player),
            room: player.roomId && rooms.has(player.roomId) ? roomInfo(rooms.get(player.roomId)) : null });
          if (player.roomId && rooms.has(player.roomId))
            broadcast(rooms.get(player.roomId), { type: 'PLAYER_JOIN', player: pub(player), reconnected: true }, player.id);
          return;
        }
        const isOwner = !!CFG.ownerToken && tokenEq(String(msg.ownerToken || ''), CFG.ownerToken);
        player = { id: id(6), sessionToken: id(24), name: cleanName(msg.name), isOwner,
          invincible: isOwner, hp: 200, alive: true, kills: 0, pos: { x: 0, y: 0, z: 0 }, rotY: 0,
          weapon: 'AK47', anim: 'idle', connected: true, ws, roomId: null, ping: null,
          lastMoveAt: now(), lastShotAt: 0, graceTimer: null };
        sessions.set(player.sessionToken, player);
        return send(ws, { type: 'AUTH_OK', reconnected: false, sessionToken: player.sessionToken, you: pub(player) });
      }
      if (!player) return fail(ws, 'NOT_AUTH', 'Envie AUTH primeiro');
      const room = player.roomId ? rooms.get(player.roomId) : null;

      switch (msg.type) {
        case 'ROOM_CREATE': {
          const r = newRoom({ privateRoom: !!msg.private, hostId: player.id });
          return joinRoom(player, r);
        }
        case 'ROOM_JOIN': {
          if (msg.code) {
            const r = roomByCode(String(msg.code).toUpperCase());
            if (!r) return fail(ws, 'ROOM_NOT_FOUND', 'Código de sala não encontrado');
            return joinRoom(player, r);
          }
          return joinRoom(player, matchmakingRoom()); // matchmaking automático
        }
        case 'PLAYER_LEAVE': return leaveRoom(player);
        case 'MATCH_START': {
          if (!room) return fail(ws, 'NO_ROOM', 'Entre numa sala primeiro');
          if (room.hostId !== player.id && !player.isOwner)
            return fail(ws, 'NOT_HOST', 'Só o dono da sala ou o OWNER inicia');
          return startMatch(room);
        }
        case 'PLAYER_MOVE': {
          if (!room) return;
          const p = msg.pos || {};
          const nx = clamp(Number(p.x) || 0, -CFG.mapBound, CFG.mapBound);
          const nz = clamp(Number(p.z) || 0, -CFG.mapBound, CFG.mapBound);
          const ny = clamp(Number(p.y) || 0, 0, 300);
          const dt = Math.max(0.05, (now() - player.lastMoveAt) / 1000);
          const dist = Math.hypot(nx - player.pos.x, nz - player.pos.z);
          if (player.alive && dist > 25 && dist / dt > CFG.maxSpeed)
            return fail(ws, 'MOVE_REJECTED', 'Movimento rápido demais (teleporte recusado)');
          player.pos = { x: nx, y: ny, z: nz };
          player.rotY = Number(msg.rotY) || 0;
          player.anim = String(msg.anim || 'idle').slice(0, 16);
          player.lastMoveAt = now();
          return broadcast(room, { type: 'PLAYER_MOVE', playerId: player.id, pos: player.pos,
            rotY: player.rotY, anim: player.anim }, player.id);
        }
        case 'PLAYER_STATE': {
          if (msg.weapon && WEAPONS[msg.weapon]) player.weapon = msg.weapon;
          if (msg.anim) player.anim = String(msg.anim).slice(0, 16);
          if (player.isOwner && typeof msg.invincible === 'boolean') player.invincible = msg.invincible;
          if (room) broadcast(room, { type: 'PLAYER_STATE', player: pub(player) }, player.id);
          return send(ws, { type: 'PLAYER_STATE', player: pub(player) });
        }
        case 'PLAYER_SHOOT': {
          if (!room || !player.alive) return;
          const weapon = WEAPONS[msg.weapon] ? msg.weapon : player.weapon;
          if (now() - player.lastShotAt < WEAPONS[weapon].rate) return; // cadência validada
          player.lastShotAt = now(); player.weapon = weapon;
          return broadcast(room, { type: 'PLAYER_SHOOT', playerId: player.id, weapon,
            from: player.pos, dir: msg.dir || null }, player.id);
        }
        case 'PLAYER_DAMAGE': {
          if (!room || !player.alive) return;
          const target = room.players.get(String(msg.targetId || ''));
          if (!target || target.id === player.id || !target.alive)
            return fail(ws, 'BAD_TARGET', 'Alvo inválido');
          const weapon = WEAPONS[msg.weapon] ? msg.weapon : player.weapon;
          const dist = Math.hypot(target.pos.x - player.pos.x, target.pos.z - player.pos.z);
          if (dist > 350) return fail(ws, 'TOO_FAR', 'Alvo longe demais');
          const amount = clamp(Math.round(Number(msg.amount) || 0), 1, WEAPONS[weapon].dmg);
          return applyDamage(room, player, target, amount, weapon);
        }
        case 'CHAT_MESSAGE': {
          if (!room) return fail(ws, 'NO_ROOM', 'Entre numa sala primeiro');
          const text = String(msg.text || '').replace(/[<>]/g, '').trim().slice(0, 200);
          if (!text) return;
          return broadcast(room, { type: 'CHAT_MESSAGE', playerId: player.id, name: player.name,
            isOwner: player.isOwner, text, at: now() });
        }
        default: return fail(ws, 'UNKNOWN_EVENT', `Evento desconhecido: ${msg.type}`);
      }
    });

    ws.on('close', () => {
      stats.disconnects++;
      if (!player) return;
      player.connected = false; player.ws = null;
      const room = player.roomId ? rooms.get(player.roomId) : null;
      if (room) broadcast(room, { type: 'PLAYER_LEAVE', playerId: player.id, name: player.name, disconnected: true });
      // guarda a sessão por um tempo p/ reconectar com o mesmo token
      player.graceTimer = setTimeout(() => { leaveRoom(player, { silent: true }); sessions.delete(player.sessionToken); }, CFG.reconnectGraceMs);
      player.graceTimer.unref?.();
    });
    ws.on('error', () => { stats.errors++; });
  });

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) { ws.terminate(); continue; }
      ws.isAlive = false; ws.pingSentAt = now(); ws.ping();
    }
  }, CFG.heartbeatMs);
  heartbeat.unref?.();

  return { httpServer, wss, rooms, sessions, stats,
    listen: (port = CFG.port) => new Promise((res) => httpServer.listen(port, () => res(httpServer.address().port))),
    close: () => new Promise((res) => { clearInterval(heartbeat);
      for (const r of rooms.values()) clearInterval(r.zoneTimer);
      for (const ws of wss.clients) ws.terminate();
      httpServer.close(() => res()); }) };
}

if (require.main === module) {
  if (!CFG.ownerToken) console.warn('[aviso] OWNER_TOKEN não definido: conta OWNER desativada. Defina no .env.local ou no ambiente.');
  createGameServer().listen().then((port) =>
    console.log(`Battle Royale 3D server online na porta ${port} — painel em http://localhost:${port}/`));
}
module.exports = { createGameServer, WEAPONS };
