import { SqlEntityManager } from "@medusajs/framework/mikro-orm/postgresql"
import { MedusaError } from "@medusajs/framework/utils"
import {
  McposCatalogProjectionState,
  McposCatalogProjectionStore,
  McposProjectionResult,
} from "./mcpos-contracts"

const STATE_TABLE = "mcpos_catalog_projection_state"
const INBOX_TABLE = "mcpos_catalog_event_inbox"

/**
 * PostgreSQL adapter for catalog projection state and its durable event inbox.
 * `applyAtomically` must be called with a transaction manager from the workflow
 * context. The schema helper is intended for a module migration, not request
 * handling; both primary keys are the unique constraints used by the CAS.
 */
export class McposPostgresCatalogProjectionStore
  implements McposCatalogProjectionStore
{
  constructor(private readonly manager: SqlEntityManager) {}

  static async ensureSchema(manager: SqlEntityManager): Promise<void> {
    const knex = manager.getKnex()
    await knex.schema.createTableIfNotExists(STATE_TABLE, (table) => {
      table.string("scope_key").primary()
      table.string("event_source").notNullable()
      table.string("event_id").notNullable()
      table.bigInteger("external_version").notNullable()
      table.string("fingerprint").notNullable()
      table.timestamps(true, true)
    })
    await knex.schema.createTableIfNotExists(INBOX_TABLE, (table) => {
      table.string("event_source").notNullable()
      table.string("event_id").notNullable()
      table.string("scope_key").notNullable()
      table.bigInteger("external_version").notNullable()
      table.string("fingerprint").notNullable()
      table.timestamps(true, true)
      table.primary(["event_source", "event_id"])
    })
  }

  async applyAtomically(
    key: string,
    next: McposCatalogProjectionState
  ): Promise<McposProjectionResult> {
    try {
      return await this.applyAtomicallyOnce(key, next)
    } catch (error) {
      // Concurrent inserts can lose the unique event-inbox race. Retry inside
      // a fresh transaction so the winner is observed as an idempotent retry.
      if ((error as { code?: string })?.code === "23505") {
        return this.applyAtomicallyOnce(key, next)
      }
      throw error
    }
  }

  private async applyAtomicallyOnce(
    key: string,
    next: McposCatalogProjectionState
  ): Promise<McposProjectionResult> {
    const knex = this.manager.getKnex()
    return knex.transaction(async (transaction) => {
      const existingEvent = await transaction(INBOX_TABLE)
        .where({ event_source: next.eventSource, event_id: next.eventId })
        .first()

      if (existingEvent) {
        if (existingEvent.fingerprint === next.fingerprint) return "duplicate"
        throw new MedusaError(
          MedusaError.Types.INVALID_DATA,
          `MCPOS event ${next.eventSource}/${next.eventId} conflicts with its inbox entry`
        )
      }

      const current = await transaction(STATE_TABLE).where({ scope_key: key }).forUpdate().first()
      const currentVersion = current ? Number(current.external_version) : 0
      if (currentVersion !== next.expectedVersion) {
        throw new MedusaError(
          MedusaError.Types.INVALID_DATA,
          `MCPOS projection expected version ${next.expectedVersion}, found ${currentVersion}`
        )
      }

      await transaction(INBOX_TABLE).insert({
        event_source: next.eventSource,
        event_id: next.eventId,
        scope_key: key,
        external_version: next.externalVersion,
        fingerprint: next.fingerprint,
      })
      await transaction(STATE_TABLE)
        .insert({
          scope_key: key,
          event_source: next.eventSource,
          event_id: next.eventId,
          external_version: next.externalVersion,
          fingerprint: next.fingerprint,
        })
        .onConflict("scope_key")
        .merge([
          "event_source",
          "event_id",
          "external_version",
          "fingerprint",
          "updated_at",
        ])

      return "applied"
    })
  }
}
