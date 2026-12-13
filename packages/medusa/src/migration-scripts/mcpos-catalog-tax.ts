import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { ExecArgs } from "@medusajs/framework/types"
import {
  MCPOS_CATALOG_INBOX_TABLE,
  MCPOS_CATALOG_STATE_TABLE,
  MCPOS_TAX_SNAPSHOT_TABLE,
} from "../utils/mcpos-postgres-store"

export const requiredColumns: Record<
  string,
  Record<string, { dataType: string; nullable: "NO" }>
> = {
  [MCPOS_CATALOG_STATE_TABLE]: {
    "scope_key": { dataType: "text", nullable: "NO" },
    "event_source": { dataType: "text", nullable: "NO" },
    "event_id": { dataType: "text", nullable: "NO" },
    "external_version": { dataType: "bigint", nullable: "NO" },
    "fingerprint": { dataType: "text", nullable: "NO" },
    "payload": { dataType: "jsonb", nullable: "NO" },
  },
  [MCPOS_CATALOG_INBOX_TABLE]: {
    "event_source": { dataType: "text", nullable: "NO" },
    "event_id": { dataType: "text", nullable: "NO" },
    "scope_key": { dataType: "text", nullable: "NO" },
    "external_version": { dataType: "bigint", nullable: "NO" },
    "fingerprint": { dataType: "text", nullable: "NO" },
    "payload": { dataType: "jsonb", nullable: "NO" },
  },
  [MCPOS_TAX_SNAPSHOT_TABLE]: {
    "scope_key": { dataType: "text", nullable: "NO" },
    "tax_decision_id": { dataType: "text", nullable: "NO" },
    "store_id": { dataType: "text", nullable: "NO" },
    "channel_id": { dataType: "text", nullable: "NO" },
    "currency_code": { dataType: "text", nullable: "NO" },
    "tax_version": { dataType: "bigint", nullable: "NO" },
    "valid_from": { dataType: "timestamp with time zone", nullable: "NO" },
    "valid_until": { dataType: "timestamp with time zone", nullable: "NO" },
    "snapshot": { dataType: "jsonb", nullable: "NO" },
    "fingerprint": { dataType: "text", nullable: "NO" },
  },
}

export const primaryKeys: Record<string, string[]> = {
  [MCPOS_CATALOG_STATE_TABLE]: ["scope_key"],
  [MCPOS_CATALOG_INBOX_TABLE]: ["event_source", "event_id"],
  [MCPOS_TAX_SNAPSHOT_TABLE]: ["scope_key"],
}

type ColumnRow = {
  column_name: string
  data_type: string
  is_nullable: "YES" | "NO"
}

export const validateMcposSchema = async (knex: any): Promise<void> => {
  for (const [table, columns] of Object.entries(requiredColumns)) {
    const rows: ColumnRow[] = await knex("information_schema.columns")
      .select("column_name", "data_type", "is_nullable")
      .where({ table_schema: "public", table_name: table })
    const actual = new Map<string, ColumnRow>(
      rows.map((row) => [row.column_name, row])
    )
    for (const [column, expected] of Object.entries(columns)) {
      const found = actual.get(column)
      if (!found || found.data_type !== expected.dataType || found.is_nullable !== expected.nullable) {
        throw new Error(
          `MCPOS migration schema mismatch for ${table}.${column}: expected ${expected.dataType} NOT NULL`
        )
      }
    }
  }

  for (const [table, expectedColumns] of Object.entries(primaryKeys)) {
    const constraints = await knex("information_schema.table_constraints")
      .select("constraint_name")
      .where({ table_schema: "public", table_name: table, constraint_type: "PRIMARY KEY" })
    if (constraints.length !== 1) {
      throw new Error(`MCPOS migration schema mismatch for ${table}: expected one primary key`)
    }
    const keyRows = await knex("information_schema.key_column_usage")
      .select("column_name", "ordinal_position")
      .where({
        table_schema: "public",
        table_name: table,
        constraint_name: constraints[0].constraint_name,
      })
      .orderBy("ordinal_position")
    if (keyRows.map((row: { column_name: string }) => row.column_name).join(",") !== expectedColumns.join(",")) {
      throw new Error(`MCPOS migration schema mismatch for ${table}: primary key columns differ`)
    }
  }

  const indexes = await knex.raw(
    `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = ?`,
    [MCPOS_TAX_SNAPSHOT_TABLE]
  )
  if (!indexes.rows.some((row: { indexname: string; indexdef: string }) =>
    row.indexname === "IDX_mcpos_tax_snapshot_scope" && row.indexdef.includes("UNIQUE INDEX")
  )) {
    throw new Error(`MCPOS migration schema mismatch for ${MCPOS_TAX_SNAPSHOT_TABLE}: required unique index missing`)
  }
}

/** Registered with Medusa's migration-script runner; reruns are idempotent. */
export const up = async ({ container }: ExecArgs): Promise<void> => {
  const knex = container.resolve<any>(ContainerRegistrationKeys.PG_CONNECTION)
  await knex.transaction(async (transaction: any) => {
    await transaction.raw(`
      CREATE TABLE IF NOT EXISTS "${MCPOS_CATALOG_STATE_TABLE}" (
        scope_key text PRIMARY KEY,
        event_source text NOT NULL,
        event_id text NOT NULL,
        external_version bigint NOT NULL,
        fingerprint text NOT NULL,
        payload jsonb NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS "${MCPOS_CATALOG_INBOX_TABLE}" (
        event_source text NOT NULL,
        event_id text NOT NULL,
        scope_key text NOT NULL,
        external_version bigint NOT NULL,
        fingerprint text NOT NULL,
        payload jsonb NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (event_source, event_id)
      );
      CREATE TABLE IF NOT EXISTS "${MCPOS_TAX_SNAPSHOT_TABLE}" (
        scope_key text PRIMARY KEY,
        tax_decision_id text NOT NULL,
        store_id text NOT NULL,
        channel_id text NOT NULL,
        currency_code text NOT NULL,
        tax_version bigint NOT NULL,
        valid_from timestamptz NOT NULL,
        valid_until timestamptz NOT NULL,
        snapshot jsonb NOT NULL,
        fingerprint text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS "IDX_mcpos_tax_snapshot_scope"
        ON "${MCPOS_TAX_SNAPSHOT_TABLE}" (tax_decision_id, store_id, channel_id, currency_code);
      ALTER TABLE "${MCPOS_CATALOG_STATE_TABLE}"
        ADD COLUMN IF NOT EXISTS payload jsonb NOT NULL DEFAULT '{}'::jsonb;
      ALTER TABLE "${MCPOS_CATALOG_INBOX_TABLE}"
        ADD COLUMN IF NOT EXISTS payload jsonb NOT NULL DEFAULT '{}'::jsonb;
    `)
    await validateMcposSchema(transaction)
  })
}

/**
 * Manual operator rollback only. Medusa's migration runner registers the
 * default export as an up-only migration and does not invoke this function.
 * Take a backup and stop writers before calling it from a reviewed operator
 * command; this is intentionally not normal migration rollback support.
 */
export const operatorRollback = async ({ container }: ExecArgs): Promise<void> => {
  const knex = container.resolve<any>(ContainerRegistrationKeys.PG_CONNECTION)
  await knex.transaction(async (transaction: any) => {
    await transaction.raw(`
      DROP TABLE IF EXISTS "${MCPOS_TAX_SNAPSHOT_TABLE}";
      DROP TABLE IF EXISTS "${MCPOS_CATALOG_INBOX_TABLE}";
      DROP TABLE IF EXISTS "${MCPOS_CATALOG_STATE_TABLE}";
    `)
  })
}

export default up
