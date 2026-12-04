const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const bcrypt = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');
const path = require('path');
const fs = require('fs');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

app.use(express.static(path.join(__dirname, 'public')));

// ==================== Хранилище ====================
const DB_FILE = path.join(__dirname, 'db.json');
let db = { users: {}, matches: {} };

if (fs.existsSync(DB_FILE)) {
    try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch (e) {}
}

function saveDb() {
    fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
}

// Онлайн-игроки: socketId -> { nick, matchId }
const onlinePlayers = new Map();
// Ник -> socketId
const nickToSocket = new Map();

// ==================== Аутентификация ====================
io.on('connection', (socket) => {
    socket.on('auth', ({ nick, password }, callback) => {
        if (!nick || !password) {
            return callback({ ok: false, error: 'Ник и пароль обязательны' });
        }
        nick = nick.trim();
        if (nick.length < 2 || nick.length > 20) {
            return callback({ ok: false, error: 'Ник: 2-20 символов' });
        }

        let user = db.users[nick.toLowerCase()];
        if (!user) {
            // Регистрация
            const hash = bcrypt.hashSync(password, 10);
            user = { nick, password: hash, wins: 0, losses: 0, draws: 0, createdAt: Date.now() };
            db.users[nick.toLowerCase()] = user;
            saveDb();
        } else {
            // Вход
            if (!bcrypt.compareSync(password, user.password)) {
                return callback({ ok: false, error: 'Неверный пароль' });
            }
        }

        // Один аккаунт = одно подключение
        if (nickToSocket.has(nick.toLowerCase())) {
            const oldSocket = io.sockets.sockets.get(nickToSocket.get(nick.toLowerCase()));
            if (oldSocket) {
                oldSocket.emit('kicked', { reason: 'Вы вошли с другого устройства' });
                oldSocket.disconnect(true);
            }
        }

        nickToSocket.set(nick.toLowerCase(), socket.id);
        onlinePlayers.set(socket.id, { nick: user.nick, matchId: null });
        socket.userNick = user.nick;
        socket.userNickLower = nick.toLowerCase();

        callback({
            ok: true,
            user: {
                nick: user.nick,
                wins: user.wins,
                losses: user.losses,
                draws: user.draws
            }
        });

        broadcastLobby();
    });

    // ==================== Создание матча ====================
    socket.on('createMatch', ({ isPrivate, password }, callback) => {
        const player = onlinePlayers.get(socket.id);
        if (!player) return callback({ ok: false, error: 'Не авторизован' });

        // Игрок уже в матче?
        if (player.matchId && db.matches[player.matchId]) {
            return callback({ ok: false, error: 'Вы уже в матче' });
        }

        // Бросаем кости: кто за белых
        const creatorIsWhite = Math.random() < 0.5;
        const matchId = uuidv4().slice(0, 8);

        const match = {
            id: matchId,
            creator: player.nick,
            creatorSocket: socket.id,
            creatorIsWhite,
            isPrivate: !!isPrivate,
            password: isPrivate ? bcrypt.hashSync(password || '', 10) : null,
            opponent: null,
            opponentSocket: null,
            createdAt: Date.now(),
            status: 'waiting', // waiting | playing | finished
            moves: [],
            fen: 'startpos',
            result: null // 'white' | 'black' | 'draw'
        };

        db.matches[matchId] = match;
        player.matchId = matchId;
        socket.join('match_' + matchId);
        saveDb();

        callback({ ok: true, matchId, isWhite: creatorIsWhite });
        broadcastLobby();
    });

    // ==================== Присоединение к матчу ====================
    socket.on('joinMatch', ({ matchId, password }, callback) => {
        const player = onlinePlayers.get(socket.id);
        if (!player) return callback({ ok: false, error: 'Не авторизован' });

        const match = db.matches[matchId];
        if (!match) return callback({ ok: false, error: 'Матч не найден' });
        if (match.status !== 'waiting') return callback({ ok: false, error: 'Матч уже начался или завершён' });
        if (match.creator === player.nick) return callback({ ok: false, error: 'Вы создатель этого матча' });
        if (match.opponent) return callback({ ok: false, error: 'Матч уже занят' });

        if (match.isPrivate) {
            if (!password || !bcrypt.compareSync(password, match.password)) {
                return callback({ ok: false, error: 'Неверный пароль матча' });
            }
        }

        // Занять место оппонента
        match.opponent = player.nick;
        match.opponentSocket = socket.id;
        match.status = 'playing';
        player.matchId = matchId;
        socket.join('match_' + matchId);
        saveDb();

        const opponentIsWhite = !match.creatorIsWhite;

        callback({ ok: true, isWhite: opponentIsWhite });

        // Уведомляем создателя
        const creatorSocket = io.sockets.sockets.get(match.creatorSocket);
        if (creatorSocket) {
            creatorSocket.emit('matchStarted', {
                opponent: player.nick,
                yourColor: match.creatorIsWhite ? 'white' : 'black'
            });
        }
        broadcastLobby();
    });

    // ==================== Ход в матче ====================
    socket.on('makeMove', ({ matchId, from, to, promotion, fen, san }, callback) => {
        const match = db.matches[matchId];
        if (!match || match.status !== 'playing') return callback?.({ ok: false });
        if (match.creatorSocket !== socket.id && match.opponentSocket !== socket.id) {
            return callback?.({ ok: false, error: 'Вы не участник' });
        }

        match.moves.push({ from, to, promotion, fen, san, at: Date.now() });
        match.fen = fen;
        saveDb();

        socket.to('match_' + matchId).emit('opponentMove', { from, to, promotion, fen, san });
        callback?.({ ok: true });
    });

    // ==================== Завершение матча ====================
    socket.on('gameOver', ({ matchId, result }) => {
        const match = db.matches[matchId];
        if (!match || match.status !== 'playing') return;

        match.status = 'finished';
        match.result = result;

        // Обновляем статистику
        const creatorUser = db.users[match.creator.toLowerCase()];
        const opponentUser = db.users[match.opponent.toLowerCase()];

        const creatorColor = match.creatorIsWhite ? 'white' : 'black';
        if (result === 'draw') {
            if (creatorUser) creatorUser.draws++;
            if (opponentUser) opponentUser.draws++;
        } else if (result === creatorColor) {
            if (creatorUser) creatorUser.wins++;
            if (opponentUser) opponentUser.losses++;
        } else {
            if (creatorUser) creatorUser.losses++;
            if (opponentUser) opponentUser.wins++;
        }
        saveDb();

        io.to('match_' + matchId).emit('gameOver', { result });
    });

    // ==================== Сдаться ====================
    socket.on('resign', ({ matchId }) => {
        const match = db.matches[matchId];
        if (!match || match.status !== 'playing') return;

        let result;
        if (socket.id === match.creatorSocket) {
            result = match.creatorIsWhite ? 'black' : 'white';
        } else if (socket.id === match.opponentSocket) {
            result = match.creatorIsWhite ? 'white' : 'black';
        } else return;

        socket.emit('gameOver', { result, reason: 'resign' });
        socket.to('match_' + matchId).emit('gameOver', { result, reason: 'resign' });
        socket.on('gameOver', () => {}); // защита от двойного
        // Переиспользуем обработчик
        const match2 = db.matches[matchId];
        match2.status = 'finished';
        match2.result = result;
        const cu = db.users[match.creator.toLowerCase()];
        const ou = db.users[match.opponent.toLowerCase()];
        const creatorColor = match.creatorIsWhite ? 'white' : 'black';
        if (result === creatorColor) {
            if (cu) cu.wins++; if (ou) ou.losses++;
        } else {
            if (cu) cu.losses++; if (ou) ou.wins++;
        }
        saveDb();
    });

    // ==================== Выход из матча ====================
    socket.on('leaveMatch', ({ matchId }) => {
        const match = db.matches[matchId];
        if (!match) return;
        const player = onlinePlayers.get(socket.id);
        if (player) player.matchId = null;
        socket.leave('match_' + matchId);

        if (match.status === 'waiting' && match.creatorSocket === socket.id) {
            delete db.matches[matchId];
        }
        saveDb();
        broadcastLobby();
    });

    // ==================== Отключение ====================
    socket.on('disconnect', () => {
        const player = onlinePlayers.get(socket.id);
        if (player) {
            if (player.matchId) {
                const match = db.matches[player.matchId];
                if (match) {
                    if (match.status === 'waiting' && match.creatorSocket === socket.id) {
                        delete db.matches[match.id];
                    } else if (match.status === 'playing') {
                        // Отключился во время игры — засчитываем поражение
                        let result;
                        if (socket.id === match.creatorSocket) {
                            result = match.creatorIsWhite ? 'black' : 'white';
                        } else {
                            result = match.creatorIsWhite ? 'white' : 'black';
                        }
                        match.status = 'finished';
                        match.result = result;
                        const cu = db.users[match.creator.toLowerCase()];
                        const ou = db.users[match.opponent.toLowerCase()];
                        const creatorColor = match.creatorIsWhite ? 'white' : 'black';
                        if (result === creatorColor) {
                            if (cu) cu.wins++; if (ou) ou.losses++;
                        } else {
                            if (cu) cu.losses++; if (ou) ou.wins++;
                        }
                        saveDb();
                        io.to('match_' + match.id).emit('gameOver', { result, reason: 'disconnect' });
                    }
                }
            }
            onlinePlayers.delete(socket.id);
        }
        if (socket.userNickLower && nickToSocket.get(socket.userNickLower) === socket.id) {
            nickToSocket.delete(socket.userNickLower);
        }
        broadcastLobby();
    });
});

// ==================== Лобби ====================
function broadcastLobby() {
    // Открытые матчи (не приватные, ожидающие)
    const openMatches = [];
    for (const m of Object.values(db.matches)) {
        if (m.status === 'waiting' && !m.isPrivate) {
            const creator = db.users[m.creator.toLowerCase()];
            openMatches.push({
                id: m.id,
                creator: m.creator,
                creatorRating: creator ? creator.wins * 3 + creator.draws : 0,
                creatorWins: creator ? creator.wins : 0,
                creatorLosses: creator ? creator.losses : 0
            });
        }
    }
    openMatches.sort((a, b) => b.creatorRating - a.creatorRating);
    io.emit('lobby', { matches: openMatches });
}

// Топ-10 игроков
function getTopPlayers() {
    const users = Object.values(db.users).map(u => ({
        nick: u.nick,
        wins: u.wins,
        losses: u.losses,
        draws: u.draws,
        rating: u.wins * 3 + u.draws
    }));
    users.sort((a, b) => b.rating - a.rating || b.wins - a.wins);
    return users.slice(0, 10);
}

// Периодическая рассылка лобби
setInterval(broadcastLobby, 3000);

app.get('/api/top', (req, res) => res.json(getTopPlayers()));

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Сервер запущен: http://localhost:${PORT}`));