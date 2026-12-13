import { SqlEntityManager } from "@medusajs/framework/mikro-orm/postgresql"
import { MedusaError } from "@medusajs/framework/utils"
import {
  McposCatalogProjectionState,
  McposCatalogProjectionStore,
  McposTaxDecisionSnapshot,
  McposTaxSnapshotStore,
  McposProjectionResult,
} from "./mcpos-contracts"

export const MCPOS_CATALOG_STATE_TABLE = "mcpos_catalog_projection_state"
export const MCPOS_CATALOG_INBOX_TABLE = "mcpos_catalog_event_inbox"
export const MCPOS_TAX_SNAPSHOT_TABLE = "mcpos_tax_decision_snapshot"

const decodeSnapshot = (value: unknown): McposTaxDecisionSnapshot =>
  typeof value === "string" ? JSON.parse(value) : (value as McposTaxDecisionSnapshot)

/**
 * PostgreSQL adapter for catalog projection state and its durable event inbox.
 * `applyAtomically` must be called with a transaction manager from the workflow
 * context. Both primary keys are the unique constraints used by the CAS.
 */
export class McposPostgresCatalogProjectionStore
  implements McposCatalogProjectionStore
{
  constructor(private readonly manager: SqlEntityManager) {}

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
      const existingEvent = await transaction(MCPOS_CATALOG_INBOX_TABLE)
        .where({ event_source: next.eventSource, event_id: next.eventId })
        .first()

      if (existingEvent) {
        if (existingEvent.fingerprint === next.fingerprint) return "duplicate"
        throw new MedusaError(
          MedusaError.Types.INVALID_DATA,
          `MCPOS event ${next.eventSource}/${next.eventId} conflicts with its inbox entry`
        )
      }

      const current = await transaction(MCPOS_CATALOG_STATE_TABLE)
        .where({ scope_key: key })
        .forUpdate()
        .first()
      const currentVersion = current ? Number(current.external_version) : 0
      if (
        next.expectedVersion !== undefined &&
        currentVersion !== next.expectedVersion
      ) {
        throw new MedusaError(
          MedusaError.Types.INVALID_DATA,
          `MCPOS projection expected version ${next.expectedVersion}, found ${currentVersion}`
        )
      }

      if (currentVersion === next.externalVersion) {
        throw new MedusaError(
          MedusaError.Types.INVALID_DATA,
          `MCPOS projection version ${next.externalVersion} conflicts with the stored event`
        )
      }

      // A stale event is harmless but is still recorded in the inbox so a
      // redelivery cannot repeatedly contend on the same projection row.
      if (currentVersion > next.externalVersion) {
        await transaction(MCPOS_CATALOG_INBOX_TABLE).insert({
          event_source: next.eventSource,
          event_id: next.eventId,
          scope_key: key,
          external_version: next.externalVersion,
          fingerprint: next.fingerprint,
          payload: JSON.stringify(next.payload),
        })
        return "ignored"
      }

      await transaction(MCPOS_CATALOG_INBOX_TABLE).insert({
        event_source: next.eventSource,
        event_id: next.eventId,
        scope_key: key,
        external_version: next.externalVersion,
        fingerprint: next.fingerprint,
        payload: JSON.stringify(next.payload),
      })
      await transaction(MCPOS_CATALOG_STATE_TABLE)
        .insert({
          scope_key: key,
          event_source: next.eventSource,
          event_id: next.eventId,
          external_version: next.externalVersion,
          fingerprint: next.fingerprint,
          payload: JSON.stringify(next.payload),
        })
        .onConflict("scope_key")
        .merge([
          "event_source",
          "event_id",
          "external_version",
          "fingerprint",
          "payload",
          "updated_at",
        ])

      return "applied"
    })
  }
}

/** PostgreSQL persistence adapter for the scoped MCPOS tax decision snapshot. */
export class McposPostgresTaxSnapshotStore implements McposTaxSnapshotStore {
  constructor(private readonly manager: SqlEntityManager) {}

  async saveAtomically(
    key: string,
    snapshot: McposTaxDecisionSnapshot,
    fingerprint: string
  ): Promise<McposTaxDecisionSnapshot> {
    try {
      return await this.saveAtomicallyOnce(key, snapshot, fingerprint)
    } catch (error) {
      // Two deliveries may both observe an empty scope before either insert
      // commits. The unique scope key turns the loser into an idempotent read.
      if ((error as { code?: string })?.code === "23505") {
        return this.saveAtomicallyOnce(key, snapshot, fingerprint)
      }
      throw error
    }
  }

  private async saveAtomicallyOnce(
    key: string,
    snapshot: McposTaxDecisionSnapshot,
    fingerprint: string
  ): Promise<McposTaxDecisionSnapshot> {
    const knex = this.manager.getKnex()
    return knex.transaction(async (transaction) => {
      const current = await transaction(MCPOS_TAX_SNAPSHOT_TABLE)
        .where({ scope_key: key })
        .forUpdate()
        .first()
      if (current) {
        if (current.fingerprint === fingerprint) {
          return decodeSnapshot(current.snapshot)
        }
        throw new MedusaError(
          MedusaError.Types.INVALID_DATA,
          `MCPOS tax snapshot ${snapshot.taxDecisionId} conflicts with the stored snapshot`
        )
      }
      await transaction(MCPOS_TAX_SNAPSHOT_TABLE).insert({
        scope_key: key,
        tax_decision_id: snapshot.taxDecisionId,
        store_id: snapshot.storeId,
        channel_id: snapshot.channelId,
        currency_code: snapshot.currencyCode,
        tax_version: snapshot.taxVersion,
        valid_from: snapshot.validFrom,
        valid_until: snapshot.validUntil,
        snapshot: JSON.stringify(snapshot),
        fingerprint,
      })
      return snapshot
    })
  }

  async get(key: string): Promise<McposTaxDecisionSnapshot | undefined> {
    const row = await this.manager.getKnex()(MCPOS_TAX_SNAPSHOT_TABLE)
      .where({ scope_key: key })
      .first()
    return row ? decodeSnapshot(row.snapshot) : undefined
  }
}
