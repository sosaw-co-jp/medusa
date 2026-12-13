# @medusajs/payment-mcpos

Payment Module provider for the MCPOS EC payment API.

## Using this package

Register `@medusajs/payment-mcpos` as a Payment Module provider with `storeId` and `channel`, and inject
an implementation of `McposTransport`. Every operation carries store, channel,
and transaction scope. HTTP endpoint and payload details are deliberately
outside this package until MCPOS #263 is integrated. `initiatePayment` accepts
only a three-letter `currency_code` (all lower or all upper case) and rejects
anything else before calling the transport. It stores the currency upper-cased
in the session, and every later operation that calls the transport
(`authorizePayment`, `getPaymentStatus`, `capturePayment`, `cancelPayment`)
first requires a `payment_id` and an upper-case three-letter session currency,
and rejects anything else without contacting MCPOS. Responses must carry the
same currency as the session scope. `updatePayment` rejects a `currency_code`
that differs from the session currency; a currency change needs a new session.

## Architecture

The provider uses an EC-only transport boundary and treats an unavailable or
ambiguous or authorized-only result as `pending_authorization` with reconciliation required, never
as a successful payment. Per MCPOS #265 and spec #262, EC payments and refunds
are recorded only in `ec_payments` and the EC audit log; this provider never
calls the ordinary MCPOS Payment, E5, or Refund APIs. `McposTransport` has no
refund operation, and `refundPayment` throws `NOT_ALLOWED` before any transport
call, so Medusa marks its pending refund as failed. Refund support needs a
confirmed EC-only refund contract first.

## Development

Run `yarn test` and `yarn build` from this package.

## Gotchas

`getWebhookActionAndData` always returns `not_supported`: MCPOS EC webhooks are
not connected, so session state changes only through the transport calls.

Declined payments return `error`; an unavailable or ambiguous response returns
`pending_authorization`, so Medusa cannot create an order as paid.
This package does not implement an EC ledger, audit log, inbox, or durable
reconciliation worker; unknown mutations throw and remain non-successful until
an owning reconciliation system resolves them.
