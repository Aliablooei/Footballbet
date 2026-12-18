// Regenerates migrations/0100_epicore_v2_additive_tables.sql from schema/expected-schema.js
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { additiveMigrationSql, additiveMigrationSql0101, EXISTING, OPTIONAL_INDEXES, allTableNames } from "../schema/expected-schema.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
writeFileSync(join(root, "migrations", "0100_epicore_v2_additive_tables.sql"), additiveMigrationSql());
writeFileSync(join(root, "migrations", "0101_epicore_v2_stats_attempts.sql"), additiveMigrationSql0101());
writeFileSync(join(root, "scripts", "optional-indexes.sql"), "-- Run ONLY after confirming the columns exist (GET /admin/schema-check).\n" + OPTIONAL_INDEXES.map((s) => s + ";").join("\n") + "\n");
const pragma = allTableNames().map((t) => `SELECT '${t}' AS table_name, name, type, "notnull", pk FROM pragma_table_info('${t}');`).join("\n");
writeFileSync(join(root, "scripts", "pragma-dump.sql"), "-- READ-ONLY. wrangler d1 execute epicore-db --remote --file=scripts/pragma-dump.sql --json\n" + pragma + "\n");
console.log("generated", Object.keys(EXISTING).length, "existing +", allTableNames().length - Object.keys(EXISTING).length, "additive tables");
