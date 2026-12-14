const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const { Pool, Client } = require('pg');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cookieParser = require('cookie-parser');
const rateLimit = require('express-rate-limit');

// ---------------------------------------------------------------------------
// Configuration
// Secrets can come from a file (Docker secrets: <NAME>_FILE=/run/secrets/...)
// or from a plain environment variable (convenient for local development).
// ---------------------------------------------------------------------------
function readSecret(name, fallback) {
    const file = process.env[`${name}_FILE`];
    if (file) return fs.readFileSync(file, 'utf8').trim();
    return process.env[name] || fallback;
}

const JWT_SECRET = readSecret('JWT_SECRET');
if (!JWT_SECRET || JWT_SECRET.length < 16) {
    // Every replica must share the SAME secret, otherwise a token issued by one
    // replica would be rejected by another. So we refuse to start without one.
    console.error('❌ JWT_SECRET (or JWT_SECRET_FILE) is missing or shorter than 16 characters.');
    process.exit(1);
}

const COOKIE_NAME = 'pomodoro_token';
const SESSION_DAYS = 7;
const COOKIE_SECURE = process.env.COOKIE_SECURE === 'true'; // set to true behind HTTPS
const BCRYPT_ROUNDS = 10;

// ---------------------------------------------------------------------------
// Database access with automatic primary discovery.
//
// DB_HOSTS lists every PostgreSQL node (e.g. "db1,db2"). Exactly one of them is
// the writable primary; the others are read-only replicas. We connect to
// whichever node answers pg_is_in_recovery() = false. If the primary dies and an
// operator promotes a replica, the next failed query makes us look again and
// we move to the new primary without restarting the backend.
// ---------------------------------------------------------------------------
const DB_HOSTS = (process.env.DB_HOSTS || process.env.DB_HOST || 'db')
    .split(',').map((h) => h.trim()).filter(Boolean);

const dbConfig = {
    user: process.env.DB_USER || 'postgres',
    database: process.env.DB_NAME || 'pomodoro',
    password: readSecret('DB_PASSWORD', 'password'),
    port: Number(process.env.DB_PORT) || 5432,
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Errors that mean "this connection/node is gone or no longer writable".
const RETRYABLE_CODES = new Set([
    'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'ECONNRESET', 'EHOSTUNREACH',
    '57P01', '57P02', '57P03',   // server shutting down / crashed / starting up
    '08000', '08003', '08006',   // connection failures
    '25006',                     // "cannot execute ... in a read-only transaction" (we hit a replica)
]);
const isRetryable = (err) =>
    RETRYABLE_CODES.has(err.code) ||
    /Connection terminated|timeout exceeded when trying to connect/i.test(err.message || '');

let activePool = null;
let discovering = null;

async function findPrimary() {
    for (const host of DB_HOSTS) {
        const probe = new Client({ ...dbConfig, host, connectionTimeoutMillis: 2000 });
        try {
            await probe.connect();
            const { rows } = await probe.query('SELECT pg_is_in_recovery() AS replica');
            await probe.end();
            if (!rows[0].replica) return host;
        } catch (err) {
            await probe.end().catch(() => {});
        }
    }
    return null;
}

function getPool() {
    if (activePool) return Promise.resolve(activePool);
    if (!discovering) {
        discovering = (async () => {
            const host = await findPrimary();
            if (!host) throw Object.assign(
                new Error(`no writable PostgreSQL primary found among: ${DB_HOSTS.join(', ')}`),
                { code: 'ECONNREFUSED' });
            const p = new Pool({
                ...dbConfig, host, max: 10,
                connectionTimeoutMillis: 3000,
                statement_timeout: 8000,   // never hang forever (e.g. waiting for a missing sync replica)
            });
            p.on('error', (err) => console.error('pg pool error:', err.message));
            activePool = p;
            console.log(`🗄️  Using PostgreSQL primary: ${host}`);
            return p;
        })().finally(() => { discovering = null; });
    }
    return discovering;
}

function dropPool() {
    const p = activePool;
    activePool = null;
    if (p) p.end().catch(() => {});
}

// Retry a few times, re-discovering the primary in between.
async function withPrimary(action) {
    for (let attempt = 0; ; attempt++) {
        try {
            return await action(await getPool());
        } catch (err) {
            if (attempt < 3 && isRetryable(err)) {
                console.warn(`⚠️  database error (${err.code || err.message}), looking for the primary again...`);
                dropPool();
                await sleep(500 * (attempt + 1));
                continue;
            }
            throw err;
        }
    }
}

// Drop-in replacement for a pg Pool as used by the routes below.
const pool = {
    query: (text, params) => withPrimary((p) => p.query(text, params)),
    connect: () => withPrimary((p) => p.connect()),
    end: async () => { const p = activePool; activePool = null; if (p) await p.end(); },
};

const app = express();
app.set('trust proxy', 1); // we sit behind the nginx frontend (needed for per-client rate limiting)
app.use(express.json({ limit: '10kb' }));
app.use(cookieParser());

// ---------------------------------------------------------------------------
// Database schema (created once, safely, even with several replicas starting)
// ---------------------------------------------------------------------------
const SCHEMA_SQL = `
    CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        username VARCHAR(50) UNIQUE NOT NULL,
        password VARCHAR(255) NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tasks (
        id SERIAL PRIMARY KEY,
        user_id INT REFERENCES users(id) ON DELETE CASCADE,
        title VARCHAR(255) NOT NULL,
        completed BOOLEAN DEFAULT FALSE
    );
    CREATE TABLE IF NOT EXISTS stats (
        user_id INT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        sessions INT DEFAULT 0,
        focus_time INT DEFAULT 0,
        pauses INT DEFAULT 0,
        breaks INT DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS daily_stats (
        id SERIAL PRIMARY KEY,
        user_id INT REFERENCES users(id) ON DELETE CASCADE,
        date DATE DEFAULT CURRENT_DATE,
        focus_time INT DEFAULT 0,
        tasks_completed INT DEFAULT 0,
        UNIQUE(user_id, date)
    );
`;

async function initDb() {
    // The database container may still be starting: retry instead of giving up.
    for (let attempt = 1; ; attempt++) {
        let client;
        try {
            client = await pool.connect();
            // Advisory lock: with 3 replicas booting at once, only one runs the schema at a time.
            await client.query('SELECT pg_advisory_lock(727274)');
            try {
                // "synchronous_commit = local": creating the schema must not wait for a
                // replica that may not be attached yet during the very first boot.
                await client.query('BEGIN');
                await client.query('SET LOCAL synchronous_commit = local');
                await client.query(SCHEMA_SQL);
                await client.query('COMMIT');
            } catch (err) {
                await client.query('ROLLBACK').catch(() => {});
                throw err;
            } finally {
                await client.query('SELECT pg_advisory_unlock(727274)');
            }
            console.log('✅ Database tables are ready.');
            return;
        } catch (err) {
            console.error(`⏳ Database not ready (attempt ${attempt}): ${err.message}`);
            await sleep(Math.min(attempt * 1000, 5000));
        } finally {
            if (client) client.release();
        }
    }
}

// Optional demo account (documented in the README) so the app can be tried right away.
async function seedDemoUser() {
    const username = process.env.DEMO_USER;
    const password = process.env.DEMO_PASSWORD;
    if (!username || !password) return;
    const hash = await bcrypt.hash(password, BCRYPT_ROUNDS);
    const result = await pool.query(
        'INSERT INTO users (username, password) VALUES ($1, $2) ON CONFLICT (username) DO NOTHING RETURNING id',
        [username, hash]
    );
    if (result.rows.length > 0) {
        await pool.query('INSERT INTO stats (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [result.rows[0].id]);
        console.log(`👤 Demo user "${username}" created.`);
    }
}

// ---------------------------------------------------------------------------
// Auth helpers
// ---------------------------------------------------------------------------
const USERNAME_RE = /^[A-Za-z0-9_.-]{3,30}$/;
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', BCRYPT_ROUNDS); // equalises timing for unknown users

function issueSession(res, user) {
    const token = jwt.sign({ sub: user.id, username: user.username }, JWT_SECRET, {
        expiresIn: `${SESSION_DAYS}d`,
    });
    res.cookie(COOKIE_NAME, token, {
        httpOnly: true,            // not readable from JavaScript (limits XSS damage)
        sameSite: 'lax',           // not sent on cross-site POSTs (CSRF protection)
        secure: COOKIE_SECURE,
        maxAge: SESSION_DAYS * 24 * 60 * 60 * 1000,
        path: '/',
    });
}

function safeEqual(a, b) {
    const ab = Buffer.from(String(a));
    const bb = Buffer.from(String(b));
    return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 30,                       // 30 login/register attempts per IP per 15 minutes
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Πάρα πολλές προσπάθειες. Δοκιμάστε ξανά αργότερα.' },
});

// ---------------------------------------------------------------------------
// Public endpoints
// ---------------------------------------------------------------------------
app.get('/api/health', async (req, res) => {
    try {
        await pool.query('SELECT 1');
        res.json({ status: 'ok' });
    } catch (err) {
        res.status(503).json({ status: 'db_unavailable' });
    }
});

app.post('/api/register', authLimiter, async (req, res) => {
    const { username, password } = req.body || {};
    if (typeof username !== 'string' || !USERNAME_RE.test(username)) {
        return res.status(400).json({ error: 'Το Username πρέπει να έχει 3-30 χαρακτήρες (γράμματα, αριθμούς, . _ -).' });
    }
    if (typeof password !== 'string' || password.length < 8 || Buffer.byteLength(password) > 72) {
        return res.status(400).json({ error: 'Ο κωδικός πρέπει να έχει τουλάχιστον 8 χαρακτήρες.' });
    }

    const client = await pool.connect();
    try {
        const hash = await bcrypt.hash(password, BCRYPT_ROUNDS);
        await client.query('BEGIN');
        const result = await client.query(
            'INSERT INTO users (username, password) VALUES ($1, $2) RETURNING id, username',
            [username, hash]
        );
        await client.query('INSERT INTO stats (user_id) VALUES ($1)', [result.rows[0].id]);
        await client.query('COMMIT');
        issueSession(res, result.rows[0]);
        res.status(201).json(result.rows[0]);
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        if (err.code === '23505') return res.status(409).json({ error: 'Το Username υπάρχει ήδη.' });
        console.error('register failed:', err);
        res.status(500).json({ error: 'Σφάλμα διακομιστή.' });
    } finally {
        client.release();
    }
});

app.post('/api/login', authLimiter, async (req, res) => {
    const { username, password } = req.body || {};
    if (typeof username !== 'string' || typeof password !== 'string' || password.length > 200) {
        return res.status(400).json({ error: 'Λάθος Username ή Password.' });
    }
    try {
        const result = await pool.query('SELECT id, username, password FROM users WHERE username = $1', [username]);
        const user = result.rows[0];
        let ok = false;

        if (!user) {
            await bcrypt.compare(password, DUMMY_HASH); // same work whether or not the user exists
        } else if (user.password.startsWith('$2')) {
            ok = await bcrypt.compare(password, user.password);
        } else {
            // Legacy account created before hashing was introduced: compare once,
            // then silently upgrade the stored password to a bcrypt hash.
            ok = safeEqual(password, user.password);
            if (ok) {
                const hash = await bcrypt.hash(password, BCRYPT_ROUNDS);
                await pool.query('UPDATE users SET password = $1 WHERE id = $2', [hash, user.id]);
            }
        }

        if (!ok) return res.status(401).json({ error: 'Λάθος Username ή Password.' });
        issueSession(res, user);
        res.json({ id: user.id, username: user.username });
    } catch (err) {
        console.error('login failed:', err);
        res.status(500).json({ error: 'Σφάλμα διακομιστή.' });
    }
});

app.post('/api/logout', (req, res) => {
    res.clearCookie(COOKIE_NAME, { path: '/', httpOnly: true, sameSite: 'lax', secure: COOKIE_SECURE });
    res.json({ message: 'Logged out' });
});

// ---------------------------------------------------------------------------
// Authentication middleware: everything below needs a valid signed session cookie.
// The user id comes from the verified token, never from a client-supplied header.
// ---------------------------------------------------------------------------
app.use('/api', (req, res, next) => {
    const token = req.cookies && req.cookies[COOKIE_NAME];
    if (!token) return res.status(401).json({ error: 'Δεν είστε συνδεδεμένοι' });
    try {
        const payload = jwt.verify(token, JWT_SECRET);
        req.userId = payload.sub;
        req.username = payload.username;
        next();
    } catch (err) {
        res.status(401).json({ error: 'Η σύνδεση έληξε. Κάντε ξανά login.' });
    }
});

app.get('/api/me', (req, res) => {
    res.json({ id: req.userId, username: req.username });
});

const serverError = (res, err) => {
    console.error(err);
    res.status(500).json({ error: 'Σφάλμα διακομιστή.' });
};

// --- TASKS ---
app.get('/api/tasks', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM tasks WHERE user_id = $1 ORDER BY id ASC', [req.userId]);
        res.json(result.rows);
    } catch (err) { serverError(res, err); }
});

app.post('/api/tasks', async (req, res) => {
    const title = typeof req.body.title === 'string' ? req.body.title.trim() : '';
    if (!title || title.length > 255) return res.status(400).json({ error: 'Μη έγκυρος τίτλος.' });
    try {
        const result = await pool.query('INSERT INTO tasks (title, user_id) VALUES ($1, $2) RETURNING *', [title, req.userId]);
        res.status(201).json(result.rows[0]);
    } catch (err) { serverError(res, err); }
});

app.put('/api/tasks/:id', async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || typeof req.body.completed !== 'boolean') {
        return res.status(400).json({ error: 'Μη έγκυρο αίτημα.' });
    }
    try {
        const updated = await pool.query(
            'UPDATE tasks SET completed = $1 WHERE id = $2 AND user_id = $3',
            [req.body.completed, id, req.userId]
        );
        if (updated.rowCount === 0) return res.status(404).json({ error: 'Δεν βρέθηκε.' });
        if (req.body.completed) {
            await pool.query('INSERT INTO daily_stats (user_id, date, tasks_completed) VALUES ($1, CURRENT_DATE, 1) ON CONFLICT (user_id, date) DO UPDATE SET tasks_completed = daily_stats.tasks_completed + 1', [req.userId]);
        }
        res.json({ message: 'Task updated' });
    } catch (err) { serverError(res, err); }
});

app.delete('/api/tasks/:id', async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Μη έγκυρο αίτημα.' });
    try {
        await pool.query('DELETE FROM tasks WHERE id = $1 AND user_id = $2', [id, req.userId]);
        res.json({ message: 'Task deleted' });
    } catch (err) { serverError(res, err); }
});

// --- STATS ---
app.get('/api/stats', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM stats WHERE user_id = $1', [req.userId]);
        res.json(result.rows[0] || { sessions: 0, focus_time: 0, pauses: 0, breaks: 0 });
    } catch (err) { serverError(res, err); }
});

app.put('/api/stats', async (req, res) => {
    // Only accept small non-negative whole numbers so nobody can post absurd values.
    const num = (v) => (Number.isInteger(v) && v >= 0 && v <= 86400 ? v : 0);
    const sessions = num(req.body.sessions);
    const focus_time = num(req.body.focus_time);
    const pauses = num(req.body.pauses);
    const breaks = num(req.body.breaks);
    try {
        await pool.query(
            'UPDATE stats SET sessions = sessions + $1, focus_time = focus_time + $2, pauses = pauses + $3, breaks = breaks + $4 WHERE user_id = $5',
            [sessions, focus_time, pauses, breaks, req.userId]
        );
        if (focus_time) {
            await pool.query('INSERT INTO daily_stats (user_id, date, focus_time) VALUES ($1, CURRENT_DATE, $2) ON CONFLICT (user_id, date) DO UPDATE SET focus_time = daily_stats.focus_time + $2', [req.userId, focus_time]);
        }
        res.json({ message: 'Stats updated' });
    } catch (err) { serverError(res, err); }
});

app.post('/api/stats/reset', async (req, res) => {
    try {
        await pool.query('UPDATE stats SET sessions = 0, focus_time = 0, pauses = 0, breaks = 0 WHERE user_id = $1', [req.userId]);
        res.json({ message: 'Stats reset' });
    } catch (err) { serverError(res, err); }
});

app.get('/api/daily_stats', async (req, res) => {
    try {
        const result = await pool.query("SELECT TO_CHAR(date, 'DD/MM') as display_date, focus_time, tasks_completed FROM daily_stats WHERE user_id = $1 ORDER BY date DESC LIMIT 7", [req.userId]);
        res.json(result.rows.reverse());
    } catch (err) { serverError(res, err); }
});

// --- LEADERBOARD ---
app.get('/api/leaderboard', async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT u.username, s.focus_time, s.sessions
            FROM users u
            JOIN stats s ON u.id = s.user_id
            WHERE s.focus_time > 0
            ORDER BY s.focus_time DESC
            LIMIT 10
        `);
        res.json(result.rows);
    } catch (err) { serverError(res, err); }
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------
const PORT = process.env.PORT || 3000;
let server;

(async () => {
    await initDb();
    await seedDemoUser().catch((err) => console.error('Demo user seed failed:', err.message));
    server = app.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));
})();

// Swarm sends SIGTERM during rolling updates: finish in-flight requests, then exit.
process.on('SIGTERM', () => {
    console.log('SIGTERM received, shutting down...');
    const done = () => pool.end().finally(() => process.exit(0));
    if (server) server.close(done); else done();
});
