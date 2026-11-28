# Postiz operations and recovery

Dashboard: https://marketing.opslin.com. Postiz v2.26.0 runs as Compose project `opslin-postiz` in `/opt/postiz`. Opslin and Shotlin use separate native organizations and separate logins and API keys. Keep each brand's keys and channels separate. Logins and keys are in the owner's private Postiz directory on this computer; these login email addresses are identifiers and do not establish that email recovery works.

REST API base: `https://marketing.opslin.com/api/public/v1`. Send the brand's API key as the entire `Authorization` header value. The MCP endpoint is `https://marketing.opslin.com/api/mcp`; send `Authorization: Bearer <brand-api-key>`. Store the key in the MCP client's secret store, not in source code. Both brands' API access was tested; MCP initialization was tested for Opslin.

```sh
# On the server: status, manual backup, application logs.
cd /opt/postiz
sudo docker compose ps
sudo /opt/postiz/backup.sh
sudo docker compose logs --tail=100 postiz
```

Never paste `.env`, backup archives, passwords or API keys into tickets, logs, or Git. Container logs are rotated. Automatic backups run daily, with seven-day retention, under `/opt/postiz/backups`; archives are readable only by root. They contain the Postiz and Temporal PostgreSQL dumps, `/config`, `/uploads`, Compose configuration and environment secrets. They are stored on the same VPS: arrange encrypted offsite storage to survive disk or server loss. Postiz and Temporal dumps are taken sequentially while the system is running and are not a single coordinated snapshot; reconcile schedules after restoring.

## Recovery procedure

1. Copy the selected archive to a secured recovery server or an isolated test environment. Preserve the original archive, the current volumes, and the original `.env`. Never restore over a live deployment without first taking a separate backup. Extract the archive into a root-only directory (`umask 077; mkdir -p /root/postiz-restore; tar -xzf /path/to/backup.tar.gz -C /root/postiz-restore`).
2. Restore `postiz.dump` with `pg_restore` to a fresh PostgreSQL 17 database, and `temporal.sql` with `psql` to a fresh PostgreSQL 16 instance. Use the database users and passwords from the matching archived `.env`; the Temporal dump includes cluster-level database and role information. The database dumps have been restored successfully to isolated temporary containers, but the full application restore has not yet been rehearsed.
3. Restore `media.tar` to the new deployment's `/config` and `/uploads` volumes, and use the matching archived Compose file and `.env`. Keep both databases, Redis and Temporal private. Configure the existing reverse proxy and TLS separately for the recovery host. Start dependencies and then Postiz; do not attach the recovered test instance to live social accounts or allow it to publish while validating it.
4. Check both organizations, users, media, scheduled posts and Temporal workflows. Reconcile scheduled items and channel credentials before enabling publishing; restoring an older snapshot can otherwise cause missed or repeated publishing. Verify offsite copies and a full restore periodically.

Restart policies are configured, but an actual VPS reboot and a restore of live scheduled jobs have not been tested because this VPS also runs other projects and no test channel has been connected. OAuth provider setup, approval and live publishing remain pending.
