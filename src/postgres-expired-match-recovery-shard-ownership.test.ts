import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import test from "node:test";

const databaseUrl = process.env.DATABASE_URL;

interface Lease {
  shard_id: number;
  owner_id: string;
  ownership_epoch: string;
  lease_expires_at: Date;
}

async function claimNext(pool: Pool, ownerId: string, leaseSeconds: number): Promise<Lease | null> {
  const result = await pool.query<Lease>(
    "WITH candidate AS (" +
    "SELECT shard_id FROM recovery_shard_ownership " +
    "WHERE owner_id IS NULL OR lease_expires_at <= clock_timestamp() " +
    "ORDER BY shard_id FOR UPDATE SKIP LOCKED LIMIT 1" +
    ") UPDATE recovery_shard_ownership AS lease SET owner_id = $1::uuid, " +
    "ownership_epoch = lease.ownership_epoch + 1, " +
    "lease_expires_at = clock_timestamp() + ($2::int * INTERVAL '1 second') " +
    "FROM candidate WHERE lease.shard_id = candidate.shard_id " +
    "RETURNING lease.shard_id, lease.owner_id, lease.ownership_epoch::text, lease.lease_expires_at",
    [ownerId, leaseSeconds],
  );
  return result.rows[0] ?? null;
}

async function claimSpecific(
  pool: Pool,
  shardId: number,
  ownerId: string,
  leaseSeconds: number,
): Promise<Lease | null> {
  const result = await pool.query<Lease>(
    "UPDATE recovery_shard_ownership SET owner_id = $2::uuid, " +
    "ownership_epoch = ownership_epoch + 1, " +
    "lease_expires_at = clock_timestamp() + ($3::int * INTERVAL '1 second') " +
    "WHERE shard_id = $1 AND (owner_id IS NULL OR lease_expires_at <= clock_timestamp()) " +
    "RETURNING shard_id, owner_id, ownership_epoch::text, lease_expires_at",
    [shardId, ownerId, leaseSeconds],
  );
  return result.rows[0] ?? null;
}

async function renew(pool: Pool, lease: Lease, leaseSeconds: number): Promise<boolean> {
  const result = await pool.query(
    "UPDATE recovery_shard_ownership SET lease_expires_at = clock_timestamp() + ($4::int * INTERVAL '1 second') " +
    "WHERE shard_id = $1 AND owner_id = $2::uuid AND ownership_epoch = $3::bigint " +
    "AND lease_expires_at > clock_timestamp()",
    [lease.shard_id, lease.owner_id, lease.ownership_epoch, leaseSeconds],
  );
  return result.rowCount === 1;
}

async function release(pool: Pool, lease: Lease): Promise<boolean> {
  const result = await pool.query(
    "UPDATE recovery_shard_ownership SET owner_id = NULL, lease_expires_at = clock_timestamp() " +
    "WHERE shard_id = $1 AND owner_id = $2::uuid AND ownership_epoch = $3::bigint " +
    "AND lease_expires_at > clock_timestamp()",
    [lease.shard_id, lease.owner_id, lease.ownership_epoch],
  );
  return result.rowCount === 1;
}

async function owns(pool: Pool, lease: Lease): Promise<boolean> {
  const result = await pool.query<{ owned: boolean }>(
    "SELECT owner_id = $2::uuid AND ownership_epoch = $3::bigint " +
    "AND lease_expires_at > clock_timestamp() AS owned " +
    "FROM recovery_shard_ownership WHERE shard_id = $1",
    [lease.shard_id, lease.owner_id, lease.ownership_epoch],
  );
  return result.rows[0]?.owned === true;
}

test("recovery shard lease prototype fences stale owners and reassigns expired or released shards", {
  skip: !databaseUrl,
}, async () => {
  const schema = "psz_shard_ownership_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({ connectionString: databaseUrl, max: 2 });
  await admin.query('CREATE SCHEMA "' + schema + '"');
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 24,
    options: "-c search_path=" + schema,
  });

  try {
    await pool.query(
      "CREATE TABLE recovery_shard_ownership (" +
      "shard_id INTEGER PRIMARY KEY CHECK (shard_id >= 0 AND shard_id < 16), " +
      "owner_id UUID NULL, " +
      "ownership_epoch BIGINT NOT NULL DEFAULT 0 CHECK (ownership_epoch >= 0), " +
      "lease_expires_at TIMESTAMPTZ NOT NULL DEFAULT '-infinity'::timestamptz, " +
      "CHECK ((owner_id IS NULL) OR (lease_expires_at > '-infinity'::timestamptz)))",
    );
    await pool.query(
      "INSERT INTO recovery_shard_ownership (shard_id) SELECT generate_series(0, 15)",
    );

    // Four live worker incarnations claim all sixteen shards concurrently.
    const workers = Array.from({ length: 4 }, () => randomUUID());
    const claims = await Promise.all(
      Array.from({ length: 16 }, (_, index) => claimNext(pool, workers[index % workers.length]!, 60)),
    );
    assert.equal(claims.filter(Boolean).length, 16, "each available shard must be assigned once");
    const assigned = claims.filter((lease): lease is Lease => lease !== null);
    assert.equal(new Set(assigned.map(lease => lease.shard_id)).size, 16,
      "SKIP LOCKED claims must not assign one shard twice");
    assert.equal(new Set(assigned.map(lease => lease.ownership_epoch)).size, 1);
    assert.ok(assigned.every(lease => lease.ownership_epoch === "1"));
    assert.ok((await pool.query(
      "SELECT COUNT(DISTINCT owner_id)::int AS count FROM recovery_shard_ownership",
    )).rows[0]!.count <= 4);

    // A valid heartbeat extends the lease without changing its fencing epoch.
    const original = assigned[0]!;
    assert.equal(await renew(pool, original, 60), true);
    assert.equal(await owns(pool, original), true);
    const staleEpoch = { ...original, ownership_epoch: "0" };
    assert.equal(await renew(pool, staleEpoch, 60), false,
      "a stale fencing epoch must not renew a shard lease");

    // Simulate a crashed worker by expiring one lease using the database clock.
    await pool.query(
      "UPDATE recovery_shard_ownership SET lease_expires_at = clock_timestamp() - INTERVAL '1 second' " +
      "WHERE shard_id = $1",
      [original.shard_id],
    );
    const replacement = randomUUID();
    const takeover = await claimSpecific(pool, original.shard_id, replacement, 60);
    assert.ok(takeover);
    assert.equal(takeover.ownership_epoch, "2",
      "takeover must advance the fencing epoch");
    assert.equal(await owns(pool, original), false,
      "the previous worker must lose ownership after takeover");
    assert.equal(await renew(pool, original, 60), false,
      "the previous worker must not renew after takeover");
    assert.equal(await owns(pool, takeover), true);

    // A worker-count change is handled by lease expiry or explicit release,
    // not by two workers concurrently processing the same shard.
    assert.equal(await claimSpecific(pool, takeover.shard_id, randomUUID(), 60), null,
      "an unexpired owner cannot be displaced by a newly started worker");
    assert.equal(await release(pool, takeover), true,
      "a graceful worker may release only its own current lease");
    const afterReleaseOwner = randomUUID();
    const afterRelease = await claimSpecific(pool, takeover.shard_id, afterReleaseOwner, 60);
    assert.ok(afterRelease);
    assert.equal(afterRelease.ownership_epoch, "3",
      "graceful reassignment must advance the fencing epoch");
    assert.equal(await release(pool, takeover), false,
      "a stale owner cannot release a lease now held by another worker");

    // Expired leases can be reclaimed after another worker disappears; no
    // process-local clock or static worker-to-shard mapping is involved.
    await pool.query(
      "UPDATE recovery_shard_ownership SET lease_expires_at = clock_timestamp() - INTERVAL '1 second' " +
      "WHERE shard_id = $1",
      [afterRelease.shard_id],
    );
    const thirdOwner = randomUUID();
    const thirdLease = await claimSpecific(pool, afterRelease.shard_id, thirdOwner, 60);
    assert.ok(thirdLease);
    assert.equal(thirdLease.ownership_epoch, "4");
    assert.equal(await owns(pool, afterRelease), false);
    assert.equal(await owns(pool, thirdLease), true);

    const integrity = await pool.query<{ total: number; assigned: number; unique_shards: number }>(
      "SELECT COUNT(*)::int AS total, COUNT(owner_id)::int AS assigned, " +
      "COUNT(DISTINCT shard_id)::int AS unique_shards FROM recovery_shard_ownership",
    );
    assert.deepEqual(integrity.rows[0], { total: 16, assigned: 16, unique_shards: 16 });
  } finally {
    await pool.end();
    await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
    await admin.end();
  }
});
