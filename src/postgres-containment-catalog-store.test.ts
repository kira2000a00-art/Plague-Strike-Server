import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { PostgresContainmentCatalogStore } from "./postgres-containment-catalog-store.js";

const databaseUrl = process.env.DATABASE_URL;

test("Containment catalog publication, immutable releases and match-wide unique hero picks", {skip:!databaseUrl}, async () => {
  const schema = "psz_containment_catalog_" + randomUUID().replaceAll("-","");
  const admin = new Pool({connectionString:databaseUrl,max:2});
  await admin.query('CREATE SCHEMA "' + schema + '"');
  const pool = new Pool({connectionString:databaseUrl,max:6,options:"-c search_path="+schema});
  try {
    await pool.query("CREATE TABLE matchmaking_matches (match_id UUID PRIMARY KEY, playlist TEXT NOT NULL, status TEXT NOT NULL)");
    await pool.query("CREATE TABLE matchmaking_match_players (match_id UUID NOT NULL REFERENCES matchmaking_matches(match_id), account_id TEXT NOT NULL, PRIMARY KEY(match_id,account_id))");
    await pool.query(await readFile(new URL("../migrations/055_containment_catalog_and_hero_picks.sql",import.meta.url),"utf8"));
    const store = new PostgresContainmentCatalogStore(pool);
    const releaseId = await store.createDraftRelease(1);
    await store.upsertDraftEntry({catalogReleaseId:releaseId,category:"map",entityId:"containment_map",definition:{topology:{
      bases:[{id:"base_a"},{id:"base_b"}],lanes:[{id:"lane_top"},{id:"lane_mid"},{id:"lane_bottom"}],
      jungleZones:[{id:"jungle_a"}],neutralCamps:[{id:"camp_a"}],bossEncounters:[{id:"boss_a"}],
    }}});
    await store.upsertDraftEntry({catalogReleaseId:releaseId,category:"ability",entityId:"ability_alpha",definition:{}});
    await store.upsertDraftEntry({catalogReleaseId:releaseId,category:"hero",entityId:"hero_alpha",definition:{abilityIds:["ability_alpha"]}});\n    await store.upsertDraftEntry({catalogReleaseId:releaseId,category:"hero",entityId:"hero_beta",definition:{abilityIds:["ability_alpha"]}});
    await store.upsertDraftEntry({catalogReleaseId:releaseId,category:"item",entityId:"component_a",definition:{}});
    await store.upsertDraftEntry({catalogReleaseId:releaseId,category:"item",entityId:"item_a",definition:{recipe:{components:[{itemId:"component_a",quantity:2}],currencyCost:0}}});
    await store.publishDraftRelease(releaseId);
    await assert.rejects(store.upsertDraftEntry({catalogReleaseId:releaseId,category:"hero",entityId:"hero_beta",definition:{abilityIds:["ability_alpha"]}}),/Catalog entries can only be changed/);

    const matchId = randomUUID();
    await pool.query("INSERT INTO matchmaking_matches(match_id,playlist,status) VALUES($1,'containment','allocation_pending')",[matchId]);
    for (const accountId of ["p1","p2","p3","p4","p5","p6","p7","p8","p9","p10"]) {
      await pool.query("INSERT INTO matchmaking_match_players(match_id,account_id) VALUES($1,$2)",[matchId,accountId]);
    }
    assert.equal(await store.assignPublishedCatalogToMatch(matchId,releaseId),"assigned");
    assert.equal(await store.assignPublishedCatalogToMatch(matchId,releaseId),"already_assigned");
    assert.equal(await store.pickHero(matchId,"p1","hero_alpha"),"selected");
    assert.equal(await store.pickHero(matchId,"p1","hero_alpha"),"already_selected");
    assert.equal(await store.pickHero(matchId,"p2","hero_alpha"),"hero_already_selected");
    assert.equal(await store.pickHero(matchId,"outsider","hero_alpha"),"match_not_open");
    const catalog = await store.getPublishedCatalogForMatch(matchId);
    assert.equal(catalog?.version,1);
    assert.equal(catalog?.entries.length,6);\n    const concurrentPicks = await Promise.all([store.pickHero(matchId,"p3","hero_beta"),store.pickHero(matchId,"p4","hero_beta")]);\n    assert.equal(concurrentPicks.filter(result=>result==="selected").length,1);\n    assert.equal(concurrentPicks.filter(result=>result==="hero_already_selected").length,1);
    await pool.query("UPDATE matchmaking_matches SET status='in_progress' WHERE match_id=$1",[matchId]);
    assert.equal(await store.pickHero(matchId,"p2","hero_alpha"),"match_not_open");
    await assert.rejects(pool.query("DELETE FROM matchmaking_match_hero_picks WHERE match_id=$1",[matchId]),/hero selection is locked/i);
  } finally {
    await pool.end();
    await admin.query('DROP SCHEMA "'+schema+'" CASCADE');
    await admin.end();
  }
});
