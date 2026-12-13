import { MedusaError } from "@medusajs/framework/utils"
import { rejectEcPaymentSessionData } from "../reject-ec-payment-session-data"

const run = (body: Record<string, unknown>) => {
  const next = jest.fn()
  rejectEcPaymentSessionData({ validatedBody: body } as any, {} as any, next)
  return next.mock.calls[0][0]
}

describe("rejectEcPaymentSessionData", () => {
  it("rejects client data for an MCPOS EC provider without echoing it", () => {
    const error = run({
      provider_id: "pp_mcpos-ec_mcpos",
      data: { payment_token: "tok_SECRET" },
    })
    expect(error).toBeInstanceOf(MedusaError)
    expect(error.type).toBe(MedusaError.Types.INVALID_DATA)
    expect(error.message).not.toContain("tok_SECRET")
    expect(error.message).not.toContain("payment_token")
  })

  it.each([undefined, null, {}])(
    "allows an MCPOS EC provider without client data (%p)",
    (data) => {
      expect(run({ provider_id: "pp_mcpos-ec_mcpos", data })).toBeUndefined()
    }
  )

  it("does not affect other providers", () => {
    expect(
      run({ provider_id: "pp_stripe_stripe", data: { return_url: "x" } })
    ).toBeUndefined()
    expect(
      run({ provider_id: "pp_mcpos_other", data: { a: 1 } })
    ).toBeUndefined()
  })
})
