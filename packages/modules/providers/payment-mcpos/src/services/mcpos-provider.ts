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
  ProviderWebhookPayload,
  RefundPaymentInput,
  RefundPaymentOutput,
  RetrievePaymentInput,
  RetrievePaymentOutput,
  UpdatePaymentInput,
  UpdatePaymentOutput,
  WebhookActionResult,
} from "@medusajs/framework/types"
import {
  AbstractPaymentProvider,
  MathBN,
  MedusaError,
  PaymentActions,
  PaymentSessionStatus,
} from "@medusajs/framework/utils"
import { McposOptions, McposSessionData, McposTransport } from "../types"

type Dependencies = { logger: Logger }

const UNCONNECTED_REASON =
  "MCPOS EC payment provider is an unconnected foundation and cannot be registered outside tests: " +
  "the MCPOS EC OpenAPI contract (#263) is not fixed, Medusa has no sanctioned ephemeral card/token handoff to authorizePayment, " +
  "and there is no EC-only void/refund contract to compensate a captured payment when cart completion fails"

/**
 * Refuses every registration except a test one (`NODE_ENV=test` with an explicit `testOnlyTransport`).
 * The module provider loader calls `validateOptions` at boot, so a production config fails to start.
 */
export function assertTestOnlyRegistration(
  options: Record<string, unknown> | undefined
): McposTransport {
  const transport = options?.testOnlyTransport as McposTransport | undefined
  if (
    process.env.NODE_ENV !== "test" ||
    !transport ||
    typeof transport !== "object"
  ) {
    throw new MedusaError(MedusaError.Types.NOT_ALLOWED, UNCONNECTED_REASON)
  }
  return transport
}

const PUBLIC_KEYS = [
  "payment_id",
  "amount_minor",
  "currency",
  "status",
  "reconciliation",
] as const

/**
 * EC-only boundary; #263 HTTP details are intentionally outside this package.
 *
 * Status contract with the Payment Module and `completeCartWorkflow`:
 * - only an MCPOS-confirmed `captured` result returns `captured` (orderable);
 * - it never returns `pending_authorization`, because `completeCartWorkflow` creates an unpaid order for it;
 * - an ambiguous result returns `requires_more`, which makes `authorizePaymentSession` throw, so the
 *   workflow rolls back the order and the session stays retryable with the same idempotency key;
 * - an authorized-but-not-captured result is voided at once, so no hold is left without an order.
 */
class McposProviderService extends AbstractPaymentProvider<McposOptions> {
  static identifier = "mcpos-ec"
  protected readonly options_: McposOptions
  protected readonly logger_: Logger
  protected readonly transport_: McposTransport

  static validateOptions(options: Record<string, unknown>) {
    assertTestOnlyRegistration(options)
    if (!options.storeId || !options.channel) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        "MCPOS EC payment provider requires storeId and channel"
      )
    }
  }

  constructor(container: Dependencies, options: McposOptions) {
    super(container, options)
    this.transport_ = assertTestOnlyRegistration(
      options as unknown as Record<string, unknown>
    )
    this.options_ = options
    this.logger_ = container.logger
  }

  async initiatePayment({
    amount,
    currency_code,
    context,
    data,
  }: InitiatePaymentInput): Promise<InitiatePaymentOutput> {
    // The Payment Module persists `{ ...input.data, ...providerData }` and returns session data to
    // storefront clients, so client data (card numbers, tokens) must never be accepted here.
    this.rejectClientData("initiate", data, ["session_id"])
    const currency = normalizeCurrencyCode(currency_code)
    // BigNumber inputs are rendered as exact decimal strings so toMinorUnits applies the same checks.
    const minor = toMinorUnits(
      typeof amount === "string" || typeof amount === "number"
        ? amount
        : MathBN.convert(amount).toFixed(),
      currency
    )
    const result = await this.transport_.initiate({
      amount: minor,
      currency,
      scope: this.scope(context?.idempotency_key, currency),
      idempotencyKey: this.key("initiate", context?.idempotency_key),
    })
    this.assertCurrency(currency, result.currency)
    if (!result.paymentId) {
      throw new MedusaError(
        MedusaError.Types.UNEXPECTED_STATE,
        "MCPOS EC did not return an opaque payment id"
      )
    }
    const sessionData: McposSessionData = {
      payment_id: result.paymentId,
      amount_minor: minor,
      currency,
      status: "pending",
      reconciliation: null,
    }
    return {
      id: result.paymentId,
      status: PaymentSessionStatus.PENDING,
      data: sessionData as unknown as Record<string, unknown>,
    }
  }

  async updatePayment({
    data,
    currency_code,
  }: UpdatePaymentInput): Promise<UpdatePaymentOutput> {
    this.rejectClientData("update", data, PUBLIC_KEYS)
    const session = this.readSession("update", data)
    // The MCPOS transaction scope is fixed to the session currency; a currency change needs a new session.
    if (normalizeCurrencyCode(currency_code) !== session.currency) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        "MCPOS EC currency_code does not match the payment session currency"
      )
    }
    return { data: this.publicData(data) }
  }

  async authorizePayment({
    data,
    context,
  }: AuthorizePaymentInput): Promise<AuthorizePaymentOutput> {
    this.rejectClientData("authorize", data, PUBLIC_KEYS)
    const session = this.readSession("authorize", data)
    const result = await this.transport_.authorize({
      paymentId: session.payment_id,
      scope: this.scope(session.payment_id, session.currency),
      idempotencyKey: this.key("authorize", context?.idempotency_key),
    })
    this.assertCurrency(session.currency, result.currency)

    if (result.status === "authorized") {
      // Medusa will not create an order for a non-captured result, so release the hold now.
      return await this.voidAuthorized(session)
    }

    const updated = {
      ...session,
      status: result.status,
      reconciliation: this.needsReconciliation(result.status)
        ? "awaiting_reconciliation"
        : null,
    }
    return {
      status: this.mapStatus(result.status),
      data: this.publicData(updated as unknown as Record<string, unknown>),
    }
  }

  async getPaymentStatus({
    data,
  }: GetPaymentStatusInput): Promise<GetPaymentStatusOutput> {
    const session = this.readSession("status", data)
    const result = await this.transport_.status({
      paymentId: session.payment_id,
      scope: this.scope(session.payment_id, session.currency),
    })
    this.assertCurrency(session.currency, result.currency)
    const updated = {
      ...session,
      status: result.status,
      reconciliation: this.needsReconciliation(result.status)
        ? "awaiting_reconciliation"
        : null,
    }
    return {
      status: this.mapStatus(result.status),
      data: this.publicData(updated as unknown as Record<string, unknown>),
    }
  }

  async retrievePayment({
    data,
  }: RetrievePaymentInput): Promise<RetrievePaymentOutput> {
    return { data: this.publicData(data) }
  }

  async capturePayment({
    data,
    context,
  }: CapturePaymentInput): Promise<CapturePaymentOutput> {
    return this.mutate("capture", data, context?.idempotency_key)
  }

  /**
   * Refunds are not supported. Per MCPOS #265 / spec #262, EC refunds are recorded only in
   * ec_payments and the EC audit log, never through the ordinary MCPOS Refund/Payment/E5 path,
   * and the EC-only refund contract is not connected to this package yet. Failing here, before
   * any transport call, makes Medusa mark its pending refund as failed instead of reaching MCPOS.
   */
  async refundPayment(
    _input: RefundPaymentInput
  ): Promise<RefundPaymentOutput> {
    throw new MedusaError(
      MedusaError.Types.NOT_ALLOWED,
      "MCPOS EC refunds are not supported: the EC-only refund contract is not connected, and ordinary MCPOS refunds must not be used"
    )
  }

  /**
   * The cancel idempotency key is derived from the MCPOS payment id, not from the caller context: one
   * MCPOS payment can be canceled at most once, so every caller (the void after an authorized-only
   * result, the Payment Module's compensation after a failed DB write, which passes no key, and
   * `cancelPayment`) converges on the same operation-specific key `medusa:ec:cancel:<payment_id>`.
   */
  async cancelPayment({
    data,
  }: CancelPaymentInput): Promise<CancelPaymentOutput> {
    return this.mutate("cancel", data, undefined)
  }

  async deletePayment({
    data,
  }: DeletePaymentInput): Promise<DeletePaymentOutput> {
    return { data: this.publicData(data) }
  }

  /**
   * MCPOS EC webhooks are not connected (#263 is not integrated). Reporting `not_supported`
   * keeps Medusa from authorizing or capturing a session from an unverified webhook payload.
   */
  async getWebhookActionAndData(
    _payload: ProviderWebhookPayload["payload"]
  ): Promise<WebhookActionResult> {
    return { action: PaymentActions.NOT_SUPPORTED }
  }

  protected async mutate(
    operation: "capture" | "cancel",
    data: Record<string, unknown> | undefined,
    idempotencyKey: string | undefined
  ) {
    const session = this.readSession(operation, data)
    const common = {
      paymentId: session.payment_id,
      scope: this.scope(session.payment_id, session.currency),
      idempotencyKey:
        operation === "cancel"
          ? this.key("cancel", session.payment_id)
          : this.key(operation, idempotencyKey),
    }
    const result =
      operation === "capture"
        ? await this.transport_.capture(common)
        : await this.transport_.cancel(common)
    this.assertCurrency(session.currency, result.currency)
    const expected = operation === "capture" ? "captured" : "canceled"
    if (result.status !== expected) {
      if (result.status === "unknown" || result.status === "pending") {
        this.logger_.warn(`MCPOS EC ${operation} is awaiting reconciliation`)
        throw new MedusaError(
          MedusaError.Types.UNEXPECTED_STATE,
          `MCPOS EC ${operation} requires reconciliation before it can succeed`
        )
      }
      throw new MedusaError(
        MedusaError.Types.NOT_ALLOWED,
        `MCPOS EC ${operation} returned an invalid status`
      )
    }
    return {
      data: this.publicData({
        ...session,
        status: result.status,
        reconciliation: null,
      } as unknown as Record<string, unknown>),
    }
  }

  /**
   * Validates the stored session before any transport call. `initiatePayment` persists the
   * currency upper-cased, so anything else (missing, empty, malformed or not canonical) is
   * rejected as a session/scope mismatch instead of being normalized and sent to MCPOS.
   */
  protected readSession(
    operation: string,
    data?: Record<string, unknown>
  ): McposSessionData {
    if (!data || typeof data.payment_id !== "string" || !data.payment_id) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        `MCPOS EC ${operation} requires a payment session with payment_id`
      )
    }
    if (!isCanonicalCurrency(data.currency)) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        `MCPOS EC ${operation} requires a valid session currency`
      )
    }
    return data as unknown as McposSessionData
  }

  protected scope(transactionId: string | undefined, currency: string) {
    if (!transactionId)
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        "MCPOS EC requires transaction scope"
      )
    if (!isCanonicalCurrency(currency)) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        "MCPOS EC requires a valid currency scope"
      )
    }
    return {
      storeId: this.options_.storeId,
      channel: this.options_.channel,
      transactionId,
      currency,
    }
  }

  protected assertCurrency(expected: string, actual?: string) {
    if (
      !isCanonicalCurrency(expected) ||
      !isCanonicalCurrency(actual) ||
      actual !== expected
    ) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        "MCPOS EC response currency does not match the payment session"
      )
    }
  }

  protected key(operation: string, value?: string) {
    if (!value)
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        `MCPOS EC ${operation} requires context.idempotency_key`
      )
    return `medusa:ec:${operation}:${value}`
  }

  protected async voidAuthorized(
    session: McposSessionData
  ): Promise<AuthorizePaymentOutput> {
    let status: McposSessionData["status"] = "unknown"
    try {
      const result = await this.transport_.cancel({
        paymentId: session.payment_id,
        scope: this.scope(session.payment_id, session.currency),
        idempotencyKey: this.key("cancel", session.payment_id),
      })
      this.assertCurrency(session.currency, result.currency)
      status = result.status
    } catch (e) {
      this.logger_.warn(
        `MCPOS EC void after authorized-only result failed for ${session.payment_id}; awaiting reconciliation`
      )
    }
    if (status === "canceled") {
      const data = { ...session, status, reconciliation: null }
      return {
        status: PaymentSessionStatus.ERROR,
        data: this.publicData(data as unknown as Record<string, unknown>),
      }
    }
    const data = {
      ...session,
      status: "authorized" as const,
      reconciliation: "awaiting_reconciliation" as const,
    }
    return {
      status: PaymentSessionStatus.REQUIRES_MORE,
      data: this.publicData(data as unknown as Record<string, unknown>),
    }
  }

  /** Rejects any key a client could use to smuggle card or token data into persisted session data. */
  protected rejectClientData(
    operation: string,
    data: Record<string, unknown> | undefined,
    allowed: readonly string[]
  ) {
    if (!data) return
    const extra = Object.keys(data).filter((key) => !allowed.includes(key))
    if (extra.length) {
      // Neither keys nor values are echoed: a client could place a secret in either.
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        `MCPOS EC ${operation} does not accept client payment data; card or token data must never be sent to Medusa`
      )
    }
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
    if (status === "refunded" || status === "canceled")
      return PaymentSessionStatus.CANCELED
    if (status === "declined" || status === "error")
      return PaymentSessionStatus.ERROR
    // Never PENDING_AUTHORIZATION: completeCartWorkflow creates an order without a payment for it.
    return PaymentSessionStatus.REQUIRES_MORE
  }

  protected needsReconciliation(status: string) {
    return (
      status === "authorized" || status === "pending" || status === "unknown"
    )
  }
}

function isCanonicalCurrency(value: unknown): value is string {
  return typeof value === "string" && /^[A-Z]{3}$/.test(value)
}

/** Accepts only a three-letter ISO 4217-style code (all lower or all upper case) and returns it upper-cased. */
export function normalizeCurrencyCode(value: unknown): string {
  if (typeof value !== "string" || !/^(?:[a-z]{3}|[A-Z]{3})$/.test(value)) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      "MCPOS EC currency_code must be a three-letter currency code"
    )
  }
  return value.toUpperCase()
}

const CURRENCY_EXPONENTS: Record<string, number> = {
  BHD: 3,
  JOD: 3,
  KWD: 3,
  OMR: 3,
  TND: 3,
  JPY: 0,
  KRW: 0,
}

export function toMinorUnits(value: string | number, currency: string): number {
  const exponent = CURRENCY_EXPONENTS[currency.toUpperCase()] ?? 2
  const raw = String(value)
  if (
    !/^(?:\d+)(?:\.\d+)?$/.test(raw) ||
    !Number.isFinite(Number(value)) ||
    Number(value) < 0
  ) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      "MCPOS EC amount must be a finite non-negative decimal"
    )
  }
  const [whole, fraction = ""] = raw.split(".")
  const digits = `${fraction}${"0".repeat(exponent)}`.slice(0, exponent)
  if (fraction.length > exponent) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      "MCPOS EC amount exceeds the currency minor precision"
    )
  }
  const result = Number(BigInt(`${whole || "0"}${digits}` || "0"))
  if (!Number.isSafeInteger(result)) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      "MCPOS EC amount exceeds safe integer range"
    )
  }
  return result
}

export default McposProviderService
