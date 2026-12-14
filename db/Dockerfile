# ---- PostgreSQL with streaming replication ----
# Official Postgres plus a small entrypoint that can start the container either
# as a primary or as a replica cloned from the primary.
FROM postgres:15-alpine

COPY pg_hba.conf /etc/postgresql/pg_hba.conf
COPY entrypoint.sh /usr/local/bin/replica-entrypoint.sh
RUN chmod 644 /etc/postgresql/pg_hba.conf && chmod 755 /usr/local/bin/replica-entrypoint.sh

ENTRYPOINT ["replica-entrypoint.sh"]

# wal_level / max_wal_senders / hot_standby are what streaming replication needs.
# wal_keep_size lets a replica that was briefly offline catch up without a full re-clone.
CMD ["postgres", \
     "-c", "hba_file=/etc/postgresql/pg_hba.conf", \
     "-c", "listen_addresses=*", \
     "-c", "wal_level=replica", \
     "-c", "max_wal_senders=10", \
     "-c", "hot_standby=on", \
     "-c", "wal_keep_size=256MB"]

# A node is healthy when it accepts connections (primary and replica alike).
HEALTHCHECK --interval=10s --timeout=3s --start-period=30s --retries=5 \
  CMD pg_isready -U "$POSTGRES_USER" -d "$POSTGRES_DB" || exit 1
