#!/bin/sh
# ---------------------------------------------------------------------------
# Wrapper around the official postgres entrypoint that adds streaming
# replication. Behaviour is controlled by environment variables:
#
#   DB_ROLE  primary | replica      what this node should be when its data
#                                   directory is EMPTY (first start).
#   DB_PEER  hostname of the other node (the primary to copy from, for a replica)
#   DB_SYNC  on | off               primary only: wait for the replica to confirm
#                                   every commit (synchronous replication)
#
# An existing data directory is never touched: a node keeps whatever role its
# data says it has (standby.signal present = standby).
# ---------------------------------------------------------------------------
set -e

PGDATA="${PGDATA:-/var/lib/postgresql/data}"
DB_ROLE="${DB_ROLE:-primary}"
DB_SYNC="${DB_SYNC:-off}"
DB_USER="${POSTGRES_USER:-postgres}"
PGHOME=/var/lib/postgresql

if [ -n "$POSTGRES_PASSWORD_FILE" ]; then
    DB_PASS="$(cat "$POSTGRES_PASSWORD_FILE")"
else
    DB_PASS="$POSTGRES_PASSWORD"
fi

if [ "$1" = "postgres" ]; then
    # Credentials for replication connections live in a .pgpass file OUTSIDE the
    # data volume, so the password is never written into the database files.
    esc_pass="$(printf '%s' "$DB_PASS" | sed 's/\\/\\\\/g; s/:/\\:/g')"
    printf '*:5432:*:%s:%s\n' "$DB_USER" "$esc_pass" > "$PGHOME/.pgpass"
    chown postgres:postgres "$PGHOME/.pgpass"
    chmod 600 "$PGHOME/.pgpass"
    export PGPASSFILE="$PGHOME/.pgpass"

    # ---- First start of a replica: clone the primary with pg_basebackup ----
    if [ "$DB_ROLE" = "replica" ] && [ ! -s "$PGDATA/PG_VERSION" ]; then
        [ -n "$DB_PEER" ] || { echo "[db] DB_PEER must be set for a replica" >&2; exit 1; }
        echo "[db] replica: waiting for a writable primary at '$DB_PEER'..."
        until [ "$(su-exec postgres psql -h "$DB_PEER" -U "$DB_USER" -d postgres -tAc 'SELECT pg_is_in_recovery()' 2>/dev/null)" = "f" ]; do
            sleep 2
        done
        echo "[db] replica: cloning $DB_PEER (pg_basebackup)..."
        mkdir -p "$PGDATA"
        find "$PGDATA" -mindepth 1 -delete 2>/dev/null || true
        chown postgres:postgres "$PGDATA"
        chmod 700 "$PGDATA"
        su-exec postgres pg_basebackup -h "$DB_PEER" -U "$DB_USER" -D "$PGDATA" -X stream -c fast
        # standby.signal turns the copy into a standby that keeps streaming from the primary
        su-exec postgres touch "$PGDATA/standby.signal"
        su-exec postgres sh -c "cat >> '$PGDATA/postgresql.auto.conf'" <<CONF
primary_conninfo = 'host=$DB_PEER port=5432 user=$DB_USER passfile=$PGHOME/.pgpass application_name=${DB_APP_NAME:-standby}'
CONF
        echo "[db] replica: ready, starting as hot standby."
    fi

    # ---- Primary with synchronous replication: set it once the server is up ----
    # (done at runtime with ALTER SYSTEM so it also works on an existing data
    # directory, and so an operator can switch it off during a failover.)
    if [ "$DB_ROLE" = "primary" ] && [ "$DB_SYNC" = "on" ]; then
        (
            until pg_isready -q -h 127.0.0.1 -U "$DB_USER"; do sleep 1; done
            sleep 2
            if [ "$(psql -h 127.0.0.1 -U "$DB_USER" -d postgres -tAc 'SELECT pg_is_in_recovery()')" = "f" ]; then
                psql -h 127.0.0.1 -U "$DB_USER" -d postgres -q \
                    -c "ALTER SYSTEM SET synchronous_standby_names = '*'" \
                    -c "SELECT pg_reload_conf()" >/dev/null \
                    && echo "[db] synchronous replication enabled."
            fi
        ) &
    fi
fi

exec docker-entrypoint.sh "$@"
