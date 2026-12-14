# Database replication and failover

The data tier is a PostgreSQL **primary** (`db1`) with one **streaming replica** (`db2`). The web and API tiers are stateless and replicated by Docker Swarm.

```mermaid
flowchart LR
    U[Browser] -->|:80| F["frontend x2<br/>(nginx)"]
    F -->|/api| B["backend x3<br/>(Node.js)"]
    B -->|reads + writes| P[("db1<br/>PRIMARY")]
    P -. "WAL stream<br/>(synchronous)" .-> R[("db2<br/>REPLICA, read-only")]
    B -. "finds the writable node<br/>pg_is_in_recovery()" .-> R
```

## How it works

| Piece | What it does |
|---|---|
| `db/Dockerfile`, `db/entrypoint.sh` | Postgres image that starts as `primary` or `replica` depending on `DB_ROLE`. A replica waits for the primary, clones it with `pg_basebackup`, creates `standby.signal` and keeps streaming WAL. |
| `DB_SYNC=on` (primary) | Sets `synchronous_standby_names = '*'`: the primary reports a commit as successful only after the replica has confirmed it. |
| `backend/server.js` | `DB_HOSTS=db1,db2`. The backend connects to whichever node answers `pg_is_in_recovery() = false`. When a query fails because the primary is gone (or is read-only), it looks again and switches over, with no restart. |
| `docker-stack.yml` | `db1` and `db2` are separate services pinned to nodes by labels (`db1=true`, `db2=true`), because each keeps its data in a local volume. |
| `lab/lab.sh` | Builds a real multi-node swarm on one machine using Docker-in-Docker, and has helper commands for the failover demo. |

The replica starts empty and only needs `DB_ROLE` and `DB_PEER` on its **first** start. After that the data directory decides: a node with `standby.signal` is a standby, otherwise it is a primary.

## Consistency: what is guaranteed

* **Synchronous replication (default).** A write is acknowledged to the user only when it is stored on **both** nodes. If the primary dies, no acknowledged write can be lost (RPO = 0).
* **Trade-off (CAP).** If the replica is unreachable, the primary cannot confirm commits, so writes wait. The backend uses `statement_timeout = 8s` so requests fail instead of hanging forever. We choose **consistency over availability** for writes.
* **Reads** are always served by the primary, so users always read their own latest writes.
* **Manual failover** means a person decides to promote the replica. This avoids two nodes both believing they are the primary ("split brain"), but there is downtime until the operator acts.
* **Sequences:** after a failover, auto-increment IDs can skip ahead (Postgres pre-allocates sequence values). IDs stay unique, just not gap-free.

## Try it: the 3-node lab

Requirements: Docker and bash (Git Bash on Windows, WSL, Linux or macOS). The images must exist locally:

```bash
docker build -t dogofwisdom404/pomodoro-frontend:v2 .
docker build -t dogofwisdom404/pomodoro-backend:v3 backend
docker build -t dogofwisdom404/pomodoro-db:v1 db
```

```bash
./lab/lab.sh up 3        # 3 swarm nodes (Docker-in-Docker) + local registry + the stack
./lab/lab.sh status      # which node runs what, who is primary, replication lag
```

The app is at <http://localhost:8080> (demo login `demo` / `demo12345`). Placement in the lab: `lab-node1` manager, `lab-node2` hosts `db1`, `lab-node3` hosts `db2`.

### Failover demo

1. **Write data** in the app (add a few tasks). Check it is already on the replica:
   `./lab/lab.sh sql db2 "select * from tasks"`
2. **Crash the primary:** `./lab/lab.sh stop db1`. The app now returns errors (no writable database).
3. **Promote the replica:** `./lab/lab.sh promote db2`. Within a second or two the app works again, on db2, with all earlier tasks present. Synchronous replication is switched off because there is no replica left to wait for.
4. **Bring the old primary back as a replica:** `./lab/lab.sh rejoin db1 db2`. Its old data is discarded and re-cloned from db2 (it might contain writes that were never replicated). Synchronous replication is switched back on.
5. `./lab/lab.sh status` shows the roles swapped: `db2` primary, `db1` replica.
6. Clean up: `./lab/lab.sh down`.

Never restart an old primary with its old data while the new primary is running: both would accept writes. Always use `rejoin`, which wipes the old node first.

## Using it on your own swarm

```bash
./scripts/init-secrets.sh
docker node update --label-add db1=true <nodeA>
docker node update --label-add db2=true <nodeB>        # same node is fine for a single-node swarm
docker stack deploy -c docker-stack.yml pomodoro
```

On a single node, `db1` and `db2` both run on that machine: replication and failover work exactly the same, but a failure of the machine itself is not survived.

### Upgrading an existing single-database stack

The old stack kept its data in the volume `pomodoro_pgdata`. In the new stack `db1` uses that same volume, so it keeps all existing users and tasks and simply becomes the primary. `db2` starts empty and clones it. The existing database password stays what it was when the volume was created, so put that value in `secrets/db_password.txt`.

## Limitations

* Failover is manual (a deliberate choice, see above). Automatic failover needs a consensus tool such as Patroni with etcd.
* One replica. Adding more means more `dbN` services and listing them in `DB_HOSTS`.
* Replication uses the main database user for simplicity. A dedicated `REPLICATION` role would be stricter.
