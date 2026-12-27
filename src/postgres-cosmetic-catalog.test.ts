import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import test from "node:test";

const databaseUrl = process.env.DATABASE_URL;

test(
  "cosmetic catalog migration is repeatable and category dictionary supports appearance-only families",
  { skip: !databaseUrl },
  async () => {
    const schema = "psz_cosmetic_catalog_test_" + randomUUID().replaceAll("-", "");
    const admin = new Pool({ connectionString: databaseUrl, max: 2 });
    await admin.query('CREATE SCHEMA "' + schema + '"');
    const pool = new Pool({
      connectionString: databaseUrl,
      max: 2,
      options: "-c search_path=" + schema,
    });

    try {
      const migration = await readFile(
        new URL("../migrations/075_cosmetic_definitions.sql", import.meta.url),
        "utf8",
      );
      await pool.query(migration);
      await pool.query(migration);

      const categories = await pool.query(
        "SELECT category_key FROM cosmetic_categories ORDER BY category_key",
      );
      assert.deepEqual(categories.rows, [
        { category_key: "avatar_frame" },
        { category_key: "character_outfit" },
        { category_key: "gloves" },
        { category_key: "medal" },
        { category_key: "melee_finish" },
        { category_key: "player_emblem" },
        { category_key: "player_title" },
        { category_key: "profile_background" },
        { category_key: "spray" },
        { category_key: "sticker" },
        { category_key: "weapon_charm" },
        { category_key: "weapon_finish" },
      ]);

      await pool.query(
        "INSERT INTO cosmetic_definitions " +
        "(cosmetic_id, category, display_name, presentation_key, steam_market_eligible) " +
        "VALUES ($1, $2, $3, $4, $5), ($6, $7, $8, $9, $10), ($11, $12, $13, $14, $15)",
        [
          "outfit_recon_01", "character_outfit", "Recon Outfit", "outfits/recon_01", true,
          "finish_rifle_01", "weapon_finish", "Carbon Finish", "weapon-finishes/carbon_01", true,
          "spray_biohazard_01", "spray", "Biohazard Mark", "sprays/biohazard_01", false,
        ],
      );
      await pool.query(
        "INSERT INTO cosmetic_definitions (cosmetic_id, category, display_name, presentation_key) " +
        "VALUES ('knife_tactical_01', 'melee_finish', 'Tactical Knife', 'melee/knives/tactical_01')",
      );

      const rows = await pool.query(
        "SELECT cosmetic_id, category, steam_market_eligible FROM cosmetic_definitions ORDER BY cosmetic_id",
      );
      assert.deepEqual(rows.rows, [
        { cosmetic_id: "finish_rifle_01", category: "weapon_finish", steam_market_eligible: true },
        { cosmetic_id: "knife_tactical_01", category: "melee_finish", steam_market_eligible: false },
        { cosmetic_id: "outfit_recon_01", category: "character_outfit", steam_market_eligible: true },
        { cosmetic_id: "spray_biohazard_01", category: "spray", steam_market_eligible: false },
      ]);

      await assert.rejects(
        pool.query(
          "INSERT INTO cosmetic_definitions (cosmetic_id, category, display_name, presentation_key) " +
          "VALUES ('invalid_item', 'unknown_family', 'Invalid', 'invalid/item')",
        ),
        { code: "23503" },
      );
      await assert.rejects(
        pool.query(
          "INSERT INTO cosmetic_definitions (cosmetic_id, category, display_name, presentation_key) " +
          "VALUES ('blank_name', 'character_outfit', '   ', 'outfits/blank')",
        ),
        { code: "23514" },
      );
      await assert.rejects(
        pool.query(
          "INSERT INTO cosmetic_definitions (cosmetic_id, category, display_name, presentation_key) " +
          "VALUES ('bad/key', 'weapon_finish', 'Bad key', 'weapon-finishes/bad')",
        ),
        { code: "23514" },
      );

      const columns = await pool.query<{ column_name: string }>(
        "SELECT column_name FROM information_schema.columns " +
        "WHERE table_schema = $1 AND table_name = 'cosmetic_definitions' ORDER BY ordinal_position",
        [schema],
      );
      assert.deepEqual(columns.rows.map(row => row.column_name), [
        "cosmetic_id",
        "category",
        "display_name",
        "description",
        "presentation_key",
        "steam_market_eligible",
        "is_active",
        "created_at",
        "updated_at",
      ]);
    } finally {
      await pool.end();
      await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
      await admin.end();
    }
  },
);
