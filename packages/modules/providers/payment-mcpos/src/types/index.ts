export type McposOptions = { storeId: string; channel: string }
export type McposScope = { storeId: string; channel: string; transactionId: string; currency: string }
export type McposResultStatus = "authorized" | "captured" | "refunded" | "canceled" | "declined" | "error" | "unknown" | "pending"
export type McposSessionData = {
  payment_id: string
  amount_minor: number
  currency: string
  status: McposResultStatus
  reconciliation: "awaiting_reconciliation" | null
}

/** Contract boundary only; HTTP paths and payloads belong to the #263 adapter. */
export type McposTransport = {
  initiate(input: { amount: number; currency: string; scope: McposScope; idempotencyKey: string }): Promise<{ paymentId: string; currency: string }>
  authorize(input: { paymentId: string; scope: McposScope; idempotencyKey: string; paymentToken?: string }): Promise<{ status: McposResultStatus; currency: string }>
  status(input: { paymentId: string; scope: McposScope }): Promise<{ status: McposResultStatus; currency: string }>
  capture(input: { paymentId: string; scope: McposScope; idempotencyKey: string }): Promise<{ status: McposResultStatus; currency: string }>
  refund(input: { paymentId: string; scope: McposScope; idempotencyKey: string; amount_minor: number }): Promise<{ status: McposResultStatus; currency: string }>
  cancel(input: { paymentId: string; scope: McposScope; idempotencyKey: string }): Promise<{ status: McposResultStatus; currency: string }>
}
