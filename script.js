// Who is logged in. This is only UI state: the real session is a signed,
// httpOnly cookie set by the server, which JavaScript cannot read or forge.
let currentUserId = null;
let currentUsername = null;

// The API is served from the same origin (nginx forwards /api to the backend).
const BACKEND_URL = "";
const API_URL = BACKEND_URL + "/api/tasks";
const STATS_API_URL = BACKEND_URL + "/api/stats";

// fetch() wrapper for API calls: if the server says our session is no longer
// valid (401) while we think we are logged in, drop back to guest mode.
async function apiFetch(url, options) {
    const res = await fetch(url, options);
    if (res.status === 401 && currentUserId) {
        sessionExpired();
    }
    return res;
}

function sessionExpired() {
    logout(false);
    alert('Η σύνδεσή σας έληξε. Παρακαλώ κάντε ξανά login.');
}

// Escape user-provided text before putting it into innerHTML (prevents XSS).
function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, function (c) {
        return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
}

// On page load: ask the server whether our cookie is still a valid session.
async function restoreSession() {
    try {
        const res = await fetch(BACKEND_URL + '/api/me');
        if (res.ok) {
            const me = await res.json();
            currentUserId = me.id;
            currentUsername = me.username;
        }
    } catch (err) {
        console.warn('Could not reach the server to restore the session.');
    }
    updateAuthUI();
    fetchTasks();
    fetchDatabaseStats();
}

// --- CHART SETUP ---
let progressChart = null;

async function loadChart() {
    if (!currentUserId) {
        if (progressChart) {
            progressChart.destroy();
            progressChart = null;
        }
        return;
    }

    try {
        const chartUrl = API_URL.replace('/tasks', '/daily_stats');
        
        const res = await apiFetch(chartUrl, {
            credentials: 'same-origin'
        });
        const data = await res.json();
        
        if (!data || data.length === 0) return;

        const labels = data.map(d => d.display_date);
        const focusData = data.map(d => Math.round(d.focus_time / 60)); 
        const tasksData = data.map(d => d.tasks_completed);

        const ctx = document.getElementById('analyticsChart');
        if (!ctx) return;

        if (progressChart) progressChart.destroy();
        
        progressChart = new Chart(ctx.getContext('2d'), {
            type: 'bar',
            data: {
                labels: labels,
                datasets: [
                    {
                        label: 'Χρόνος (Λεπτά)',
                        data: focusData,
                        backgroundColor: 'rgba(255, 71, 87, 0.7)',
                        borderColor: 'rgba(255, 71, 87, 1)',
                        borderWidth: 1,
                        borderRadius: 4
                    },
                    {
                        label: 'Tasks',
                        data: tasksData,
                        backgroundColor: 'rgba(108, 92, 231, 0.7)',
                        borderColor: 'rgba(108, 92, 231, 1)',
                        borderWidth: 1,
                        borderRadius: 4
                    }
                ]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false, // fill the .chart-wrap box at any screen size
                scales: {
                    y: { beginAtZero: true, ticks: { color: '#a0a0b8' }, grid: { color: 'rgba(255,255,255,0.05)' } },
                    x: { ticks: { color: '#a0a0b8' }, grid: { display: false } }
                },
                plugins: {
                    legend: { labels: { color: '#f0f0f5' } }
                }
            }
        });
    } catch (e) {
        console.error('Failed to load chart', e);
    }
}

async function handleAuth(action) {
    const user = document.getElementById('authUsername').value.trim();
    const pass = document.getElementById('authPassword').value.trim();
    
    if (!user || !pass) {
        document.getElementById('authMessage').textContent = 'Συμπληρώστε τα πεδία!';
        return;
    }

    try {
        const res = await fetch(`${BACKEND_URL}/api/${action}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: user, password: pass })
        });
        
        const data = await res.json();
        if (res.ok) {
            currentUserId = data.id;
            currentUsername = data.username;
            updateAuthUI();
            closeAuthModal();
            fetchTasks();
            fetchDatabaseStats();
        } else {
            document.getElementById('authMessage').textContent = data.error;
        }
    } catch (err) {
        document.getElementById('authMessage').textContent = 'Σφάλμα σύνδεσης.';
    }
}

function logout(callServer = true) {
    if (callServer) fetch(BACKEND_URL + '/api/logout', { method: 'POST' }).catch(() => {});
    currentUserId = null;
    currentUsername = null;
    updateAuthUI();
    
    // Καθαρισμός δεδομένων από την οθόνη
    document.getElementById('taskList').innerHTML = ''; 
    document.getElementById('sessionsCompleted').textContent = '0';
    document.getElementById('breaksTaken').textContent = '0';
    document.getElementById('pausesTaken').textContent = '0';
    document.getElementById('focusTime').textContent = '0h 0m';
    
    // Επιστροφή στην αρχική καρτέλα (Timer) ώστε να μην ξεμείνει στο κρυμμένο Leaderboard
    showTab('timerSection');
}

function updateAuthUI() {
    const leaderboardBtn = document.getElementById('leaderboardTabBtn');
    
    if (currentUserId) {
        document.getElementById('guestMenu').style.display = 'none';
        document.getElementById('loggedInMenu').style.display = 'flex';
        document.getElementById('currentUsernameText').textContent = currentUsername;
        
        // Εμφάνιση του Leaderboard
        if (leaderboardBtn) leaderboardBtn.style.display = 'inline-block';
    } else {
        document.getElementById('guestMenu').style.display = 'block';
        document.getElementById('loggedInMenu').style.display = 'none';
        
        // Απόκρυψη του Leaderboard
        if (leaderboardBtn) leaderboardBtn.style.display = 'none';
    }
}

// Κάλεσε το updateAuthUI() όταν φορτώνει η σελίδα (μέσα στο DOMContentLoaded)
document.addEventListener('DOMContentLoaded', function() {
    updateAuthUI();
    // ... τα υπόλοιπα που είχες εδώ
});

function openAuthModal() {
    document.getElementById('authModal').style.display = 'flex';
}

function closeAuthModal() {
    document.getElementById('authModal').style.display = 'none';
    document.getElementById('authMessage').textContent = ''; // Καθαρίζει τυχόν μηνύματα λάθους
}

const state = {
    timer: {
        mode: 'work',
        timeLeft: 25 * 60,
        isRunning: false,
        workDuration: 25,
        breakDuration: 5
    },
    music: {
        playlist: [],
        currentTrack: 0,
        isPlaying: false,
        isLooping: false,
        volume: 50
    },
    stats: {
        sessionsCompleted: 0,
        totalFocusTime: 0
    }
};

let audioPlayer;

// Tab system
function showTab(tabId) {
    // Κρύβει όλα τα sections, συμπεριλαμβανομένου και του νέου .tasks-section
    document.querySelectorAll('.timer-section, .settings-section, .music-section, .stats-section, .tasks-section').forEach(function(el) {
        el.classList.add('hidden');
    });
    // Εμφανίζει αυτό που επιλέξαμε
    var target = document.getElementById(tabId);
    if (target) target.classList.remove('hidden');
    // Ανανεώνει το ποιο κουμπί φαίνεται πατημένο
    document.querySelectorAll('.tab-btn').forEach(function(btn) {
        var val = btn.getAttribute('data-tab');
        btn.classList.toggle('active', tabId.indexOf(val) !== -1);
    });
}

// Timer functions
function updateTimerDisplay() {
    var minutes = Math.floor(state.timer.timeLeft / 60);
    var seconds = state.timer.timeLeft % 60;
    var display = document.getElementById('timerDisplay');
    if (display) {
        display.textContent = String(minutes).padStart(2, '0') + ':' + String(seconds).padStart(2, '0');
    }
}

function updateModeDisplay() {
    var modeEl = document.getElementById('timerMode');
    if (modeEl) {
        modeEl.textContent = state.timer.mode.toUpperCase();
        if (state.timer.mode === 'break') {
            modeEl.className = 'timer-mode break-mode';
        } else {
            modeEl.className = 'timer-mode';
        }
    }
}

function setStateTimer(mode) {
    state.timer.mode = mode;
    var dur = mode === 'work' ? state.timer.workDuration : state.timer.breakDuration;
    state.timer.timeLeft = dur * 60;
    
    // ΝΕΟ: Αποθηκεύουμε τον αρχικό χρόνο αυτού του συγκεκριμένου session
    // ώστε αν αλλάξουν τα settings να μην επηρεαστεί η καταγραφή.
    state.timer.sessionTotalTime = dur * 60; 
    
    updateTimerDisplay();
    updateModeDisplay();
}

function startTimer() {
    if (!state.timer.isRunning) {
        state.timer.isRunning = true;
        document.getElementById('btnIcon').textContent = '\u23F8';
        document.getElementById('btnText').textContent = 'Pause';
        runTimer();
    }
}

function runTimer() {
    if (!state.timer.isRunning) return;
    state.timer.timeLeft--;
    updateTimerDisplay();
    
    if (state.timer.timeLeft <= 0) {
        // Ήχος λήξης (με μειωμένη ένταση στο 20%)
        var alertSound = new Audio('assets/Popular Alarm Clock Sound Effect.mp3');
        alertSound.volume = 0.2; 
        alertSound.play().catch(function(e) { console.warn('Sound playback failed:', e); });

        // ΔΙΟΡΘΩΣΗ: Διαχωρισμός Work και Break
        if (state.timer.mode === 'work') {
            // Τελείωσε το Work. Στέλνουμε 1 session και τον ακριβή χρόνο που κράτησε.
            updateDatabaseStats({ 
                sessions: 1, 
                focus_time: state.timer.sessionTotalTime 
            });
            state.timer.mode = 'break';
        } else {
            // Τελείωσε το Break. Απλά καταγράφουμε το διάλειμμα.
            updateDatabaseStats({ breaks: 1 });
            state.timer.mode = 'work';
        }
        
        // Προετοιμασία επόμενου session
        setStateTimer(state.timer.mode);
    }
    
    setTimeout(runTimer, 1000);
}

function pauseTimer() {
    state.timer.isRunning = false;
    document.getElementById('btnIcon').textContent = '\u25B6';
    document.getElementById('btnText').textContent = 'Start';
    
    // ΝΕΟ: Ενημέρωση της βάσης για την παύση
    updateDatabaseStats({ pauses: 1 });
}

toggleTimer = function() {
    if (state.timer.isRunning) {
        pauseTimer();
    } else {
        startTimer();
    }
};

function resetTimer() {
    state.timer.isRunning = false;
    setStateTimer('work');
    document.getElementById('btnIcon').textContent = '\u25B6';
    document.getElementById('btnText').textContent = 'Start';
}

function skipSession() {
    if (state.timer.mode === 'work') {
        setStateTimer('break');
        startTimer();
    } else if (state.timer.mode === 'break') {
        setStateTimer('work');
        startTimer();
    }
}

// Stats functions
toggleStats = function() {
    // Switch to the Analytics tab
    showTab('analyticsSection');
};

function updateStatsDisplay() {
    // Αντί να διαβάζει τα τοπικά μηδενικά, καλεί κατευθείαν τη βάση
    fetchDatabaseStats();
}

async function resetStats() {
    try {
        // Στέλνει εντολή στο backend να μηδενίσει την PostgreSQL
        await apiFetch(`${STATS_API_URL}/reset`, { method: 'POST' });
        // Φορτώνει τα νέα (μηδενισμένα) δεδομένα στο UI
        fetchDatabaseStats();
    } catch (err) {
        console.error('Failed to reset stats', err);
    }
}

// Music functions

function toggleLoop() {
    state.music.isLooping = !state.music.isLooping;
    if (audioPlayer) {
        audioPlayer.loop = state.music.isLooping;
    }
    var btn = document.getElementById('loopBtn');
    if (btn) {
        btn.classList.toggle('active', state.music.isLooping);
    }
}

function initMusic() {
    audioPlayer = document.getElementById('audioPlayer');
    if (!audioPlayer) {
        console.warn('No audio element found');
        return;
    }
    audioPlayer.volume = state.music.volume / 100;
    audioPlayer.addEventListener('ended', function() {
        if (state.music.playlist.length > 0) {
            var n = (state.music.currentTrack + 1) % state.music.playlist.length;
            playTrack(n);
        }
    });

    // Update playbar as music plays
    audioPlayer.addEventListener('timeupdate', function() {
        updateProgress();
    });

    // Set duration once metadata loads
    audioPlayer.addEventListener('loadedmetadata', function() {
        document.getElementById('durationTime').textContent = formatTime(audioPlayer.duration);
    });
}

function loadAudioFile(file) {
    var url = URL.createObjectURL(file);
    state.music.playlist.push({
        name: file.name.replace(/\.[^/.]+$/, ''),
        url: url
    });
    updatePlaylist();
    if (state.music.playlist.length === 1) {
        playTrack(0);
    }
}

// Load a track into the player without starting it
function cueTrack(idx) {
    state.music.currentTrack = idx;
    audioPlayer.src = state.music.playlist[idx].url;
    updateNowPlaying();
    updatePlayIcon();
    updatePlaylist();
}

function playTrack(idx) {
    if (idx < 0 || idx >= state.music.playlist.length) return;
    state.music.currentTrack = idx;
    var track = state.music.playlist[idx];
    audioPlayer.src = track.url;
    audioPlayer.volume = state.music.volume / 100;
    audioPlayer.play().catch(function() {});
    state.music.isPlaying = true;
    updateNowPlaying();
    updatePlayIcon();
    updatePlaylist();
}

function toggleMusic() {
    if (!audioPlayer) return;
    if (state.music.playlist.length === 0) {
        document.getElementById('audioInput').click();
        return;
    }
    if (!state.music.isPlaying) {
        audioPlayer.play().catch(function() {});
        state.music.isPlaying = true;
    } else {
        audioPlayer.pause();
        state.music.isPlaying = false;
    }
    updatePlayIcon();
}

function updatePlayIcon() {
    var btn = document.getElementById('playPauseBtn');
    if (btn) btn.textContent = state.music.isPlaying ? '\u23F8' : '\u25B6';
}

function prevTrack() {
    if (state.music.playlist.length > 0) {
        var n = (state.music.currentTrack - 1 + state.music.playlist.length) % state.music.playlist.length;
        playTrack(n);
    }
}

function nextTrack() {
    if (state.music.playlist.length > 0) {
        var n = (state.music.currentTrack + 1) % state.music.playlist.length;
        playTrack(n);
    }
}

function setVolume(value) {
    state.music.volume = parseInt(value);
    if (audioPlayer) audioPlayer.volume = parseInt(value) / 100;
}

function formatTime(seconds) {
    var m = Math.floor(seconds / 60);
    var s = Math.floor(seconds % 60);
    return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
}

function updateProgress() {
    if (!audioPlayer) return;
    var current = audioPlayer.currentTime;
    var total = audioPlayer.duration || 0;
    
    document.getElementById('currentTime').textContent = formatTime(current);
    
    if (total > 0) {
        var pct = (current / total) * 100;
        document.getElementById('progressSlider').value = pct;
    }
}

function seekTrack(value) {
    if (!audioPlayer) return;
    var total = audioPlayer.duration || 0;
    var seekTo = (value / 100) * total;
    audioPlayer.currentTime = seekTo;
}

function updateNowPlaying() {
    var el = document.getElementById('nowPlaying');
    if (el && state.music.playlist[state.music.currentTrack]) {
        el.textContent = state.music.playlist[state.music.currentTrack].name;
    }
}

function updatePlaylist() {
    var el = document.getElementById('playlist');
    if (!el) return;
    el.innerHTML = '';
    state.music.playlist.forEach(function(track, i) {
        var div = document.createElement('div');
        div.className = 'playlist-item' + (i === state.music.currentTrack ? ' active' : '');
        div.innerHTML = '<span class="track-icon">🎵</span>' +
            '<span class="track-info">' +
            '<span class="track-name">' + track.name + '</span>' +
            '</span>';
        div.onclick = function() { playTrack(i); };
        el.appendChild(div);
    });
    updateNowPlaying();
}

// -----------------------------------------------------------------
// Load the remote playlist (files that live on the server in /assets)
function loadRemotePlaylist() {
    fetch('assets/playlist.json')
        .then(r => r.ok ? r.json() : Promise.reject('Playlist not found'))
        .then(list => {
            // Append each remote track to the existing playlist array
            list.forEach(track => {
                state.music.playlist.push({
                    name: track.name || 'Untitled',
                    url: track.url
                });
            });
            updatePlaylist(); // refresh UI
            // Select the first track, but do not play it until the user presses play
            if (state.music.playlist.length > 0 && !state.music.isPlaying) {
                cueTrack(0);
            }
        })
        .catch(err => console.warn('Could not load remote playlist:', err));
}


// GET: Ανάκτηση όλων των tasks
async function fetchTasks() {
    // Αν είναι guest, δείξε άδεια λίστα και σταμάτα
    if (!currentUserId) {
        renderTasks([]);
        return; 
    }
    
    try {
        const response = await apiFetch(API_URL, { credentials: 'same-origin' });
        if (!response.ok) throw new Error('Network response was not ok');
        const tasks = await response.json();
        renderTasks(tasks);
    } catch (err) {
        console.warn('Αποτυχία φόρτωσης tasks.');
        renderTasks([]);
    }
}

// POST: Δημιουργία νέου task
async function addTask() {
    if (!currentUserId) {
        alert("Παρακαλώ κάντε Login ή Sign Up για να αποθηκεύσετε Tasks!");
        return;
    }

    const input = document.getElementById('newTaskInput');
    const title = input.value.trim();
    if (!title) return;

    try {
        const response = await apiFetch(API_URL, {
            method: 'POST',
            headers: { 
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({ title: title })
        });
        if (response.ok) {
            input.value = '';
            fetchTasks(); 
        }
    } catch (err) {
        console.error('Failed to add task', err);
    }
}

// PUT: Ενημέρωση κατάστασης (completed/not completed)
async function toggleTask(id, currentStatus) {
    if (!currentUserId) return;
    try {
        await apiFetch(`${API_URL}/${id}`, {
            method: 'PUT',
            headers: { 
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({ completed: !currentStatus })
        });
        fetchTasks(); // Ανανεώνει τη λίστα με τα Tasks
        loadChart();  // <--- Ανανεώνει το Γράφημα αμέσως!
    } catch (err) {
        console.error('Failed to toggle task', err);
    }
}

// DELETE: Διαγραφή task
async function deleteTask(id) {
    if (!currentUserId) return;
    try {
        await apiFetch(`${API_URL}/${id}`, {
            method: 'DELETE',
            credentials: 'same-origin'
        });
        fetchTasks();
    } catch (err) {
        console.error('Failed to delete task', err);
    }
}

// --- STATS FUNCTIONS ---

async function fetchDatabaseStats() {
    if (!currentUserId) return; // Αν είναι guest δεν κάνουμε τίποτα
    
    try {
        const response = await apiFetch(STATS_API_URL, { credentials: 'same-origin' });
        const stats = await response.json();
        
        document.getElementById('sessionsCompleted').textContent = stats.sessions;
        document.getElementById('breaksTaken').textContent = stats.breaks;
        document.getElementById('pausesTaken').textContent = stats.pauses;
        
        var h = Math.floor(stats.focus_time / 3600);
        var m = Math.floor((stats.focus_time % 3600) / 60);
        document.getElementById('focusTime').textContent = h + 'h ' + m + 'm';
        
        // Φορτώνουμε και το γράφημα
        loadChart(); 
    } catch (err) {
        console.error('Failed to load stats', err);
    }
}

async function fetchLeaderboard() {
    if (!currentUserId) return; // Επιπλέον έλεγχος ασφαλείας

    try {
        const res = await apiFetch(`${BACKEND_URL}/api/leaderboard`, {
            credentials: 'same-origin'
        });
        const data = await res.json();
        
        const list = document.getElementById('leaderboardList');
        if (!list) return;
        list.innerHTML = '';

        // Έλεγχος αν το data είναι όντως πίνακας (δηλαδή δεν έβγαλε error το backend)
        if (!Array.isArray(data)) {
            console.error('Σφάλμα φόρτωσης:', data);
            return;
        }

        if (data.length === 0) {
            list.innerHTML = '<p style="text-align:center; color:#a0a0b8;">Δεν υπάρχουν ακόμα δεδομένα.</p>';
            return;
        }

        data.forEach((user, index) => {
            const h = Math.floor(user.focus_time / 3600);
            const m = Math.floor((user.focus_time % 3600) / 60);
            
            let medal = `#${index + 1}`;
            if (index === 0) medal = '🥇';
            if (index === 1) medal = '🥈';
            if (index === 2) medal = '🥉';

            list.innerHTML += `
                <div style="display: flex; justify-content: space-between; align-items: center; padding: 12px 16px; background: rgba(255,255,255,0.05); border-radius: 12px; border: 1px solid rgba(255,255,255,0.1); margin-bottom: 8px;">
                    <div style="display: flex; align-items: center; gap: 15px;">
                        <span style="font-size: 1.2rem; font-weight: bold; color: #ff4757; width: 30px; text-align: center;">${medal}</span>
                        <span style="font-size: 1.1rem; color: #f0f0f5; font-weight: 500;">${escapeHtml(user.username)}</span>
                    </div>
                    <div style="text-align: right;">
                        <span style="display: block; color: #00cec9; font-weight: bold;">${h}h ${m}m</span>
                        <span style="font-size: 0.8rem; color: #a0a0b8;">${user.sessions} sessions</span>
                    </div>
                </div>
            `;
        });
    } catch (err) {
        console.error('Failed to load leaderboard', err);
    }
}

async function updateDatabaseStats(metrics) {
    if (!currentUserId) return; // Αν ο guest χρησιμοποιεί το χρονόμετρο, δεν στέλνουμε τίποτα στη βάση
    
    try {
        await apiFetch(STATS_API_URL, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(metrics)
        });
        fetchDatabaseStats();
    } catch (err) {
        console.error('Failed to update stats', err);
    }
}

async function resetStats() {
    if (!currentUserId) {
        alert("Δεν υπάρχουν αποθηκευμένα στατιστικά για τον Guest.");
        return;
    }
    try {
        await apiFetch(`${STATS_API_URL}/reset`, { 
            method: 'POST',
            credentials: 'same-origin'
        });
        fetchDatabaseStats();
    } catch (err) {
        console.error('Failed to reset stats', err);
    }
}

// RENDER: Εμφάνιση στο DOM
function renderTasks(tasks) {
    const list = document.getElementById('taskList');
    if (!list) return;
    list.innerHTML = '';
    
    tasks.forEach(task => {
        const li = document.createElement('li');
        li.style.display = 'flex';
        li.style.alignItems = 'center';
        li.style.gap = '10px';
        li.style.padding = '12px 15px';
        // Νέα χρώματα: Σκούρο ημιδιαφανές φόντο και λευκό κείμενο
        li.style.background = 'rgba(0, 0, 0, 0.6)'; 
        li.style.color = '#ffffff';
        li.style.marginBottom = '8px';
        li.style.borderRadius = '8px';
        li.style.border = '1px solid rgba(255, 255, 255, 0.1)';
        li.style.boxShadow = '0 4px 6px rgba(0,0,0,0.3)';
        
        if (task.completed) li.style.opacity = '0.5';

        li.innerHTML = `
            <input type="checkbox" style="transform: scale(1.2); cursor: pointer;" ${task.completed ? 'checked' : ''} onchange="toggleTask(${task.id}, ${task.completed})">
            <span style="flex: 1; font-size: 16px; ${task.completed ? 'text-decoration: line-through; color: #aaa;' : ''}">${escapeHtml(task.title)}</span>
            <button class="btn-icon" onclick="deleteTask(${task.id})" style="color: #ff4d4d; background: none; border: none; cursor: pointer; font-size: 18px;">❌</button>
        `;
        list.appendChild(li);
    });
}

// Initialize on DOM ready
    document.addEventListener('DOMContentLoaded', function() {
        // DEBUG: set background to see if script runs
        document.body.style.background = '#ffe6e6';

        // Init music player
        initMusic();

        // ------------- Load remote playlist (MP3 files in /assets) -------------
        loadRemotePlaylist();

    // Handle file input for music
    var audioInput = document.getElementById('audioInput');
    if (audioInput) {
        audioInput.addEventListener('change', function(e) {
            var files = e.target.files;
            for (var i = 0; i < files.length; i++) {
                loadAudioFile(files[i]);
            }
        });
    }

    // Initialize timer
    setStateTimer('work');
    updateModeDisplay();
    updateTimerDisplay();
    updateStatsDisplay();
    updatePlaylist();
    restoreSession();

    var taskInput = document.getElementById('newTaskInput');
    if (taskInput) {
        taskInput.addEventListener('keypress', function(e) {
            if (e.key === 'Enter') {
                e.preventDefault(); // Αποτρέπει την προεπιλεγμένη συμπεριφορά
                addTask();
            }
        });
    }
    
    // Tab navigation
    document.querySelectorAll('.tab-btn').forEach(function(btn) {
        btn.addEventListener('click', function(e) {
            var tabName = btn.getAttribute('data-tab');
            if (tabName === 'analytics') updateStatsDisplay();
            if (tabName === 'leaderboard') fetchLeaderboard();
            showTab(tabName + 'Section');
        });
    });

    // Start with timer tab
    showTab('timerSection');

    // Listen for duration changes
    var workInput = document.getElementById('workMinutes');
    var breakInput = document.getElementById('breakMinutes');
    if (workInput) {
        workInput.addEventListener('change', function() {
            state.timer.workDuration = parseInt(this.value) || 25;
            setStateTimer(state.timer.mode);
        });
    }
    if (breakInput) {
        breakInput.addEventListener('change', function() {
            state.timer.breakDuration = parseInt(this.value) || 5;
            setStateTimer(state.timer.mode);
        });
    } 
});
