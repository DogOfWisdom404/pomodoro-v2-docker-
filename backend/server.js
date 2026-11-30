const express = require('express');
const { Pool } = require('pg');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json());

// Σύνδεση με την PostgreSQL μέσω Docker
const pool = new Pool({
    user: process.env.DB_USER || 'postgres',
    host: process.env.DB_HOST || 'db',
    database: process.env.DB_NAME || 'pomodoro',
    password: process.env.DB_PASSWORD || 'password',
    port: 5432,
});

// --- ΑΥΤΟΜΑΤΗ ΔΗΜΙΟΥΡΓΙΑ ΠΙΝΑΚΩΝ ---
pool.query(`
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
`).then(() => console.log("✅ Database tables are ready.")).catch(err => console.error("❌ Error creating tables", err));

// --- AUTH ENDPOINTS (LOGIN/REGISTER) ---
app.post('/api/register', async (req, res) => {
    const { username, password } = req.body;
    try {
        const result = await pool.query(
            'INSERT INTO users (username, password) VALUES ($1, $2) RETURNING id, username',
            [username, password]
        );
        await pool.query('INSERT INTO stats (user_id) VALUES ($1)', [result.rows[0].id]);
        res.json(result.rows[0]);
    } catch (err) {
        res.status(400).json({ error: 'Το Username υπάρχει ήδη ή έγινε λάθος.' });
    }
});

app.post('/api/login', async (req, res) => {
    const { username, password } = req.body;
    try {
        const result = await pool.query(
            'SELECT id, username FROM users WHERE username = $1 AND password = $2',
            [username, password]
        );
        if (result.rows.length > 0) res.json(result.rows[0]);
        else res.status(401).json({ error: 'Λάθος Username ή Password.' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// --- MIDDLEWARE ΓΙΑ ΕΛΕΓΧΟ ΧΡΗΣΤΗ ---
app.use('/api', (req, res, next) => {
    if (req.path === '/login' || req.path === '/register') return next();
    const userId = req.headers['user-id'];
    if (!userId) return res.status(401).json({ error: 'Δεν είστε συνδεδεμένοι' });
    req.userId = userId;
    next();
});

// --- TASKS ENDPOINTS ---
app.get('/api/tasks', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM tasks WHERE user_id = $1 ORDER BY id ASC', [req.userId]);
        res.json(result.rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/tasks', async (req, res) => {
    try {
        const result = await pool.query('INSERT INTO tasks (title, user_id) VALUES ($1, $2) RETURNING *', [req.body.title, req.userId]);
        res.json(result.rows[0]);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/tasks/:id', async (req, res) => {
    try {
        await pool.query('UPDATE tasks SET completed = $1 WHERE id = $2 AND user_id = $3', [req.body.completed, req.params.id, req.userId]);
        if (req.body.completed) {
            await pool.query('INSERT INTO daily_stats (user_id, date, tasks_completed) VALUES ($1, CURRENT_DATE, 1) ON CONFLICT (user_id, date) DO UPDATE SET tasks_completed = daily_stats.tasks_completed + 1', [req.userId]);
        }
        res.json({ message: 'Task updated' });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/tasks/:id', async (req, res) => {
    try {
        await pool.query('DELETE FROM tasks WHERE id = $1 AND user_id = $2', [req.params.id, req.userId]);
        res.json({ message: 'Task deleted' });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// --- STATS ENDPOINTS ---
app.get('/api/stats', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM stats WHERE user_id = $1', [req.userId]);
        res.json(result.rows[0] || { sessions: 0, focus_time: 0, pauses: 0, breaks: 0 });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/stats', async (req, res) => {
    try {
        const { sessions, focus_time, pauses, breaks } = req.body;
        await pool.query(`UPDATE stats SET sessions = sessions + $1, focus_time = focus_time + $2, pauses = pauses + $3, breaks = breaks + $4 WHERE user_id = $5`, [sessions || 0, focus_time || 0, pauses || 0, breaks || 0, req.userId]);
        if (focus_time) {
            await pool.query(`INSERT INTO daily_stats (user_id, date, focus_time) VALUES ($1, CURRENT_DATE, $2) ON CONFLICT (user_id, date) DO UPDATE SET focus_time = daily_stats.focus_time + $2`, [req.userId, focus_time]);
        }
        res.json({ message: 'Stats updated' });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/stats/reset', async (req, res) => {
    try {
        await pool.query('UPDATE stats SET sessions = 0, focus_time = 0, pauses = 0, breaks = 0 WHERE user_id = $1', [req.userId]);
        res.json({ message: 'Stats reset' });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/daily_stats', async (req, res) => {
    try {
        const result = await pool.query(`SELECT TO_CHAR(date, 'DD/MM') as display_date, focus_time, tasks_completed FROM daily_stats WHERE user_id = $1 ORDER BY date DESC LIMIT 7`, [req.userId]);
        res.json(result.rows.reverse());
    } catch (err) { res.status(500).json({ error: err.message }); }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`🚀 Server running on port ${PORT}`);
});

// --- LEADERBOARD ENDPOINT ---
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
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});