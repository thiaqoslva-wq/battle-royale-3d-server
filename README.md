# Battle Royale 3D — Servidor Multiplayer WebSocket

Servidor em tempo real (Node.js + `ws`) para o Battle Royale 3D do Th:
dois ou mais jogadores entram na mesma sala, veem um ao outro, se movem,
atiram, tomam dano, são eliminados e conversam — tudo sincronizado pelo servidor,
que valida movimento, dano, cadência de tiro e as permissões do OWNER.

## Rodar local

```bash
npm install
npm start          # sobe na porta 8080 (ou PORT)
npm test           # teste automatizado com 2 clientes simultâneos
```

- Painel de monitoramento: `http://localhost:8080/` (jogadores, salas, ping médio, uptime, erros)
- Saúde: `GET /health` · Estatísticas JSON: `GET /api/stats`
- WebSocket: `ws://localhost:8080` (mesma porta do HTTP)

## Variáveis de ambiente

| Variável | Para quê |
|---|---|
| `PORT` | Porta do servidor (padrão 8080; Render/Railway definem sozinhos) |
| `OWNER_TOKEN` | Token secreto da conta OWNER. Quem conectar com ele vira OWNER: verificado dourado + vida infinita validada no servidor. **Nunca coloque no código do jogo/APK público** — só o Th usa, digitado na tela de login do dono. |
| `MAX_PLAYERS_PER_ROOM` | Limite por sala (padrão 50) |

Localmente elas ficam em `.env.local` (não vai para o zip nem para o Git).
Em produção, cadastre no painel do serviço de hospedagem.

## Eventos (JSON pelo WebSocket)

Cliente → servidor:

- `AUTH` `{name, ownerToken?, sessionToken?}` — entra; com `sessionToken` reconecta o mesmo jogador
- `ROOM_CREATE` `{private: true}` — cria sala privada e devolve o código
- `ROOM_JOIN` `{code?}` — com código entra na privada; sem código é matchmaking automático
- `MATCH_START` — dono da sala ou OWNER inicia a partida
- `PLAYER_MOVE` `{pos:{x,y,z}, rotY, anim}` — posição (servidor recusa teleporte)
- `PLAYER_STATE` `{weapon?, anim?, invincible?}` — troca de arma/animação (invincible só OWNER)
- `PLAYER_SHOOT` `{weapon, dir}` — disparo (cadência validada por arma)
- `PLAYER_DAMAGE` `{targetId, amount, weapon}` — dano (servidor limita ao máximo da arma e à distância)
- `CHAT_MESSAGE` `{text}` · `PING` `{t}` · `PLAYER_LEAVE`

Servidor → cliente: `AUTH_OK`, `ROOM_JOINED`, `PLAYER_JOIN`, `PLAYER_LEAVE`,
`PLAYER_MOVE`, `PLAYER_STATE`, `PLAYER_SHOOT`, `PLAYER_DAMAGE`, `PLAYER_ELIMINATED`,
`MATCH_START`, `MATCH_END`, `ZONE_UPDATE` (zona fechando + dano fora dela),
`CHAT_MESSAGE`, `PONG`, `ERROR`.

## Como apontar o jogo para o servidor

No cliente do jogo, troque a URL conforme onde o servidor estiver:

```js
const WS_URL = 'wss://SEU-SERVIDOR.onrender.com'; // produção (WSS = com TLS)
const ws = new WebSocket(WS_URL);
ws.onopen = () => ws.send(JSON.stringify({ type: 'AUTH', name: meuNick }));
ws.onmessage = (e) => { const msg = JSON.parse(e.data); /* tratar eventos */ };
// guardar msg.sessionToken do AUTH_OK para reconectar se a conexão cair
```

Fluxo típico: `AUTH` → `ROOM_JOIN` (matchmaking) ou `ROOM_CREATE {private:true}` +
compartilhar o código → dono manda `MATCH_START` → enviar `PLAYER_MOVE` ~10x/s e
desenhar os outros jogadores a partir dos `PLAYER_MOVE` recebidos.

## Publicar online (para jogar pela internet)

WebSocket precisa de um servidor **sempre ligado** — não funciona em hospedagem
serverless (ex.: Vercel). Opções gratuitas/baratas:

1. **Render** (render.com): New → Web Service → conecte o repositório/zip →
   Build `npm install`, Start `npm start` → cadastre `OWNER_TOKEN` em Environment.
   A URL `https://...onrender.com` vira `wss://...onrender.com` no jogo.
   (No plano grátis ele "dorme" sem uso e demora ~1 min para acordar.)
2. **Railway** (railway.app): New Project → Deploy from GitHub/zip → variável
   `OWNER_TOKEN` → Settings → Networking → gerar domínio público.
3. **VPS** (qualquer uma com Node 18+): `npm install && OWNER_TOKEN=... npm start`
   atrás de um proxy com TLS (Caddy/Nginx) para ter `wss://` — sem TLS o navegador
   bloqueia a conexão em páginas HTTPS. Há um `Dockerfile` pronto para isso.

O que falta para ficar público: só escolher uma dessas hospedagens, subir este
código e cadastrar o `OWNER_TOKEN` lá. Nenhuma credencial foi usada até aqui.

## Segurança já incluída

- OWNER só com `OWNER_TOKEN` comparado no servidor (nunca exposto ao cliente)
- Vida infinita do OWNER aplicada no servidor (dano é ignorado lá, não no cliente)
- Dano limitado por arma, distância máxima, cadência de tiro e anti-teleporte
- Limite de mensagens por segundo, tamanho máximo de mensagem, chat sanitizado
- Heartbeat (ping/pong) derruba conexão morta; sessão guardada 60s para reconexão

## Limitações atuais (próximos passos)

- Estado em memória: se o servidor reiniciar, salas/sessões zeram (contas e
  progresso continuam na API existente). Para persistir, ligar um banco
  (Postgres/Redis) depois.
- Sem Redis: roda em uma instância só — suficiente para começar; escalar pede
  Redis para sincronizar instâncias.
