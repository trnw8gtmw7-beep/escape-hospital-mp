const http = require('http');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const MAX_PLAYERS = 4;
const MATCH_TIMEOUT = 30000;

const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, rooms: rooms.size, players: Array.from(rooms.values()).reduce((n, r) => n + r.players.length, 0) }));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Escape Hospital multiplayer server is running.\n');
});

const wss = new WebSocketServer({ server, path: '/ws' });
const rooms = new Map();
const matchQueue = [];

function randomCode() {
  let code = '';
  for (let i = 0; i < 6; i++) code += Math.floor(Math.random() * 10);
  return code;
}

function safeSend(ws, obj) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
}

function roomPublic(room) {
  return {
    id: room.id,
    name: room.name,
    difficulty: room.difficulty,
    max: room.max,
    status: room.status,
    players: room.players.map(p => ({
      id: p.id,
      name: p.name,
      ready: p.ready,
      host: p.host
    }))
  };
}

function broadcastRoom(room) {
  const data = { type: 'playerList', room: roomPublic(room) };
  room.players.forEach(p => safeSend(p.ws, data));
}

function findRoomByPlayer(player) {
  const playerId = typeof player === 'string' ? player : player?.id;
  for (const room of rooms.values()) {
    if (room.players.some(p => p.id === playerId)) return room;
  }
  return null;
}

function publicRoomList() {
  return Array.from(rooms.values())
    .filter(room => room.status === 'waiting')
    .map(room => ({
      id: room.id,
      name: room.name,
      difficulty: room.difficulty,
      max: room.max,
      players: room.players.length,
      host: room.players.find(p => p.host)?.name || '房主'
    }));
}

function leaveRoom(ws) {
  const player = ws.player;
  if (!player) return;
  const room = findRoomByPlayer(player.id);
  if (!room) {
    ws.player = null;
    return;
  }

  if (player.host) {
    room.players.forEach(p => {
      if (p.ws && p.ws !== ws) safeSend(p.ws, { type: 'hostLeft', message: '房主已退出，房间已关闭' });
    });
    rooms.delete(room.id);
  } else {
    room.players = room.players.filter(p => p.id !== player.id);
    if (room.players.length === 0) {
      rooms.delete(room.id);
    } else {
      broadcastRoom(room);
    }
  }
  ws.player = null;
}

function createRoom(ws, msg) {
  if (ws.player) {
    safeSend(ws, { type: 'error', message: '你已经在房间里' });
    return;
  }
  let code = randomCode();
  while (rooms.has(code)) code = randomCode();

  const player = {
    id: msg.player?.id || ('P' + Math.random().toString(36).slice(2, 7).toUpperCase()),
    name: String(msg.player?.name || '玩家').slice(0, 16),
    ready: true,
    host: true,
    ws
  };

  const room = {
    id: code,
    name: String(msg.room?.name || '逃出医院房间').trim().slice(0, 24) || '逃出医院房间',
    difficulty: String(msg.room?.difficulty || '普通'),
    max: Math.min(MAX_PLAYERS, Math.max(2, Number(msg.room?.max) || 4)),
    status: 'waiting',
    players: [player]
  };

  rooms.set(code, room);
  ws.player = player;
  safeSend(ws, { type: 'roomCreated', room: roomPublic(room), playerId: player.id });
}

function joinRoom(ws, msg) {
  if (ws.player) {
    safeSend(ws, { type: 'error', message: '你已经在房间里' });
    return;
  }
  const code = String(msg.roomId || '').trim();
  const room = rooms.get(code);
  if (!room) {
    safeSend(ws, { type: 'error', message: '房间不存在或已关闭' });
    return;
  }
  if (room.status !== 'waiting') {
    safeSend(ws, { type: 'error', message: '房间已经开始游戏' });
    return;
  }
  if (room.players.length >= room.max) {
    safeSend(ws, { type: 'error', message: '房间已满' });
    return;
  }

  const player = {
    id: msg.player?.id || ('P' + Math.random().toString(36).slice(2, 7).toUpperCase()),
    name: String(msg.player?.name || '玩家').slice(0, 16),
    ready: false,
    host: false,
    ws
  };

  room.players.push(player);
  ws.player = player;
  safeSend(ws, { type: 'joined', room: roomPublic(room), playerId: player.id });
  broadcastRoom(room);
}

function startRoom(ws) {
  const player = ws.player;
  const room = player && findRoomByPlayer(player);
  if (!room || !player.host) {
    safeSend(ws, { type: 'error', message: '只有房主可以开始游戏' });
    return;
  }
  if (room.players.length < 2) {
    safeSend(ws, { type: 'error', message: '至少需要两名玩家' });
    return;
  }
  if (!room.players.every(p => p.ready)) {
    safeSend(ws, { type: 'error', message: '还有玩家没有准备' });
    return;
  }

  room.status = 'playing';
  room.players.forEach(p => safeSend(p.ws, { type: 'start', room: roomPublic(room) }));
}

function handleMatch(ws, msg) {
  const player = {
    id: msg.player?.id || ('P' + Math.random().toString(36).slice(2, 7).toUpperCase()),
    name: String(msg.player?.name || '玩家').slice(0, 16),
    ready: true,
    host: false,
    ws,
    difficulty: String(msg.difficulty || '普通')
  };

  ws.player = player;
  const existing = matchQueue.find(p => p.difficulty === player.difficulty);
  if (!existing) {
    matchQueue.push(player);
    safeSend(ws, { type: 'matching', message: '正在匹配玩家' });
    return;
  }

  const index = matchQueue.indexOf(existing);
  matchQueue.splice(index, 1);

  let code = randomCode();
  while (rooms.has(code)) code = randomCode();

  existing.host = true;
  existing.ready = true;
  player.ready = true;

  const room = {
    id: code,
    name: '快速匹配房间',
    difficulty: player.difficulty,
    max: 2,
    status: 'waiting',
    players: [existing, player]
  };

  rooms.set(code, room);
  safeSend(existing.ws, { type: 'matchFound', room: roomPublic(room), playerId: existing.id });
  safeSend(player.ws, { type: 'matchFound', room: roomPublic(room), playerId: player.id });
  broadcastRoom(room);
}

function relayState(ws, msg) {
  const player = ws.player;
  if (!player) return;
  const room = findRoomByPlayer(player);
  if (!room || room.status !== 'playing') return;

  const payload = {
    type: 'state',
    playerId: player.id,
    x: Number(msg.x) || 0,
    z: Number(msg.z) || 0,
    a: Number(msg.a) || 0,
    run: !!msg.run,
    lamp: !!msg.lamp,
    hide: !!msg.hide,
    time: Number(msg.time) || 0
  };

  room.players.forEach(p => {
    if (p.id !== player.id) safeSend(p.ws, payload);
  });
}

wss.on('connection', ws => {
  ws.on('message', raw => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      safeSend(ws, { type: 'error', message: '无效消息' });
      return;
    }

    switch (msg.type) {
      case 'createRoom':
        createRoom(ws, msg);
        break;
      case 'roomList':
        safeSend(ws, { type: 'roomList', rooms: publicRoomList() });
        break;
      case 'joinRoom':
        joinRoom(ws, msg);
        break;
      case 'match':
        handleMatch(ws, msg);
        break;
      case 'cancelMatch': {
        const i = matchQueue.findIndex(p => p.ws === ws);
        if (i >= 0) matchQueue.splice(i, 1);
        break;
      }
      case 'ready': {
        const player = ws.player;
        const room = player && findRoomByPlayer(player);
        if (room) {
          player.ready = !!msg.ready;
          broadcastRoom(room);
        }
        break;
      }
      case 'start':
        startRoom(ws);
        break;
      case 'state':
        relayState(ws, msg);
        break;
      case 'leave':
        leaveRoom(ws);
        break;
      default:
        safeSend(ws, { type: 'error', message: '未知消息类型' });
    }
  });

  ws.on('close', () => {
    const i = matchQueue.findIndex(p => p.ws === ws);
    if (i >= 0) matchQueue.splice(i, 1);
    leaveRoom(ws);
  });

  ws.on('error', () => leaveRoom(ws));
});

setInterval(() => {
  const now = Date.now();
  for (let i = matchQueue.length - 1; i >= 0; i--) {
    if (now - (matchQueue[i].joinedAt || now) > MATCH_TIMEOUT) {
      safeSend(matchQueue[i].ws, { type: 'error', message: '匹配超时' });
      matchQueue.splice(i, 1);
    }
  }
}, 5000);

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Escape Hospital multiplayer server listening on 0.0.0.0:${PORT}`);
});
