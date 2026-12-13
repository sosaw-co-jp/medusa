import { MedusaError } from "@medusajs/framework/utils"
import type {
  MedusaNextFunction,
  MedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"

/**
 * Payment providers registered by `@medusajs/payment-mcpos` have ids of the form
 * `pp_mcpos-ec_<id>`. They accept no client data at all: the Payment Module persists
 * `data` on the payment session before it calls the provider, so a card number or token
 * would reach the database before the provider could refuse it.
 */
const MCPOS_EC_PROVIDER_PREFIX = "pp_mcpos-ec_"

/**
 * Rejects a request that creates a payment session for an MCPOS EC provider with any
 * client `data`. Run it after body validation. Other providers are not affected. The
 * error message echoes neither keys nor values of `data`.
 */
export const rejectEcPaymentSessionData = (
  req: MedusaRequest,
  _res: MedusaResponse,
  next: MedusaNextFunction
) => {
  const body = (req.validatedBody ?? req.body) as
    { provider_id?: unknown; data?: unknown } | undefined

  if (
    typeof body?.provider_id === "string" &&
    body.provider_id.startsWith(MCPOS_EC_PROVIDER_PREFIX) &&
    body.data !== undefined &&
    body.data !== null &&
    !(
      typeof body.data === "object" &&
      Object.keys(body.data as object).length === 0
    )
  ) {
    return next(
      new MedusaError(
        MedusaError.Types.INVALID_DATA,
        "This payment provider does not accept client data when creating a payment session."
      )
    )
  }

  return next()
}
