# Smart Money Cutover Runbook (Stage T06 — Terminal Side)

> **Status:** Preparation complete & rehearsed in staging. **NO production cutover has been executed.**
> **Governing protocol:** `docs/MIGRATION_PLAN.md` Section 4 (T06) and Section 7 (Data Migration Protocol).
> **Portable package:** `@wickline/smart-money-portable` (`modules/smart-money/package.json`), algorithm `t05a-smart-money-v1`.

---

## 1. Preconditions & Blockers

All items below must be verified **before** scheduling a production maintenance window:

1. **Terminal prerequisites (verified in this repo):**
   - T01 route/session safety (`http/route-registry.ts`, `http/security.ts`), T02 contracts/bridge, T04 Smart Money read-only adapter & UI, and T05 durable SQLite WAL module + authenticated snapshot export (`/api/v1/modules/smart-money/snapshots/export`).
   - `TERMINAL_PROFILE=remote` defaults `SMART_MONEY_COLLECTOR_ENABLED=false` and `SMART_MONEY_OWNERSHIP_MODE=shadow` so production never flips ownership accidentally.
2. **StratLab prerequisites (external sibling repository — must be confirmed by StratLab owner):**
   - StratLab S05 export bundle matches the frozen `StratLabSourceBundle` contract (`schemaVersion: 1`) with explicit source user/tenant IDs, RFC3339 UTC `observedAt`/`availableAt`/`eventTime`, canonical `instrumentId`, and `alertDeliveries` idempotency keys.
   - Verified explicit tenant mapping file (`sourceTenantId -> terminalTenantId`). **Unknown or missing tenant ownership is NEVER mapped to a default admin** — it is rejected into the Rejects Report.
   - StratLab maintenance-window stop procedure for its live Smart Money collector and read-only compatibility shim (which must NOT forward to Terminal until Terminal has stopped calling StratLab's Smart Money adapter).
3. **Key handling:**
   - `SMART_MONEY_MIGRATION_BACKUP_KEY` (minimum 16 characters, high entropy) is injected from a secret manager into the operator shell only; never committed, printed, logged, or stored alongside ciphertext.

---

## 2. Source-to-Destination Schema Mapping

Print the live mapping and canonical SHA-256 schema digest before every run:

```bash
node scripts/smart-money-migration.ts schema-map
```

| Source Entity (StratLab S05) | Destination Table(s) (Terminal SQLite WAL) | Unique / Primary Key | Key Preserved Fields |
|---|---|---|---|
| `signals` | `smart_money_signals`, `smart_money_signal_history` | `(tenant_id, source_event_id, venue)` / `(..., revision)` | `sourceEventId`, `instrumentId`, `observedAt`, `availableAt`, `eventTime`, `algorithmVersion`, `rawSourceRef`, `revision`, `confidence`, `direction`, `label`, `category`, `strategyId`, `backtestId`, `datasetId` |
| `wallets` | `smart_money_wallets` | `(tenant_id, chain, venue, wallet_id)` | `sourceEventId`, `walletId`, `label`, `chain`, `address`, `tags`, `pinned`, `instrumentId`, `equityUsd`, `pnl24hUsd`, `netFlowUsd`, `winRate`, `lastActivityAt`, `observedAt`, `availableAt`, `positioning` |
| `watchlists` / saved views | `smart_money_watchlists` | `(tenant_id, name)` | `name`, `instrumentIds` (validated against `SAFE_INSTRUMENT_ID_RE`), `updatedAt` |
| `alertDeliveries` | `smart_money_alert_deliveries` | `(tenant_id, idempotency_key)` | `idempotencyKey`, `alertId`, `channel`, `status`, `payload`, `availableAt`, `deliveredAtMs` |
| `checkpoints` | `smart_money_checkpoints` | `(source_id)` | `sourceId`, `tenantId`, `cursor`, `lastAvailableAt`, `lastEventMs`, `lastObservedAt` |

---

## 3. Step-by-Step Protocol (Section 7)

### Step 1 — Inventory
- Record source counts by entity/tenant, StratLab collector job/timer names, retention window, and `schemaDigest` from `schema-map`.
- Verify zero unmapped tenant owners exist in the source inventory.

### Step 2 — Encrypted Backup & Restore Proof
- Flush SQLite WAL (`PRAGMA wal_checkpoint(TRUNCATE)` — automated by `createEncryptedBackup`) and take an AES-256-GCM encrypted backup of both the StratLab export bundle and the destination SQLite file:

```bash
export SMART_MONEY_MIGRATION_BACKUP_KEY="<from-secret-manager>"
node scripts/smart-money-migration.ts backup \
  --input /secure/staging/stratlab-export.json \
  --output /secure/backups/stratlab-export.enc \
  --kind source-bundle

node scripts/smart-money-migration.ts restore-verify \
  --backup /secure/backups/stratlab-export.enc \
  --manifest /secure/backups/stratlab-export.enc.manifest.json \
  --output /secure/verify/stratlab-export.restored.json
```
- Confirm `verified: true` and exact SHA-256 plaintext checksum match before proceeding.

### Step 3 & 4 — Idempotent Dry-Run Copy, Checkpoint & Rejects Report
- Run `runDryRunCopy()` against an isolated staging SQLite file with collectors and alert dispatchers **disabled** (`dryRunSafeguards.collectorDisabled === true`, `alertDispatchDisabled === true`).
- Run a **second pass** against the same destination and verify:
  - `counts.signals.inserted === 0`, `counts.wallets.inserted === 0`, `counts.alerts.inserted === 0`
  - Identical `hashes.combined` across run 1 and run 2.
- Inspect `rejects[]` (**zero silent drops**). Every rejected record includes `{ entity, recordId, sourceTenant, reasonCode, message }`. Resolve all unexpected rejects before cutover; never allow `unknown_tenant_ownership` rows to default-map.
- Record the durable source checkpoint (`sourceId`, `cursor`, `lastAvailableAt`, `lastObservedAt`).

### Step 5 — Shadow-Read Reconciliation (Source Still Sole Writer)
- Run `reconcileShadowRead()` comparing source vs destination canonical content hashes across `signals`, `wallets`, `watchlists`, and `alertDeliveries`.
- Keep StratLab as the **only** writer during shadow reads. Require `matched === true` and `mismatches.length === 0`.

### Step 6 — Maintenance Window & Ownership Fence Transfer
1. Announce maintenance window; confirm human approval checklist (Section 6 below) is signed off.
2. **Stop StratLab Smart Money collector and freeze source writes.** Confirm zero active collector heartbeats in StratLab.
3. Export StratLab final delta since the dry-run checkpoint and record final checkpoint cursor.
4. Copy final delta into Terminal SQLite via `runDryRunCopy()` and verify `reconcileShadowRead().matched === true`.
5. Verify **Alert Dedupe Ledger** (`smart_money_alert_deliveries`) contains every already-delivered StratLab alert key (`status = 'delivered'`).
6. Verify **No Proxy Loop** (`assertNoProxyLoop`):
   - First flip Terminal routing so Terminal serves Smart Money from its local module (`SMART_MONEY_OWNERSHIP_MODE=terminal-owned`) and **stops calling StratLab Smart Money read endpoints**.
   - Only **after** Terminal stops calling StratLab may StratLab enable any compatibility forwarding to Terminal.
7. Acquire destination ownership fence by starting Terminal's single collector (`SMART_MONEY_COLLECTOR_ENABLED=true`, `SMART_MONEY_OWNERSHIP_MODE=terminal-owned`) and confirm `GET /api/v1/modules/smart-money/health` returns:
   - `lifecycle: "running"`, `ownershipMode: "terminal-owned"`, `collector.active: true`, `collector.fenceToken >= 1`, `store.journalMode: "wal"`.

### Step 7 — Post-Cutover Probes & Alert Dedupe Verification
- Verify `/api/v1/modules/smart-money/health`, `/signals`, `/wallets`, `/ranking`, and `/snapshots/export` (with scoped token `smart-money.snapshot.read`).
- Confirm redelivery of any pre-cutover `sourceEventId` produces **0 duplicate alerts** (`smart_money_alert_deliveries` unique constraint `(tenant_id, idempotency_key)`).
- Confirm new post-cutover writes survive a full Terminal server restart (`SIGINT`/`SIGTERM` -> start -> health/count check).
- Confirm StratLab can pull an authenticated point-in-time snapshot (`availableAt <= decisionTime`) with matching `contentDigest`.

### Step 8 — Read-Only Acceptance Window
- Keep StratLab Smart Money tables **read-only** (no dual-writes) for the agreed acceptance window (e.g., 7 days).
- Take an encrypted post-cutover backup of Terminal's SQLite DB and run `restore-verify`.

### Step 9 — Rollback & Reverse-Delta Procedure
> **CRITICAL:** Never blindly switch URLs back or restart a stale source database after Terminal has accepted new writes.

- **Case A — Rollback BEFORE any new Terminal writes:**
  1. Stop Terminal collector (`SMART_MONEY_COLLECTOR_ENABLED=false`) so Terminal releases `smart_money_collector_leases`.
  2. Switch Terminal routing back to `SMART_MONEY_OWNERSHIP_MODE=shadow` (T04 read-only StratLab adapter).
  3. Re-enable StratLab collector after verifying Terminal lease `releasedAtMs != null`.

- **Case B — Rollback AFTER new Terminal writes (Reverse-Delta Protocol):**
  1. **Freeze both sides:** stop Terminal collector (`SMART_MONEY_COLLECTOR_ENABLED=false`, verify lease released) and keep StratLab writes frozen.
  2. Take an encrypted backup of Terminal's SQLite DB (`backup` + `restore-verify`).
  3. Export post-cutover delta from Terminal using `exportReverseDelta({ store, tenantMap, afterIso: cutoverCheckpoint.lastAvailableAt })`.
  4. Apply the exported signals, wallets, and alert dedupe records idempotently back into StratLab's frozen source store.
  5. Reconcile per-entity counts and canonical content hashes (`buildCanonicalEntityHashes`) between Terminal and restored StratLab (`matched === true`).
  6. Transfer ownership fence back to StratLab collector, disable StratLab->Terminal compatibility forwarding first (preventing proxy loops), and re-point Terminal to `SMART_MONEY_OWNERSHIP_MODE=shadow`.

### Step 10 — Source Table Retirement (Post-Acceptance Only)
- Delete StratLab operational Smart Money tables **only** after:
  1. Backup retention policy is met and verified via `restore-verify`.
  2. Reverse-delta rehearsal passed and is archived.
  3. Written human sign-off from both Terminal and StratLab owners.

---

## 4. Automated Staging Rehearsal Command

Execute the full end-to-end staging rehearsal (encrypted source backup/restore, dry run + idempotency check, rejects report, shadow-read reconciliation, ownership fence acquisition, proxy-loop check, alert dedupe verification, destination SQLite backup/restore, and reverse-delta rollback):

```bash
node scripts/smart-money-migration.ts rehearse-staging
```

This command enforces a hard safety guard and **refuses to run if `TERMINAL_PROFILE=remote`**.

---

## 5. Acceptance Criteria

- [ ] Source and destination wallet, watchlist/preferences, signal, and alert-ledger counts and canonical SHA-256 hashes match 100%.
- [ ] Rejects report reviewed and signed off with zero unexpected drops and zero default-admin ownership fallbacks.
- [ ] Canonical `instrumentId`, `sourceEventId`, `walletId`, and StratLab research deep links remain intact.
- [ ] Zero duplicate alerts fired across cutover; new post-cutover alerts deliver once.
- [ ] Single collector lease enforced (`fenceToken` monotonic; competing collector rejected).
- [ ] Zero proxy loops between Terminal and StratLab compatibility routes.
- [ ] New destination writes survive process restart and WAL backup/restore proof.
- [ ] StratLab imports authenticated point-in-time snapshots (`availableAt <= decisionTime`) without owning the live collector.

---

## 6. Human Approval Checklist Required Before Production Cutover

A human operator must explicitly review and approve **every** item below before authorizing any production cutover:

1. **Maintenance window & rollback budget:** Approved start/end UTC window, maximum allowed downtime, and rollback trigger thresholds.
2. **StratLab S05 readiness sign-off:** Confirmation from StratLab repo/owner that S05 export, collector stop procedure, and read-only compatibility shim are deployed and tested in staging.
3. **Tenant ownership mapping approval:** Signed-off `sourceTenantId -> terminalTenantId` mapping table and explicit disposition of every item in the staging Rejects Report.
4. **Backup key & off-host storage custody:** Verification that `SMART_MONEY_MIGRATION_BACKUP_KEY` is stored in the approved secret manager and encrypted backups are replicated off-host with verified restore proof.
5. **Routing & proxy-loop cutover sequence:** Approval of the exact flag flip order (`SMART_MONEY_OWNERSHIP_MODE=terminal-owned` + `SMART_MONEY_COLLECTOR_ENABLED=true` on Terminal BEFORE enabling any StratLab->Terminal forwarding).
6. **Live provider configuration & retention policy:** Approval of the live `SignalProvider` credentials (not `NullSignalProvider`), `SMART_MONEY_RETENTION_DAYS`, and `SMART_MONEY_EXPORT_SCOPES` for StratLab's snapshot reader token.
7. **Post-cutover acceptance window & source deletion date:** Explicit duration of StratLab read-only retention before Step 10 deletion is permitted.
