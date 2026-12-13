import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { ExecArgs } from "@medusajs/framework/types"
import {
  MCPOS_CATALOG_INBOX_TABLE,
  MCPOS_CATALOG_STATE_TABLE,
  MCPOS_TAX_SNAPSHOT_TABLE,
} from "../utils/mcpos-postgres-store"

const requiredColumns: Record<string, string[]> = {
  [MCPOS_CATALOG_STATE_TABLE]: [
    "scope_key",
    "event_source",
    "event_id",
    "external_version",
    "fingerprint",
    "payload",
  ],
  [MCPOS_CATALOG_INBOX_TABLE]: [
    "event_source",
    "event_id",
    "scope_key",
    "external_version",
    "fingerprint",
  ],
  [MCPOS_TAX_SNAPSHOT_TABLE]: [
    "scope_key",
    "tax_decision_id",
    "store_id",
    "channel_id",
    "currency_code",
    "tax_version",
    "valid_from",
    "valid_until",
    "snapshot",
    "fingerprint",
  ],
}

export const validateMcposSchema = async (knex: any): Promise<void> => {
  for (const [table, columns] of Object.entries(requiredColumns)) {
    const rows = await knex("information_schema.columns")
      .select("column_name")
      .where({ table_schema: "public", table_name: table })
    const actual = new Set(rows.map((row: { column_name: string }) => row.column_name))
    const missing = columns.filter((column) => !actual.has(column))
    if (missing.length) {
      throw new Error(`MCPOS migration schema mismatch for ${table}: ${missing.join(", ")}`)
    }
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
    `)
    await validateMcposSchema(transaction)
  })
}

/** Explicit down migration for operators rolling back the feature schema. */
export const down = async ({ container }: ExecArgs): Promise<void> => {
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
