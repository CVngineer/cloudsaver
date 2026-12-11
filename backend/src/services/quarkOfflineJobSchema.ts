import { QueryTypes, Sequelize } from "sequelize";

const table = "quark_offline_jobs";
const replacement = "quark_offline_jobs_schema_repair_v1";
const columns = [
  ["id", "UUID", 0, 1, null], ["userId", "UUID", 1, 0, null],
  ["idempotencyKey", "UUID", 1, 0, null], ["requestHash", "VARCHAR(64)", 1, 0, null],
  ["infoHash", "VARCHAR(40)", 1, 0, null], ["title", "TEXT", 1, 0, null],
  ["targetFolderId", "VARCHAR(255)", 1, 0, null], ["selectedFileCount", "INTEGER", 1, 0, null],
  ["status", "VARCHAR(255)", 1, 0, null], ["progress", "FLOAT", 1, 0, "0"],
  ["providerTaskId", "VARCHAR(255)", 0, 0, null], ["savedFileIds", "JSON", 1, 0, "[]"],
  ["actionId", "INTEGER", 0, 0, null], ["actionStatus", "VARCHAR(255)", 1, 0, "none"],
  ["nextPollAt", "DATETIME", 1, 0, null], ["createdAt", "DATETIME", 1, 0, null],
  ["updatedAt", "DATETIME", 1, 0, null],
] as const;
const quoted = (name: string) => `"${name.replace(/"/g, '""')}"`;
const normalizeDefault = (value: unknown) => value == null ? null : String(value).replace(/^\((.*)\)$/, "$1").replace(/^'(.*)'$/, "$1");
const fail = (): never => { throw new Error("Unsupported quark_offline_jobs schema; no repair was applied"); };

/** Repairs only the known SQLite composite-unique regression; never changes job data. */
export async function ensureQuarkOfflineJobSchema(sequelize: Sequelize): Promise<{ repaired: boolean }> {
  return sequelize.transaction(async (transaction) => {
    const select = <T extends object>(sql: string) => sequelize.query<T>(sql, { type: QueryTypes.SELECT, transaction });
    const run = (sql: string) => sequelize.query(sql, { transaction });
    const schema = await select<{ name: string; sql: string }>(`SELECT name, sql FROM sqlite_master WHERE type='table' AND name='${table}'`);
    if (schema.length !== 1) fail();
    const actual = await select<{ name: string; type: string; notnull: number; pk: number; dflt_value: unknown }>(`PRAGMA table_info('${table}')`);
    if (actual.length !== columns.length || columns.some(([name, type, notnull, pk, defaultValue], index) => {
      const found = actual[index];
      return !found || found.name !== name || found.type.toUpperCase() !== type || found.notnull !== notnull
        || found.pk !== pk || normalizeDefault(found.dflt_value) !== defaultValue;
    })) fail();
    const foreignKeys = await select<{ table: string; from: string; to: string; on_delete: string; on_update: string; match: string }>(`PRAGMA foreign_key_list('${table}')`);
    if (foreignKeys.length !== 1 || foreignKeys[0].table !== "users" || foreignKeys[0].from !== "userId"
      || foreignKeys[0].to !== "userId" || !["NO ACTION", "CASCADE"].includes(foreignKeys[0].on_delete)
      || !["NO ACTION", "CASCADE"].includes(foreignKeys[0].on_update) || foreignKeys[0].match !== "NONE") fail();
    const indexes = await select<{ name: string; unique: number; origin: string; partial: number }>(`PRAGMA index_list('${table}')`);
    let badUnique = false, composite = false, pollIndex = false, unknownIndex = false;
    for (const index of indexes) {
      const info = await select<{ name: string }>(`PRAGMA index_info(${quoted(index.name)})`);
      const extended = await select<{ key: number; desc: number; coll: string }>(`PRAGMA index_xinfo(${quoted(index.name)})`);
      const names = info.map((item) => item.name).join(",");
      if (index.partial || extended.some((item) => item.key && (item.desc || item.coll !== "BINARY"))) { unknownIndex = true; continue; }
      if (index.unique && names === "id") continue;
      if (index.unique && names === "userId,idempotencyKey") { composite = true; continue; }
      if (index.unique && ["userId", "idempotencyKey"].includes(names)) { badUnique = true; continue; }
      if (!index.unique && names === "status,nextPollAt") { pollIndex = true; continue; }
      unknownIndex = true;
    }
    const needsRepair = badUnique || !composite || !pollIndex || foreignKeys[0].on_delete !== "CASCADE";
    if (!needsRepair) return { repaired: false };
    if (unknownIndex) fail();
    // Refuse unknown table features rather than dropping them during replacement.
    const triggers = await select<{ name: string }>(`SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='${table}'`);
    if (triggers.length || /\b(CHECK|COLLATE|GENERATED|WITHOUT\s+ROWID|STRICT)\b/i.test(schema[0].sql)) fail();
    const allTables = await select<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*'");
    if (allTables.some((item) => item.name === replacement)) fail();
    for (const other of allTables) {
      if (other.name === table) continue;
      const incoming = await select<{ table: string }>(`PRAGMA foreign_key_list(${quoted(other.name)})`);
      if (incoming.some((key) => key.table.toLowerCase() === table)) fail();
    }
    const before = await select<{ count: number }>(`SELECT COUNT(*) AS count FROM ${quoted(table)}`);
    await run(`CREATE TABLE ${quoted(replacement)} (
      id UUID PRIMARY KEY, userId UUID NOT NULL REFERENCES users(userId) ON DELETE CASCADE ON UPDATE ${foreignKeys[0].on_update},
      idempotencyKey UUID NOT NULL, requestHash VARCHAR(64) NOT NULL, infoHash VARCHAR(40) NOT NULL,
      title TEXT NOT NULL, targetFolderId VARCHAR(255) NOT NULL, selectedFileCount INTEGER NOT NULL,
      status VARCHAR(255) NOT NULL, progress FLOAT NOT NULL DEFAULT 0, providerTaskId VARCHAR(255),
      savedFileIds JSON NOT NULL DEFAULT '[]', actionId INTEGER, actionStatus VARCHAR(255) NOT NULL DEFAULT 'none',
      nextPollAt DATETIME NOT NULL, createdAt DATETIME NOT NULL, updatedAt DATETIME NOT NULL
    )`);
    const fieldList = columns.map(([name]) => quoted(name)).join(",");
    await run(`INSERT INTO ${quoted(replacement)} (${fieldList}) SELECT ${fieldList} FROM ${quoted(table)}`);
    const copied = await select<{ count: number }>(`SELECT COUNT(*) AS count FROM ${quoted(replacement)}`);
    if (copied[0]?.count !== before[0]?.count) fail();
    await run(`DROP TABLE ${quoted(table)}`);
    await run(`ALTER TABLE ${quoted(replacement)} RENAME TO ${quoted(table)}`);
    await run(`CREATE UNIQUE INDEX quark_offline_jobs_user_id_idempotency_key ON ${quoted(table)} (userId,idempotencyKey)`);
    await run(`CREATE INDEX quark_offline_jobs_status_next_poll_at ON ${quoted(table)} (status,nextPollAt)`);
    if ((await select(`PRAGMA foreign_key_check('${table}')`)).length) fail();
    return { repaired: true };
  });
}
