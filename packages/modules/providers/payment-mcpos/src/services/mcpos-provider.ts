import {
  AuthorizePaymentInput,
  AuthorizePaymentOutput,
  CancelPaymentInput,
  CancelPaymentOutput,
  CapturePaymentInput,
  CapturePaymentOutput,
  DeletePaymentInput,
  DeletePaymentOutput,
  GetPaymentStatusInput,
  GetPaymentStatusOutput,
  InitiatePaymentInput,
  InitiatePaymentOutput,
  Logger,
  RefundPaymentInput,
  RefundPaymentOutput,
  RetrievePaymentInput,
  RetrievePaymentOutput,
  UpdatePaymentInput,
  UpdatePaymentOutput,
} from "@medusajs/framework/types"
import {
  AbstractPaymentProvider,
  MedusaError,
  PaymentSessionStatus,
} from "@medusajs/framework/utils"
import { McposOptions, McposSessionData, McposTransport } from "../types"

type Dependencies = { logger: Logger; mcposTransport: McposTransport }

/** EC-only boundary; #263 HTTP details are intentionally outside this package. */
class McposProviderService extends AbstractPaymentProvider<McposOptions> {
  static identifier = "mcpos-ec"
  protected readonly options_: McposOptions
  protected readonly logger_: Logger
  protected readonly transport_: McposTransport

  static validateOptions(options: Record<string, unknown>) {
    if (!options.storeId || !options.channel) {
      throw new MedusaError(MedusaError.Types.INVALID_DATA, "MCPOS EC payment provider requires storeId and channel")
    }
  }

  constructor(container: Dependencies, options: McposOptions) {
    super(container, options)
    if (!container.mcposTransport) {
      throw new MedusaError(MedusaError.Types.INVALID_DATA, "MCPOS EC payment provider requires an injected transport")
    }
    this.options_ = options
    this.logger_ = container.logger
    this.transport_ = container.mcposTransport
  }

  async initiatePayment({ amount, currency_code, context }: InitiatePaymentInput): Promise<InitiatePaymentOutput> {
    const currency = currency_code.toUpperCase()
    const minor = toMinorUnits(amount, currency)
    const result = await this.transport_.initiate({
      amount: minor,
      currency,
      scope: this.scope(context?.idempotency_key, currency),
      idempotencyKey: this.key("initiate", context?.idempotency_key),
    })
    this.assertCurrency(currency, result.currency)
    if (!result.paymentId) {
      throw new MedusaError(MedusaError.Types.UNEXPECTED_STATE, "MCPOS EC did not return an opaque payment id")
    }
    const data: McposSessionData = {
      payment_id: result.paymentId,
      amount_minor: minor,
      currency,
      status: "pending",
      reconciliation: null,
    }
    return { id: result.paymentId, status: PaymentSessionStatus.PENDING, data: data as unknown as Record<string, unknown> }
  }

  async updatePayment({ data }: UpdatePaymentInput): Promise<UpdatePaymentOutput> {
    return { data: this.publicData(data) }
  }

  async authorizePayment({ data, context }: AuthorizePaymentInput): Promise<AuthorizePaymentOutput> {
    const session = data as unknown as McposSessionData
    const result = await this.transport_.authorize({
      paymentId: session.payment_id,
      scope: this.scope(session.payment_id, session.currency),
      idempotencyKey: this.key("authorize", context?.idempotency_key),
      paymentToken: this.readEphemeralToken(data),
    })
    this.assertCurrency(session.currency, result.currency)
    const updated = {
      ...session,
      status: result.status,
      reconciliation: this.needsReconciliation(result.status) ? "awaiting_reconciliation" : null,
    }
    return {
      // Order completion is allowed only after MCPOS confirms immediate capture.
      status: result.status === "captured" ? PaymentSessionStatus.CAPTURED : this.mapStatus(result.status),
      data: this.publicData(updated as unknown as Record<string, unknown>),
    }
  }

  async getPaymentStatus({ data }: GetPaymentStatusInput): Promise<GetPaymentStatusOutput> {
    const session = data as unknown as McposSessionData
    const result = await this.transport_.status({ paymentId: session.payment_id, scope: this.scope(session.payment_id, session.currency) })
    this.assertCurrency(session.currency, result.currency)
    const updated = { ...session, status: result.status, reconciliation: this.needsReconciliation(result.status) ? "awaiting_reconciliation" : null }
    return {
      status: this.mapStatus(result.status),
      data: this.publicData(updated as unknown as Record<string, unknown>),
    }
  }

  async retrievePayment({ data }: RetrievePaymentInput): Promise<RetrievePaymentOutput> {
    return { data: this.publicData(data) }
  }

  async capturePayment({ data, context }: CapturePaymentInput): Promise<CapturePaymentOutput> {
    return this.mutate("capture", data, context?.idempotency_key)
  }

  async refundPayment({ data, context, amount }: RefundPaymentInput): Promise<RefundPaymentOutput> {
    const session = data as unknown as McposSessionData
    return this.mutate("refund", data, context?.idempotency_key, { amount_minor: toMinorUnits(amount, session.currency) })
  }

  async cancelPayment({ data, context }: CancelPaymentInput): Promise<CancelPaymentOutput> {
    return this.mutate("cancel", data, context?.idempotency_key)
  }

  async deletePayment({ data }: DeletePaymentInput): Promise<DeletePaymentOutput> {
    return { data: this.publicData(data) }
  }

  protected async mutate(operation: "capture" | "refund" | "cancel", data: Record<string, unknown> | undefined, idempotencyKey: string | undefined, extra?: Record<string, unknown>) {
    const session = data as unknown as McposSessionData
    const common = {
      paymentId: session.payment_id,
      scope: this.scope(session.payment_id, session.currency),
      idempotencyKey: this.key(operation, idempotencyKey),
    }
    const result = operation === "capture"
      ? await this.transport_.capture(common)
      : operation === "cancel"
        ? await this.transport_.cancel(common)
        : await this.transport_.refund({ ...common, amount_minor: Number(extra?.amount_minor) })
    this.assertCurrency(session.currency, result.currency)
    const expected = operation === "capture" ? "captured" : operation === "refund" ? "refunded" : "canceled"
    if (result.status !== expected) {
      if (result.status === "unknown" || result.status === "pending") {
        this.logger_.warn(`MCPOS EC ${operation} is awaiting reconciliation`)
        throw new MedusaError(MedusaError.Types.UNEXPECTED_STATE, `MCPOS EC ${operation} requires reconciliation before it can succeed`)
      }
      throw new MedusaError(MedusaError.Types.NOT_ALLOWED, `MCPOS EC ${operation} returned an invalid status`)
    }
    return { data: this.publicData({ ...session, status: result.status, reconciliation: null } as unknown as Record<string, unknown>) }
  }

  protected scope(transactionId: string | undefined, currency: string) {
    if (!transactionId) throw new MedusaError(MedusaError.Types.INVALID_DATA, "MCPOS EC requires transaction scope")
    return { storeId: this.options_.storeId, channel: this.options_.channel, transactionId, currency }
  }

  protected assertCurrency(expected: string, actual?: string) {
    if (!/^[A-Z]{3}$/.test(expected) || typeof actual !== "string" || !/^[A-Z]{3}$/.test(actual) || actual !== expected) {
      throw new MedusaError(MedusaError.Types.INVALID_DATA, "MCPOS EC response currency does not match the payment session")
    }
  }

  protected key(operation: string, value?: string) {
    if (!value) throw new MedusaError(MedusaError.Types.INVALID_DATA, `MCPOS EC ${operation} requires context.idempotency_key`)
    return `medusa:ec:${operation}:${value}`
  }

  protected readEphemeralToken(data?: Record<string, unknown>) {
    const client = data?.client
    if (!client || typeof client !== "object") return undefined
    const token = (client as Record<string, unknown>).payment_token
    return typeof token === "string" ? token : undefined
  }

  protected publicData(data?: Record<string, unknown>) {
    if (!data) return data
    return {
      payment_id: data.payment_id,
      amount_minor: data.amount_minor,
      currency: data.currency,
      status: data.status,
      reconciliation: data.reconciliation ?? null,
    }
  }

  protected mapStatus(status: string): PaymentSessionStatus {
    if (status === "captured") return PaymentSessionStatus.CAPTURED
    if (status === "refunded" || status === "canceled") return PaymentSessionStatus.CANCELED
    if (status === "declined" || status === "error") return PaymentSessionStatus.ERROR
    return PaymentSessionStatus.PENDING_AUTHORIZATION
  }

  protected needsReconciliation(status: string) {
    return status === "authorized" || status === "pending" || status === "unknown"
  }
}

const CURRENCY_EXPONENTS: Record<string, number> = { BHD: 3, JOD: 3, KWD: 3, OMR: 3, TND: 3, JPY: 0, KRW: 0 }

export function toMinorUnits(value: string | number, currency: string): number {
  const exponent = CURRENCY_EXPONENTS[currency.toUpperCase()] ?? 2
  const raw = String(value)
  if (!/^(?:\d+)(?:\.\d+)?$/.test(raw) || !Number.isFinite(Number(value)) || Number(value) < 0) {
    throw new MedusaError(MedusaError.Types.INVALID_DATA, "MCPOS EC amount must be a finite non-negative decimal")
  }
  const [whole, fraction = ""] = raw.split(".")
  const digits = `${fraction}${"0".repeat(exponent)}`.slice(0, exponent)
  if (fraction.length > exponent) {
    throw new MedusaError(MedusaError.Types.INVALID_DATA, "MCPOS EC amount exceeds the currency minor precision")
  }
  const result = Number(BigInt(`${whole || "0"}${digits}` || "0"))
  if (!Number.isSafeInteger(result)) {
    throw new MedusaError(MedusaError.Types.INVALID_DATA, "MCPOS EC amount exceeds safe integer range")
  }
  return result
}

export default McposProviderService
