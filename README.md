# Pomodoro v2 — Εφαρμογή Pomodoro με Docker και Docker Swarm

Εφαρμογή Pomodoro (χρονόμετρο εστίασης, εργασίες, στατιστικά, κατάταξη χρηστών) που τρέχει εξ ολοκλήρου σε containers.
Η βάση δεδομένων είναι **PostgreSQL με αναπαραγωγή (replication)** και το σύνολο μπορεί να αναπτυχθεί σε **Docker Swarm**.

- Κώδικας: <https://github.com/DogOfWisdom404/pomodoro-v2-docker->
- Images (Docker Hub):
  - `dogofwisdom404/pomodoro-frontend:v2`
  - `dogofwisdom404/pomodoro-backend:v3`
  - `dogofwisdom404/pomodoro-db:v1`

## Στοιχεία πρόσβασης (demo)

| Πεδίο | Τιμή |
|---|---|
| Διεύθυνση | <http://localhost> (Swarm και Compose) |
| Όνομα χρήστη | `demo` |
| Κωδικός | `demo12345` |

Ο λογαριασμός `demo` δημιουργείται αυτόματα στην πρώτη εκκίνηση. Μπορείτε επίσης να δημιουργήσετε δικό σας λογαριασμό από το κουμπί εγγραφής
(όνομα χρήστη 3–30 χαρακτήρες, κωδικός τουλάχιστον 8 χαρακτήρες).

## Αρχιτεκτονική

```mermaid
flowchart LR
    U[Browser] -->|:80| F["frontend x2<br/>(nginx)"]
    F -->|/api| B["backend x3<br/>(Node.js / Express)"]
    B --> P[("db1<br/>PRIMARY")]
    P -. "WAL stream<br/>(synchronous)" .-> R[("db2<br/>REPLICA")]
```

| Υπηρεσία | Τεχνολογία | Ρόλος |
|---|---|---|
| `frontend` | nginx | Σερβίρει το HTML/CSS/JS και προωθεί το `/api` στο backend. Είναι το **μόνο** δημόσιο σημείο εισόδου (θύρα 80). |
| `backend` | Node.js, Express | REST API, είσοδος/εγγραφή (bcrypt + JWT σε httpOnly cookie), εργασίες, στατιστικά. Δεν εκτίθεται προς τα έξω. |
| `db1` / `db2` | PostgreSQL 15 | Primary και replica με streaming replication. Λεπτομέρειες στο [docs/REPLICATION.md](docs/REPLICATION.md) (στα αγγλικά). |

Ασφάλεια: οι κωδικοί αποθηκεύονται με bcrypt, η συνεδρία είναι υπογεγραμμένο JWT σε httpOnly cookie, υπάρχει περιορισμός προσπαθειών εισόδου,
και τα μυστικά (κωδικός βάσης, κλειδί JWT) δίνονται ως **Docker secrets** και όχι μέσα στον κώδικα ή στα images.

## Προαπαιτούμενα

- Docker (Docker Desktop ή Docker Engine) με Compose v2
- Ελεύθερη θύρα 80

---

## Α. Εκτέλεση με Docker (Docker Compose)

Η απλούστερη εκτέλεση σε ένα μηχάνημα. Χτίζει τα images από τον κώδικα και ξεκινά τρία containers (βάση, backend, frontend).

```bash
git clone https://github.com/DogOfWisdom404/pomodoro-v2-docker-.git
cd pomodoro-v2-docker-
docker compose up --build
```

Ανοίξτε το <http://localhost> και συνδεθείτε με `demo` / `demo12345`.

Τερματισμός (τα δεδομένα διατηρούνται στο volume):

```bash
docker compose down
```

Για να σβηστούν και τα δεδομένα: `docker compose down -v`.

> Το Compose χρησιμοποιεί απλές διαπιστευτήριες για ανάπτυξη (αναγράφονται στο `docker-compose.yml`). Δεν έχει replication· για αυτό υπάρχει το Swarm.

---

## Β. Εκτέλεση με Docker Swarm (με replication βάσης)

Τα images τραβιούνται έτοιμα από το Docker Hub, δεν χρειάζεται build.

### 1. Ενεργοποίηση του Swarm (μία φορά)

```bash
docker swarm init
```

(Αν είναι ήδη ενεργό, εμφανίζεται σχετικό μήνυμα και δεν χρειάζεται τίποτα άλλο.)

### 2. Δημιουργία μυστικών

Το stack διαβάζει τα μυστικά από το φάκελο `secrets/`. Δημιουργούνται με τυχαίες τιμές:

```bash
# Linux / macOS / Git Bash
./scripts/init-secrets.sh
```

```powershell
# Windows PowerShell
.\scripts\init-secrets.ps1
```

### 3. Επιλογή κόμβων για τη βάση (labels)

Κάθε βάση κρατά τα δεδομένα της σε τοπικό volume, γι' αυτό «καρφώνεται» σε συγκεκριμένο κόμβο με label.

**Ένας κόμβος** (π.χ. Docker Desktop) — και οι δύο βάσεις στο ίδιο μηχάνημα:

```bash
docker node update --label-add db1=true --label-add db2=true $(docker node ls -q)
```

**Πολλοί κόμβοι** — η primary και η replica σε διαφορετικά μηχανήματα (αυτό προσφέρει πραγματική ανθεκτικότητα):

```bash
docker node update --label-add db1=true <κόμβος-Α>
docker node update --label-add db2=true <κόμβος-Β>
```

Τα ονόματα των κόμβων φαίνονται με `docker node ls`.

### 4. Ανάπτυξη

```bash
docker stack deploy -c docker-stack.yml pomodoro
docker stack services pomodoro
```

Περιμένετε μέχρι όλες οι υπηρεσίες να δείχνουν πλήρη αντίγραφα (π.χ. `3/3`), περίπου ένα λεπτό για την πρώτη εκκίνηση.
Ανοίξτε το <http://localhost> και συνδεθείτε με `demo` / `demo12345`.

Αναμενόμενη κατάσταση:

| Υπηρεσία | Αντίγραφα |
|---|---|
| `pomodoro_frontend` | 2/2 |
| `pomodoro_backend` | 3/3 |
| `pomodoro_db1` | 1/1 |
| `pomodoro_db2` | 1/1 |

### 5. Έλεγχος του replication

```bash
# η primary βλέπει τη replica να συγχρονίζεται (αναμενόμενο: db2 | streaming | sync)
docker exec $(docker ps -q -f name=pomodoro_db1) psql -U myuser -d pomodoro -Atc "select application_name, state, sync_state from pg_stat_replication;"

# η db2 είναι replica (αναμενόμενο: t)
docker exec $(docker ps -q -f name=pomodoro_db2) psql -U myuser -d pomodoro -Atc "select pg_is_in_recovery();"
```

### 6. Δοκιμή failover (προαιρετικά)

Σε πραγματικό swarm πολλών κόμβων μπορεί να δοκιμαστεί η πτώση της primary: η replica προάγεται χειροκίνητα και η εφαρμογή συνεχίζει
χωρίς επανεκκίνηση και χωρίς απώλεια επιβεβαιωμένων δεδομένων. Για να δοκιμαστεί σε ένα μηχάνημα υπάρχει εργαστήριο με 3 κόμβους (Docker-in-Docker):

```bash
./lab/lab.sh up 3     # swarm 3 κόμβων, εφαρμογή στο http://localhost:8080
./lab/lab.sh status
```

Τα βήματα του σεναρίου (crash → promote → rejoin) και η συζήτηση για τη συνέπεια των δεδομένων περιγράφονται στο [docs/REPLICATION.md](docs/REPLICATION.md).

### 7. Τερματισμός

```bash
docker stack rm pomodoro
```

Τα δεδομένα μένουν στα volumes `pomodoro_pgdata` και `pomodoro_pgdata2`. Για πλήρη καθαρισμό: `docker volume rm pomodoro_pgdata pomodoro_pgdata2`
(αφού έχουν σταματήσει όλα τα containers).

---

## Δομή του αποθετηρίου

| Αρχείο / φάκελος | Περιγραφή |
|---|---|
| `Dockerfile`, `nginx/` | Image του frontend (nginx + στατικά αρχεία + proxy `/api`) |
| `backend/` | API σε Node.js και το Dockerfile του |
| `db/` | Image της PostgreSQL με λογική primary/replica (`Dockerfile`, `entrypoint.sh`, `pg_hba.conf`) |
| `docker-compose.yml` | Εκτέλεση σε ένα μηχάνημα |
| `docker-stack.yml` | Docker Swarm stack με replication |
| `scripts/` | Δημιουργία μυστικών |
| `lab/lab.sh` | Εργαστήριο swarm 3 κόμβων για δοκιμή failover |
| `docs/REPLICATION.md` | Αρχιτεκτονική replication, συνέπεια, failover |

## Επίλυση προβλημάτων

- **Η θύρα 80 είναι κατειλημμένη:** σταματήστε ό,τι την χρησιμοποιεί, ή αλλάξτε το `"80:80"` σε π.χ. `"8081:80"` στο αρχείο που χρησιμοποιείτε.
- **`db1` ή `db2` μένει σε `0/1`:** ελέγξτε ότι έχουν μπει τα labels του βήματος 3 (`docker node inspect self --format '{{.Spec.Labels}}'`).
- **Αλλαγή κωδικού βάσης:** μια βάση που έχει ήδη δημιουργηθεί κρατά τον κωδικό με τον οποίο φτιάχτηκε. Για καθαρή εκκίνηση με νέα μυστικά σβήστε πρώτα τα volumes.
- **Παλιά εμφάνιση στον browser:** κάντε σκληρή ανανέωση (Ctrl+Shift+R).
