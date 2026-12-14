'use strict';
/* Teste automatizado: 2 clientes simultâneos contra o servidor real. */
process.env.OWNER_TOKEN = process.env.OWNER_TOKEN || 'test-owner-token';
const WebSocket = require('ws');
const { createGameServer } = require('../src/server');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
function ok(cond, label) { if (!cond) throw new Error('FALHOU: ' + label); passed++; console.log('  ✔', label); }

function client(url) {
  const ws = new WebSocket(url);
  const waiters = [];
  const queue = [];
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw);
    const i = waiters.findIndex((w) => w.type === msg.type);
    if (i >= 0) waiters.splice(i, 1)[0].resolve(msg); else queue.push(msg);
  });
  return {
    ws,
    open: () => new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); }),
    send: (obj) => ws.send(JSON.stringify(obj)),
    wait: (type, timeout = 4000) => new Promise((resolve, reject) => {
      const i = queue.findIndex((m) => m.type === type);
      if (i >= 0) return resolve(queue.splice(i, 1)[0]);
      const w = { type, resolve };
      waiters.push(w);
      setTimeout(() => { const j = waiters.indexOf(w); if (j >= 0) { waiters.splice(j, 1); reject(new Error('timeout esperando ' + type)); } }, timeout);
    }),
    close: () => ws.close(),
  };
}

(async () => {
  const srv = createGameServer();
  const port = await srv.listen(0);
  const url = `ws://127.0.0.1:${port}`;
  console.log('Servidor de teste em', url);
  try {
    // health + painel
    const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    ok(health.status === 'online', 'GET /health online');
    const dash = await (await fetch(`http://127.0.0.1:${port}/`)).text();
    ok(dash.includes('Servidor Multiplayer'), 'GET / painel de monitoramento');

    const th = client(url); const amigo = client(url);
    await Promise.all([th.open(), amigo.open()]);

    // AUTH (Th como OWNER, amigo comum; token errado não vira owner)
    th.send({ type: 'AUTH', name: 'Th', ownerToken: process.env.OWNER_TOKEN });
    amigo.send({ type: 'AUTH', name: 'Amigo', ownerToken: 'errado' });
    const authTh = await th.wait('AUTH_OK'); const authAmigo = await amigo.wait('AUTH_OK');
    ok(authTh.you.isOwner && authTh.you.verified, 'AUTH OWNER validado pelo servidor (verificado)');
    ok(!authAmigo.you.isOwner, 'token errado NÃO vira OWNER');
    ok(!!authTh.sessionToken && authTh.sessionToken !== authAmigo.sessionToken, 'tokens de sessão únicos');

    // sala privada com código + entrada do amigo
    th.send({ type: 'ROOM_CREATE', private: true });
    const joinedTh = await th.wait('ROOM_JOINED');
    ok(!!joinedTh.room.code, 'ROOM_CREATE privada gerou código: ' + joinedTh.room.code);
    amigo.send({ type: 'ROOM_JOIN', code: joinedTh.room.code });
    const joinedAmigo = await amigo.wait('ROOM_JOINED');
    ok(joinedAmigo.room.players.length === 2, '2 jogadores na mesma sala');
    const joinEvt = await th.wait('PLAYER_JOIN');
    ok(joinEvt.player.name === 'Amigo', 'PLAYER_JOIN avisou o outro cliente');

    // movimento sincronizado
    amigo.send({ type: 'PLAYER_MOVE', pos: { x: 10, y: 0, z: 5 }, rotY: 1.2, anim: 'run' });
    const move = await th.wait('PLAYER_MOVE');
    ok(move.pos.x === 10 && move.anim === 'run', 'PLAYER_MOVE sincronizado entre clientes');
    // teleporte recusado
    amigo.send({ type: 'PLAYER_MOVE', pos: { x: 500, y: 0, z: 500 } });
    const rej = await amigo.wait('ERROR');
    ok(rej.code === 'MOVE_REJECTED', 'teleporte recusado pela validação do servidor');

    // início da partida + zona
    th.send({ type: 'MATCH_START' });
    const start = await amigo.wait('MATCH_START');
    ok(start.room.state === 'playing', 'MATCH_START recebido pelos dois');
    const zone = await th.wait('ZONE_UPDATE', 3000);
    ok(zone.zone.radius > 0, 'ZONE_UPDATE chegando (raio ' + zone.zone.radius + ')');

    // tiro + dano + eliminação (amigo atira no Th: OWNER imune; Th elimina o amigo)
    amigo.send({ type: 'PLAYER_SHOOT', weapon: 'AWM', dir: { x: 0, z: 1 } });
    const shot = await th.wait('PLAYER_SHOOT');
    ok(shot.weapon === 'AWM', 'PLAYER_SHOOT sincronizado');
    amigo.send({ type: 'PLAYER_DAMAGE', targetId: authTh.you.id, amount: 110, weapon: 'AWM' });
    await sleep(250);
    const stats1 = await (await fetch(`http://127.0.0.1:${port}/api/stats`)).json();
    ok(stats1.eliminations === 0, 'OWNER com vida infinita não tomou dano/eliminação');
    th.send({ type: 'PLAYER_DAMAGE', targetId: authAmigo.you.id, amount: 9999, weapon: 'AWM' });
    const dmg = await amigo.wait('PLAYER_DAMAGE');
    ok(dmg.amount === 110 && dmg.hp === 90, 'dano limitado pelo servidor (9999 -> 110 da AWM)');
    await sleep(1500); // cadência da AWM
    th.send({ type: 'PLAYER_DAMAGE', targetId: authAmigo.you.id, amount: 110, weapon: 'AWM' });
    const elim = await amigo.wait('PLAYER_ELIMINATED');
    ok(elim.targetName === 'Amigo' && elim.attackerName === 'Th', 'PLAYER_ELIMINATED com nomes');
    const end = await th.wait('MATCH_END');
    ok(end.winner.name === 'Th', 'MATCH_END com vencedor Th');

    // chat + ping
    th.send({ type: 'CHAT_MESSAGE', text: 'gg <script>' });
    const chat = await amigo.wait('CHAT_MESSAGE');
    ok(chat.text === 'gg script' && chat.isOwner, 'CHAT_MESSAGE entregue e sanitizado');
    const t0 = Date.now();
    amigo.send({ type: 'PING', t: t0 });
    const pong = await amigo.wait('PONG');
    ok(pong.t === t0 && pong.serverTime >= t0, 'PING/PONG respondendo');

    // queda + reconexão com o mesmo token (mesmo jogador, mesma sala)
    amigo.close();
    const leave = await th.wait('PLAYER_LEAVE');
    ok(leave.disconnected === true, 'PLAYER_LEAVE na desconexão');
    await sleep(200);
    const amigo2 = client(url); await amigo2.open();
    amigo2.send({ type: 'AUTH', name: 'Amigo', sessionToken: authAmigo.sessionToken });
    const re = await amigo2.wait('AUTH_OK');
    ok(re.reconnected && re.you.id === authAmigo.you.id, 'reconexão com token devolve o mesmo jogador');
    ok(re.room && re.room.players.length === 2, 'reconectou ainda dentro da sala');

    // matchmaking público
    const solo = client(url); await solo.open();
    solo.send({ type: 'AUTH', name: 'Solo' }); await solo.wait('AUTH_OK');
    solo.send({ type: 'ROOM_JOIN' });
    const mm = await solo.wait('ROOM_JOINED');
    ok(!mm.room.privateRoom, 'matchmaking colocou em sala pública');

    const stats = await (await fetch(`http://127.0.0.1:${port}/api/stats`)).json();
    ok(stats.playersOnline === 3 && stats.matchesPlayed === 1, '/api/stats coerente (online=3, partidas=1)');

    th.close(); amigo2.close(); solo.close();
    console.log(`\n✅ TODOS OS ${passed} TESTES PASSARAM`);
  } finally {
    await srv.close();
  }
})().catch((e) => { console.error('\n❌', e.message); process.exit(1); });
