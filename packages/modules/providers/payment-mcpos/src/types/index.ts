export type McposOptions = {
  storeId: string
  channel: string
  /**
   * Test-only transport. The provider is an unconnected foundation: it refuses to load unless this
   * transport is given and `NODE_ENV` is `test`. There is no production transport until the MCPOS
   * OpenAPI contract (#263), a sanctioned card/token handoff, and an EC-only void/refund contract exist.
   */
  testOnlyTransport?: McposTransport
}
export type McposScope = {
  storeId: string
  channel: string
  transactionId: string
  currency: string
}
export type McposResultStatus =
  | "authorized"
  | "captured"
  | "refunded"
  | "canceled"
  | "declined"
  | "error"
  | "unknown"
  | "pending"
export type McposSessionData = {
  payment_id: string
  amount_minor: number
  currency: string
  status: McposResultStatus
  reconciliation: "awaiting_reconciliation" | null
}

/**
 * Contract boundary only; HTTP paths and payloads belong to the #263 adapter.
 * There is deliberately no refund operation: EC refunds must not use the ordinary MCPOS Refund API.
 * There is deliberately no card or token parameter: Medusa has no sanctioned ephemeral channel
 * from the storefront to `authorizePayment` (session `data` is persisted and returned to clients).
 */
export type McposTransport = {
  initiate(input: {
    amount: number
    currency: string
    scope: McposScope
    idempotencyKey: string
  }): Promise<{ paymentId: string; currency: string }>
  authorize(input: {
    paymentId: string
    scope: McposScope
    idempotencyKey: string
  }): Promise<{ status: McposResultStatus; currency: string }>
  status(input: {
    paymentId: string
    scope: McposScope
  }): Promise<{ status: McposResultStatus; currency: string }>
  capture(input: {
    paymentId: string
    scope: McposScope
    idempotencyKey: string
  }): Promise<{ status: McposResultStatus; currency: string }>
  cancel(input: {
    paymentId: string
    scope: McposScope
    idempotencyKey: string
  }): Promise<{ status: McposResultStatus; currency: string }>
}
