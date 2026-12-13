import { MedusaError } from "@medusajs/framework/utils"

export type McposCatalogEventType =
  | "CatalogItemUpserted"
  | "CatalogItemDeactivated"
  | "CatalogPriceChanged"
  | "CatalogAvailabilityChanged"

export type McposCatalogProjection = {
  eventId: string
  eventType: McposCatalogEventType
  storeId: string
  channelId: string
  externalVersion: number
  currencyCode?: string
  payload: Record<string, unknown>
}

export type McposCatalogProjectionState = {
  externalVersion: number
  eventId: string
  fingerprint: string
}

export interface McposCatalogProjectionStore {
  get(key: string): Promise<McposCatalogProjectionState | undefined>
  put(key: string, state: McposCatalogProjectionState): Promise<void>
}

export type McposCatalogProjectionContext = {
  isStoreKnown: (storeId: string) => Promise<boolean>
  isChannelInStore: (channelId: string, storeId: string) => Promise<boolean>
  isCurrencySupported: (currencyCode: string, storeId: string) => Promise<boolean>
}

export type McposProjectionResult = "applied" | "duplicate"

const contractError = (message: string): MedusaError =>
  new MedusaError(MedusaError.Types.INVALID_DATA, message)

const fingerprint = (projection: McposCatalogProjection): string =>
  JSON.stringify({
    eventType: projection.eventType,
    storeId: projection.storeId,
    channelId: projection.channelId,
    externalVersion: projection.externalVersion,
    currencyCode: projection.currencyCode,
    payload: projection.payload,
  })

export const applyMcposCatalogProjection = async (
  projection: McposCatalogProjection,
  context: McposCatalogProjectionContext,
  store: McposCatalogProjectionStore
): Promise<McposProjectionResult> => {
  if (!projection.eventId || !projection.storeId || !projection.channelId) {
    throw contractError("MCPOS catalog projection identifiers are required")
  }
  if (!Number.isSafeInteger(projection.externalVersion) || projection.externalVersion < 1) {
    throw contractError("MCPOS catalog projection externalVersion must be a positive integer")
  }
  if (!(await context.isStoreKnown(projection.storeId))) {
    throw contractError(`Unknown MCPOS store: ${projection.storeId}`)
  }
  if (!(await context.isChannelInStore(projection.channelId, projection.storeId))) {
    throw contractError(
      `MCPOS channel ${projection.channelId} does not belong to store ${projection.storeId}`
    )
  }
  if (projection.currencyCode) {
    const currencyCode = projection.currencyCode.toLowerCase()
    if (!/^[a-z]{3}$/.test(currencyCode)) {
      throw contractError("MCPOS catalog projection currencyCode must be an ISO 4217 code")
    }
    if (!(await context.isCurrencySupported(currencyCode, projection.storeId))) {
      throw contractError(
        `Currency ${projection.currencyCode} is not supported by store ${projection.storeId}`
      )
    }
  }

  const key = `${projection.storeId}:${projection.channelId}`
  const current = await store.get(key)
  const nextFingerprint = fingerprint(projection)
  if (current && projection.externalVersion < current.externalVersion) {
    throw contractError(
      `MCPOS catalog projection externalVersion ${projection.externalVersion} is older than ${current.externalVersion}`
    )
  }
  if (current && projection.externalVersion === current.externalVersion) {
    if (current.eventId === projection.eventId && current.fingerprint === nextFingerprint) {
      return "duplicate"
    }
    throw contractError(
      `MCPOS catalog projection externalVersion ${projection.externalVersion} conflicts with the stored event`
    )
  }
  await store.put(key, {
    externalVersion: projection.externalVersion,
    eventId: projection.eventId,
    fingerprint: nextFingerprint,
  })
  return "applied"
}

export type McposTaxSnapshotLine = { lineId: string; taxAmount: number }

export type McposTaxDecisionSnapshot = {
  taxDecisionId: string
  taxVersion: number
  storeId: string
  channelId: string
  currencyCode: string
  validFrom: string
  validUntil: string
  lines: McposTaxSnapshotLine[]
}

export type McposTaxSnapshotContext = {
  storeId: string
  channelId: string
  currencyCode: string
  at?: Date
}

export interface McposTaxSnapshotStore {
  get(taxDecisionId: string): Promise<McposTaxDecisionSnapshot | undefined>
  put(snapshot: McposTaxDecisionSnapshot): Promise<void>
}

const parseDate = (value: string, field: string): Date => {
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) {
    throw contractError(`MCPOS tax snapshot ${field} must be an ISO date`)
  }
  return parsed
}

export const validateMcposTaxDecisionSnapshot = (
  snapshot: McposTaxDecisionSnapshot,
  context: McposTaxSnapshotContext
): void => {
  if (!snapshot.taxDecisionId || !snapshot.storeId || !snapshot.channelId) {
    throw contractError("MCPOS tax snapshot identifiers are required")
  }
  if (!Number.isSafeInteger(snapshot.taxVersion) || snapshot.taxVersion < 1) {
    throw contractError("MCPOS tax snapshot taxVersion must be a positive integer")
  }
  if (!/^[a-z]{3}$/.test(snapshot.currencyCode)) {
    throw contractError("MCPOS tax snapshot currencyCode must be an ISO 4217 code")
  }
  if (
    snapshot.storeId !== context.storeId ||
    snapshot.channelId !== context.channelId ||
    snapshot.currencyCode !== context.currencyCode.toLowerCase()
  ) {
    throw contractError("MCPOS tax snapshot store, channel, or currency does not match the order")
  }
  const validFrom = parseDate(snapshot.validFrom, "validFrom")
  const validUntil = parseDate(snapshot.validUntil, "validUntil")
  if (validUntil <= validFrom) {
    throw contractError("MCPOS tax snapshot validUntil must be after validFrom")
  }
  const at = context.at ?? new Date()
  if (at < validFrom || at > validUntil) {
    throw contractError("MCPOS tax snapshot is outside its validity period")
  }
  if (!snapshot.lines.length) {
    throw contractError("MCPOS tax snapshot must contain at least one tax line")
  }
  for (const line of snapshot.lines) {
    if (!line.lineId || !Number.isSafeInteger(line.taxAmount) || line.taxAmount < 0) {
      throw contractError("MCPOS tax snapshot contains an invalid tax line")
    }
  }
}

export const saveMcposTaxDecisionSnapshot = async (
  snapshot: McposTaxDecisionSnapshot,
  context: McposTaxSnapshotContext,
  store: McposTaxSnapshotStore
): Promise<McposTaxDecisionSnapshot> => {
  validateMcposTaxDecisionSnapshot(snapshot, context)
  const current = await store.get(snapshot.taxDecisionId)
  if (current && JSON.stringify(current) !== JSON.stringify(snapshot)) {
    throw contractError(`MCPOS tax snapshot ${snapshot.taxDecisionId} conflicts with the stored snapshot`)
  }
  if (!current) await store.put(snapshot)
  return current ?? snapshot
}

export const reconcileMcposTaxDecisionSnapshot = async (
  taxDecisionId: string,
  context: McposTaxSnapshotContext,
  store: McposTaxSnapshotStore
): Promise<McposTaxDecisionSnapshot> => {
  const snapshot = await store.get(taxDecisionId)
  if (!snapshot) {
    throw contractError(`MCPOS tax snapshot ${taxDecisionId} was not received`)
  }
  validateMcposTaxDecisionSnapshot(snapshot, context)
  return snapshot
}
