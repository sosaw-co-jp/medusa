import McposProviderService, {
  assertTestOnlyRegistration,
  normalizeCurrencyCode,
  toMinorUnits,
} from "../mcpos-provider"
import fixture from "../../__fixtures__/mcpos-api.json"
import {
  BigNumber,
  PaymentActions,
  PaymentSessionStatus,
} from "@medusajs/framework/utils"
import { Logger } from "@medusajs/framework/types"
import { McposTransport } from "../../types"

const logger = {
  warn: jest.fn(),
  info: jest.fn(),
  error: jest.fn(),
} as unknown as Logger
const transport = (
  overrides: Partial<McposTransport> = {}
): McposTransport => ({
  initiate: jest
    .fn()
    .mockResolvedValue({ paymentId: "pay_1", currency: "EUR" }),
  authorize: jest
    .fn()
    .mockResolvedValue({ status: "captured", currency: "EUR" }),
  status: jest.fn().mockResolvedValue({ status: "captured", currency: "EUR" }),
  capture: jest.fn().mockResolvedValue({ status: "captured", currency: "EUR" }),
  cancel: jest.fn().mockResolvedValue({ status: "captured", currency: "EUR" }),
  ...overrides,
})
const provider = (t = transport()) =>
  new McposProviderService(
    { logger },
    { storeId: "store_1", channel: "ec", testOnlyTransport: t }
  )

describe("MCPOS EC registration guard", () => {
  const original = process.env.NODE_ENV
  afterEach(() => {
    process.env.NODE_ENV = original
  })

  it.each(["production", "development", undefined])(
    "refuses registration when NODE_ENV is %p",
    (env) => {
      if (env === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = env
      const options = {
        storeId: "store_1",
        channel: "ec",
        testOnlyTransport: transport(),
      }
      expect(() => McposProviderService.validateOptions(options)).toThrow(
        "unconnected foundation"
      )
      expect(() => new McposProviderService({ logger }, options)).toThrow(
        "unconnected foundation"
      )
    }
  )

  it("refuses registration without a test-only transport even in tests", () => {
    expect(() =>
      McposProviderService.validateOptions({
        storeId: "store_1",
        channel: "ec",
      })
    ).toThrow("unconnected foundation")
    expect(() => assertTestOnlyRegistration(undefined)).toThrow(
      "unconnected foundation"
    )
    expect(
      () =>
        new McposProviderService(
          { logger, mcposTransport: transport() } as any,
          { storeId: "store_1", channel: "ec" }
        )
    ).toThrow("unconnected foundation")
  })
})

describe("MCPOS EC payment boundary", () => {
  it("normalizes amounts to minor units and sends scope/idempotency", async () => {
    const t = transport()
    await provider(t).initiatePayment({
      amount: "12.50",
      currency_code: "eur",
      context: { idempotency_key: "replay_1" },
    })
    expect(t.initiate).toHaveBeenCalledWith({
      amount: 1250,
      currency: "EUR",
      scope: {
        storeId: "store_1",
        channel: "ec",
        transactionId: "replay_1",
        currency: "EUR",
      },
      idempotencyKey: "medusa:ec:initiate:replay_1",
    })
    expect(toMinorUnits("100", "JPY")).toBe(100)
  })

  it("allows completion only after immediate capture confirmation", async () => {
    const t = transport()
    const result = await provider(t).authorizePayment({
      data: { payment_id: "pay_1", currency: "EUR", status: "pending" },
      context: { idempotency_key: "auth_1" },
    })
    expect(result.status).toBe(PaymentSessionStatus.CAPTURED)
    expect(t.authorize).toHaveBeenCalledWith({
      paymentId: "pay_1",
      scope: {
        storeId: "store_1",
        channel: "ec",
        transactionId: "pay_1",
        currency: "EUR",
      },
      idempotencyKey: "medusa:ec:authorize:auth_1",
    })
  })

  it.each([
    [
      "initiate",
      (p: McposProviderService) =>
        p.initiatePayment({
          amount: "1.00",
          currency_code: "EUR",
          data: { payment_token: "tok_secret" },
          context: { idempotency_key: "k" },
        }),
    ],
    [
      "initiate",
      (p: McposProviderService) =>
        p.initiatePayment({
          amount: "1.00",
          currency_code: "EUR",
          data: { card: { number: "4242424242424242" } },
          context: { idempotency_key: "k" },
        }),
    ],
    [
      "authorize",
      (p: McposProviderService) =>
        p.authorizePayment({
          data: {
            payment_id: "pay_1",
            currency: "EUR",
            status: "pending",
            client: { payment_token: "tok_secret" },
          },
          context: { idempotency_key: "k" },
        }),
    ],
    [
      "update",
      (p: McposProviderService) =>
        p.updatePayment({
          amount: "1.00",
          currency_code: "EUR",
          data: {
            payment_id: "pay_1",
            currency: "EUR",
            payment_token: "tok_secret",
          },
        }),
    ],
  ] as const)(
    "%s refuses client card/token data before calling MCPOS and never echoes it",
    async (_op, call) => {
      const t = transport()
      const error = await call(provider(t)).then(
        () => undefined,
        (e: Error) => e
      )
      expect(error?.message).toContain("does not accept client payment data")
      expect(error?.message).not.toContain("tok_secret")
      expect(error?.message).not.toContain("4242")
      for (const fn of Object.values(t)) {
        expect(fn).not.toHaveBeenCalled()
      }
    }
  )

  it.each(["unknown", "pending"] as const)(
    "keeps %s authorization non-orderable and never pending_authorization",
    async (status) => {
      const result = await provider(
        transport({
          authorize: jest.fn().mockResolvedValue({ status, currency: "EUR" }),
        })
      ).authorizePayment({
        data: { payment_id: "pay_1", currency: "EUR", status: "pending" },
        context: { idempotency_key: "auth_unknown" },
      })
      expect(result.status).toBe(PaymentSessionStatus.REQUIRES_MORE)
      expect(result.data).toEqual(
        expect.objectContaining({ reconciliation: "awaiting_reconciliation" })
      )
    }
  )

  it("keeps declined status as an error", async () => {
    const result = await provider(
      transport({
        authorize: jest
          .fn()
          .mockResolvedValue({ status: "declined", currency: "EUR" }),
      })
    ).authorizePayment({
      data: { payment_id: "pay_1", currency: "EUR", status: "pending" },
      context: { idempotency_key: "auth_declined" },
    })
    expect(result.status).toBe(PaymentSessionStatus.ERROR)
  })

  it("voids an authorized-only response with the cancel key and reports an error", async () => {
    const t = transport({
      authorize: jest
        .fn()
        .mockResolvedValue({ status: "authorized", currency: "EUR" }),
      cancel: jest
        .fn()
        .mockResolvedValue({ status: "canceled", currency: "EUR" }),
    })
    const result = await provider(t).authorizePayment({
      data: { payment_id: "pay_1", currency: "EUR", status: "pending" },
      context: { idempotency_key: "auth_only" },
    })
    expect(t.cancel).toHaveBeenCalledWith({
      paymentId: "pay_1",
      scope: {
        storeId: "store_1",
        channel: "ec",
        transactionId: "pay_1",
        currency: "EUR",
      },
      idempotencyKey: "medusa:ec:cancel:pay_1",
    })
    expect(result.status).toBe(PaymentSessionStatus.ERROR)
    expect(result.data).toEqual(
      expect.objectContaining({ status: "canceled", reconciliation: null })
    )
  })

  it.each([
    [
      "unconfirmed",
      jest.fn().mockResolvedValue({ status: "unknown", currency: "EUR" }),
    ],
    ["failing", jest.fn().mockRejectedValue(new Error("timeout"))],
  ])(
    "keeps an authorized-only response non-orderable when the void is %s",
    async (_label, cancel) => {
      const t = transport({
        authorize: jest
          .fn()
          .mockResolvedValue({ status: "authorized", currency: "EUR" }),
        cancel,
      })
      const result = await provider(t).authorizePayment({
        data: { payment_id: "pay_1", currency: "EUR", status: "pending" },
        context: { idempotency_key: "auth_only" },
      })
      expect(result.status).toBe(PaymentSessionStatus.REQUIRES_MORE)
      expect(result.data).toEqual(
        expect.objectContaining({
          status: "authorized",
          reconciliation: "awaiting_reconciliation",
        })
      )
    }
  )

  it("derives the cancel key from the MCPOS payment id even without caller context", async () => {
    const t = transport({
      cancel: jest
        .fn()
        .mockResolvedValue({ status: "canceled", currency: "EUR" }),
    })
    // The Payment Module's compensation after a failed DB write passes `idempotency_key: undefined`.
    await provider(t).cancelPayment({
      data: { payment_id: "pay_9", currency: "EUR", status: "captured" },
      context: { idempotency_key: undefined },
    })
    await provider(t).cancelPayment({
      data: { payment_id: "pay_9", currency: "EUR", status: "captured" },
      context: { idempotency_key: "pay_medusa_1" },
    })
    expect(t.cancel).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ idempotencyKey: "medusa:ec:cancel:pay_9" })
    )
    expect(t.cancel).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ idempotencyKey: "medusa:ec:cancel:pay_9" })
    )
  })

  it("does not make an authorized status query orderable", async () => {
    const t = transport({
      status: jest
        .fn()
        .mockResolvedValue({ status: "authorized", currency: "EUR" }),
    })
    const result = await provider(t).getPaymentStatus({
      data: { payment_id: "pay_1", currency: "EUR", status: "pending" },
    })
    expect(result.status).toBe(PaymentSessionStatus.REQUIRES_MORE)
    expect(result.data).toEqual(
      expect.objectContaining({ reconciliation: "awaiting_reconciliation" })
    )
  })

  it("requires operation-specific idempotency keys and scope", async () => {
    const t = transport()
    await expect(
      provider(t).capturePayment({
        data: { payment_id: "pay_1", currency: "EUR" },
      })
    ).rejects.toThrow("capture requires")
    await provider(t).capturePayment({
      data: { payment_id: "pay_1", currency: "EUR" },
      context: { idempotency_key: "cap_1" },
    })
    expect(t.capture).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: "medusa:ec:capture:cap_1",
        scope: {
          storeId: "store_1",
          channel: "ec",
          transactionId: "pay_1",
          currency: "EUR",
        },
      })
    )
  })

  it.each(["capture", "cancel"] as const)(
    "marks %s timeout/unknown for reconciliation instead of success",
    async (operation) => {
      const t = transport({
        [operation]: jest
          .fn()
          .mockResolvedValue({ status: "unknown", currency: "EUR" }),
      } as Partial<McposTransport>)
      const input = {
        data: { payment_id: "pay_1", currency: "EUR", status: "captured" },
        context: { idempotency_key: `${operation}_1` },
      }
      const result =
        operation === "capture"
          ? provider(t).capturePayment(input)
          : provider(t).cancelPayment(input)
      await expect(result).rejects.toThrow("requires reconciliation")
    }
  )

  it("refuses refunds without calling any MCPOS transport", async () => {
    expect(fixture.refund.supported).toBe(false)
    const t = transport()
    const refund = jest.fn()
    ;(t as unknown as Record<string, unknown>).refund = refund
    await expect(
      provider(t).refundPayment({
        amount: "1.25",
        data: { payment_id: "pay_1", currency: "EUR", status: "captured" },
        context: { idempotency_key: "refund_1" },
      })
    ).rejects.toThrow("refunds are not supported")
    expect(refund).not.toHaveBeenCalled()
    for (const fn of Object.values(t)) {
      expect(fn).not.toHaveBeenCalled()
    }
  })

  it("reuses the same operation key for replay and parallel retry", async () => {
    const t = transport()
    const p = provider(t)
    const input = {
      amount: "1.00",
      currency_code: "EUR",
      context: { idempotency_key: "replay_same" },
    }
    await Promise.all([p.initiatePayment(input), p.initiatePayment(input)])
    expect(t.initiate).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        idempotencyKey: "medusa:ec:initiate:replay_same",
      })
    )
    expect(t.initiate).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        idempotencyKey: "medusa:ec:initiate:replay_same",
      })
    )
  })

  it("can reconcile a timeout result through a later status query", async () => {
    const t = transport({
      status: jest
        .fn()
        .mockResolvedValue({ status: "captured", currency: "EUR" }),
    })
    const result = await provider(t).getPaymentStatus({
      data: { payment_id: "pay_1", currency: "EUR", status: "pending" },
    })
    expect(result.status).toBe(PaymentSessionStatus.CAPTURED)
  })

  it.each([
    ["capture", "refunded"],
    ["cancel", "captured"],
  ] as const)(
    "rejects an operation-mismatched status for %s",
    async (operation, status) => {
      const t = transport({
        [operation]: jest.fn().mockResolvedValue({ status, currency: "EUR" }),
      } as Partial<McposTransport>)
      const data = { payment_id: "pay_1", currency: "EUR", status: "captured" }
      const input = { data, context: { idempotency_key: `${operation}_wrong` } }
      const result =
        operation === "capture"
          ? provider(t).capturePayment(input)
          : provider(t).cancelPayment(input)
      await expect(result).rejects.toThrow("returned an invalid status")
    }
  )

  it.each(["-1", "NaN", "Infinity", "12x", "9007199254740992", "1.001"])(
    "rejects invalid amount %s",
    async (amount) => {
      expect(() => toMinorUnits(amount, "EUR")).toThrow()
    }
  )

  it("rejects precision beyond zero-decimal currencies", () => {
    expect(() => toMinorUnits("1.1", "JPY")).toThrow("minor precision")
  })

  it("rejects a response currency mismatch", async () => {
    const t = transport({
      authorize: jest
        .fn()
        .mockResolvedValue({ status: "captured", currency: "JPY" }),
    })
    await expect(
      provider(t).authorizePayment({
        data: { payment_id: "pay_1", currency: "EUR", status: "pending" },
        context: { idempotency_key: "currency_mismatch" },
      })
    ).rejects.toThrow("currency does not match")
  })

  it.each([undefined, "", "EU", "eur", "1EUR"])(
    "rejects missing or invalid response currency %s",
    async (currency) => {
      const t = transport({
        authorize: jest
          .fn()
          .mockResolvedValue({ status: "captured", currency }) as any,
      })
      await expect(
        provider(t).authorizePayment({
          data: { payment_id: "pay_1", currency: "EUR", status: "pending" },
          context: { idempotency_key: "bad_currency" },
        })
      ).rejects.toThrow("currency does not match")
    }
  )

  it.each(fixture.inputs.invalid_currency_codes)(
    "rejects invalid input currency_code %p before calling MCPOS",
    async (currency_code) => {
      const t = transport()
      await expect(
        provider(t).initiatePayment({
          amount: "1.00",
          currency_code: currency_code as string,
          context: { idempotency_key: "bad_input_currency" },
        })
      ).rejects.toThrow("currency_code must be a three-letter currency code")
      expect(t.initiate).not.toHaveBeenCalled()
    }
  )

  it("rejects a missing input currency_code before calling MCPOS", async () => {
    const t = transport()
    await expect(
      provider(t).initiatePayment({
        amount: "1.00",
        context: { idempotency_key: "missing_input_currency" },
      } as any)
    ).rejects.toThrow("currency_code must be a three-letter currency code")
    expect(t.initiate).not.toHaveBeenCalled()
  })

  it.each(Object.entries(fixture.inputs.valid_currency_codes))(
    "normalizes valid currency_code %s to %s",
    (input, expected) => {
      expect(normalizeCurrencyCode(input)).toBe(expected)
    }
  )

  const transportOps = {
    authorize: (p: McposProviderService, data: Record<string, unknown>) =>
      p.authorizePayment({
        data,
        context: { idempotency_key: "op_authorize" },
      }),
    status: (p: McposProviderService, data: Record<string, unknown>) =>
      p.getPaymentStatus({ data }),
    capture: (p: McposProviderService, data: Record<string, unknown>) =>
      p.capturePayment({ data, context: { idempotency_key: "op_capture" } }),
    cancel: (p: McposProviderService, data: Record<string, unknown>) =>
      p.cancelPayment({ data, context: { idempotency_key: "op_cancel" } }),
  } as const
  const opCases = (
    Object.keys(transportOps) as (keyof typeof transportOps)[]
  ).flatMap((op) =>
    fixture.inputs.invalid_session_currencies.map(
      (currency) => [op, currency] as const
    )
  )

  it.each(opCases)(
    "%s rejects invalid session currency %p before calling MCPOS",
    async (op, currency) => {
      const t = transport()
      await expect(
        transportOps[op](provider(t), {
          payment_id: "pay_1",
          currency,
          status: "pending",
        })
      ).rejects.toThrow("requires a valid session currency")
      for (const fn of Object.values(t)) {
        expect(fn).not.toHaveBeenCalled()
      }
    }
  )

  it.each(Object.keys(transportOps) as (keyof typeof transportOps)[])(
    "%s rejects a session without currency or payment_id before calling MCPOS",
    async (op) => {
      const t = transport()
      await expect(
        transportOps[op](provider(t), {
          payment_id: "pay_1",
          status: "pending",
        })
      ).rejects.toThrow("requires a valid session currency")
      await expect(
        transportOps[op](provider(t), { currency: "EUR", status: "pending" })
      ).rejects.toThrow("requires a payment session with payment_id")
      await expect(
        transportOps[op](provider(t), undefined as any)
      ).rejects.toThrow("requires a payment session with payment_id")
      for (const fn of Object.values(t)) {
        expect(fn).not.toHaveBeenCalled()
      }
    }
  )

  it.each(Object.keys(transportOps) as (keyof typeof transportOps)[])(
    "%s rejects a response currency outside the session currency scope",
    async (op) => {
      const { session, response } =
        fixture.inputs.session_currency_scope_mismatch
      const t = transport({
        authorize: jest
          .fn()
          .mockResolvedValue({ status: "captured", currency: response }),
        status: jest
          .fn()
          .mockResolvedValue({ status: "captured", currency: response }),
        capture: jest
          .fn()
          .mockResolvedValue({ status: "captured", currency: response }),
        cancel: jest
          .fn()
          .mockResolvedValue({ status: "canceled", currency: response }),
      })
      await expect(
        transportOps[op](provider(t), {
          payment_id: "pay_1",
          currency: session,
          status: "pending",
        })
      ).rejects.toThrow("currency does not match")
      expect(t[op]).toHaveBeenCalledWith(
        expect.objectContaining({
          scope: {
            storeId: "store_1",
            channel: "ec",
            transactionId: "pay_1",
            currency: session,
          },
        })
      )
    }
  )

  it("updatePayment rejects an invalid or scope-mismatched currency_code", async () => {
    const { session, request } = fixture.inputs.session_currency_scope_mismatch
    const p = provider()
    const data = {
      payment_id: "pay_1",
      amount_minor: 100,
      currency: session,
      status: "pending",
      reconciliation: null,
    }
    await expect(
      p.updatePayment({ amount: "1.00", currency_code: request, data })
    ).rejects.toThrow("does not match the payment session currency")
    await expect(
      p.updatePayment({ amount: "1.00", currency_code: "", data })
    ).rejects.toThrow("three-letter")
    await expect(
      p.updatePayment({
        amount: "1.00",
        currency_code: "EUR",
        data: { ...data, currency: "eur" },
      })
    ).rejects.toThrow("requires a valid session currency")
    await expect(
      p.updatePayment({ amount: "1.00", currency_code: "eur", data })
    ).resolves.toEqual({ data })
  })

  it("converts BigNumber amounts with the same minor-unit checks", async () => {
    const t = transport()
    await provider(t).initiatePayment({
      amount: new BigNumber("12.5"),
      currency_code: "EUR",
      context: { idempotency_key: "bn_1" },
    })
    expect(t.initiate).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 1250 })
    )
    await expect(
      provider(t).initiatePayment({
        amount: new BigNumber("1.001"),
        currency_code: "EUR",
        context: { idempotency_key: "bn_2" },
      })
    ).rejects.toThrow("minor precision")
    await expect(
      provider(t).initiatePayment({
        amount: new BigNumber(-1),
        currency_code: "EUR",
        context: { idempotency_key: "bn_3" },
      })
    ).rejects.toThrow("finite non-negative")
  })

  it("reports webhooks as not supported without calling MCPOS", async () => {
    const t = transport()
    await expect(
      provider(t).getWebhookActionAndData({
        data: { status: "captured" },
        rawData: "{}",
        headers: {},
      })
    ).resolves.toEqual({ action: PaymentActions.NOT_SUPPORTED })
    for (const fn of Object.values(t)) {
      expect(fn).not.toHaveBeenCalled()
    }
  })
})
