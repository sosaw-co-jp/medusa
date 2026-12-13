import { MedusaError } from "@medusajs/framework/utils"

export type McposCatalogEventType =
  | "CatalogItemUpserted"
  | "CatalogItemDeactivated"
  | "CatalogPriceChanged"
  | "CatalogAvailabilityChanged"
  | "ListingVisibilityChanged"
  | "ListingAllocationChanged"

export type McposCatalogProjection = {
  eventId: string
  eventSource: string
  eventType: McposCatalogEventType
  storeId: string
  channelId: string
  externalVersion: number
  /** Required for every event to keep currency scopes isolated. */
  currencyCode: string
  payload: Record<string, unknown>
}

export type McposCatalogProjectionState = {
  externalVersion: number
  expectedVersion?: number
  eventSource: string
  eventId: string
  fingerprint: string
  payload: Record<string, unknown>
}

/** The inbox insert and version compare/update must be one DB transaction, unique event_id constraint, or equivalent atomic CAS. */
export interface McposCatalogProjectionStore {
  applyAtomically(
    key: string,
    state: McposCatalogProjectionState
  ): Promise<McposProjectionResult>
}

export type McposCatalogProjectionContext = {
  isStoreKnown: (storeId: string) => Promise<boolean>
  isChannelInStore: (channelId: string, storeId: string) => Promise<boolean>
  isCurrencySupported: (currencyCode: string, storeId: string) => Promise<boolean>
}

export type McposProjectionResult = "applied" | "duplicate" | "ignored"

const contractError = (message: string): MedusaError =>
  new MedusaError(MedusaError.Types.INVALID_DATA, message)

const canonicalize = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value && typeof value === "object") {
    return Object.keys(value as Record<string, unknown>)
      .sort()
      .reduce<Record<string, unknown>>((result, key) => {
        result[key] = canonicalize((value as Record<string, unknown>)[key])
        return result
      }, {})
  }
  return value
}

export const canonicalFingerprint = (value: unknown): string =>
  JSON.stringify(canonicalize(value))

export const catalogProjectionKey = (
  projection: Pick<McposCatalogProjection, "storeId" | "channelId" | "currencyCode">
): string =>
  `${projection.storeId}|${projection.channelId}|${projection.currencyCode.toLowerCase()}`

export const applyMcposCatalogProjection = async (
  projection: McposCatalogProjection,
  context: McposCatalogProjectionContext,
  store: McposCatalogProjectionStore
): Promise<McposProjectionResult> => {
  if (
    !projection.eventId ||
    !projection.eventSource ||
    !projection.storeId ||
    !projection.channelId
  ) {
    throw contractError("MCPOS catalog projection identifiers are required")
  }
  if (!Number.isSafeInteger(projection.externalVersion) || projection.externalVersion < 1) {
    throw contractError("MCPOS catalog projection externalVersion must be a positive integer")
  }
  const currencyCode = projection.currencyCode.toLowerCase()
  if (!/^[a-z]{3}$/.test(currencyCode)) {
    throw contractError("MCPOS catalog projection currencyCode must be an ISO 4217 code")
  }
  if (!(await context.isStoreKnown(projection.storeId))) {
    throw contractError(`Unknown MCPOS store: ${projection.storeId}`)
  }
  if (!(await context.isChannelInStore(projection.channelId, projection.storeId))) {
    throw contractError(
      `MCPOS channel ${projection.channelId} does not belong to store ${projection.storeId}`
    )
  }
  if (!(await context.isCurrencySupported(currencyCode, projection.storeId))) {
    throw contractError(
      `Currency ${projection.currencyCode} is not supported by store ${projection.storeId}`
    )
  }
  return store.applyAtomically(
    catalogProjectionKey({ ...projection, currencyCode }),
    {
      externalVersion: projection.externalVersion,
      eventSource: projection.eventSource,
      eventId: projection.eventId,
      payload: projection.payload,
      fingerprint: canonicalFingerprint({
        eventType: projection.eventType,
        storeId: projection.storeId,
        channelId: projection.channelId,
        externalVersion: projection.externalVersion,
        currencyCode,
        payload: projection.payload,
      }),
    }
  )
}

export type McposTaxSnapshotLine = {
  lineId: string
  taxableAmount: number
  standardTaxAmount: number
  reducedTaxAmount: number
  alcoholTaxAmount: number
  roundingAdjustment: number
  taxIncludedAmount: number
  taxAmount: number
}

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
  clock: { now: () => Date }
}

export interface McposTaxSnapshotStore {
  saveAtomically(
    key: string,
    snapshot: McposTaxDecisionSnapshot,
    fingerprint: string
  ): Promise<McposTaxDecisionSnapshot>
  get(key: string): Promise<McposTaxDecisionSnapshot | undefined>
}

export const taxSnapshotKey = (
  snapshot: Pick<
    McposTaxDecisionSnapshot,
    "taxDecisionId" | "storeId" | "channelId" | "currencyCode"
  >
): string =>
  `${snapshot.taxDecisionId}|${snapshot.storeId}|${snapshot.channelId}|${snapshot.currencyCode.toLowerCase()}`

const parseDate = (value: string, field: string): Date => {
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) {
    throw contractError(`MCPOS tax snapshot ${field} must be an ISO date`)
  }
  return parsed
}

const validateMinorAmount = (value: number, field: string, allowNegative = false) => {
  if (!Number.isSafeInteger(value) || (!allowNegative && value < 0)) {
    throw contractError(`MCPOS tax snapshot ${field} must be a valid minor-unit amount`)
  }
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
  const at = context.clock.now()
  if (at < validFrom || at > validUntil) {
    throw contractError("MCPOS tax snapshot is outside its validity period")
  }
  if (!snapshot.lines.length) {
    throw contractError("MCPOS tax snapshot must contain at least one tax line")
  }
  for (const line of snapshot.lines) {
    if (!line.lineId) throw contractError("MCPOS tax snapshot contains an invalid tax line")
    validateMinorAmount(line.taxableAmount, "taxableAmount")
    validateMinorAmount(line.standardTaxAmount, "standardTaxAmount")
    validateMinorAmount(line.reducedTaxAmount, "reducedTaxAmount")
    validateMinorAmount(line.alcoholTaxAmount, "alcoholTaxAmount")
    validateMinorAmount(line.roundingAdjustment, "roundingAdjustment", true)
    validateMinorAmount(line.taxIncludedAmount, "taxIncludedAmount")
    validateMinorAmount(line.taxAmount, "taxAmount")
    if (
      line.standardTaxAmount +
        line.reducedTaxAmount +
        line.alcoholTaxAmount +
        line.roundingAdjustment !==
      line.taxAmount
    ) {
      throw contractError("MCPOS tax snapshot taxAmount does not equal its tax components")
    }
    if (line.taxIncludedAmount !== line.taxableAmount + line.taxAmount) {
      throw contractError(
        "MCPOS tax snapshot taxIncludedAmount does not equal taxableAmount plus taxAmount"
      )
    }
  }
}

/** Shared guard for order confirmation, capture, and refund workflows. */
export const reconcileMcposTaxDecisionSnapshot = async (
  taxDecisionId: string,
  context: McposTaxSnapshotContext,
  store: McposTaxSnapshotStore
): Promise<McposTaxDecisionSnapshot> => {
  const key = taxSnapshotKey({
    taxDecisionId,
    storeId: context.storeId,
    channelId: context.channelId,
    currencyCode: context.currencyCode,
  })
  const snapshot = await store.get(key)
  if (!snapshot) {
    throw contractError(`MCPOS tax snapshot ${taxDecisionId} was not received`)
  }
  validateMcposTaxDecisionSnapshot(snapshot, context)
  return snapshot
}

export type McposTaxWorkflowGuard = (
  taxDecisionId: string,
  context: McposTaxSnapshotContext
) => Promise<McposTaxDecisionSnapshot>

/**
 * Dependency-injected guards for the order confirmation, capture, and refund
 * workflows. Call the relevant guard before its first irreversible step.
 */
export const createMcposTaxWorkflowGuard = (
  store: McposTaxSnapshotStore
): {
  beforeOrderConfirmation: McposTaxWorkflowGuard
  beforeCapture: McposTaxWorkflowGuard
  beforeRefund: McposTaxWorkflowGuard
} => {
  const guard: McposTaxWorkflowGuard = (taxDecisionId, context) =>
    reconcileMcposTaxDecisionSnapshot(taxDecisionId, context, store)
  return {
    beforeOrderConfirmation: guard,
    beforeCapture: guard,
    beforeRefund: guard,
  }
}

export const saveMcposTaxDecisionSnapshot = async (
  snapshot: McposTaxDecisionSnapshot,
  context: McposTaxSnapshotContext,
  store: McposTaxSnapshotStore
): Promise<McposTaxDecisionSnapshot> => {
  validateMcposTaxDecisionSnapshot(snapshot, context)
  return store.saveAtomically(
    taxSnapshotKey(snapshot),
    snapshot,
    canonicalFingerprint(snapshot)
  )
}
