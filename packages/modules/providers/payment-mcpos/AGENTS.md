# @medusajs/payment-mcpos

Payment Module provider for the MCPOS EC payment API.

## Using this package

Register `@medusajs/medusa/payment-mcpos` with `storeId` and `channel`, and inject
an implementation of `McposTransport`. Every operation carries store, channel,
and transaction scope. HTTP endpoint and payload details are deliberately
outside this package until MCPOS #263 is integrated.

## Architecture

The provider uses an EC-only transport boundary and treats an unavailable or
ambiguous or authorized-only result as `pending_authorization` with reconciliation required, never
as a successful payment. E5/accounting, ordinary Payment, and Refund follow-up
adjudication remain outside this provider per MCPOS #265.

## Development

Run `yarn test` and `yarn build` from this package.

## Gotchas

Declined payments return `error`; an unavailable or ambiguous response returns
`pending_authorization`, so Medusa cannot create an order as paid.
This package does not implement an EC ledger, audit log, inbox, or durable
reconciliation worker; unknown mutations throw and remain non-successful until
an owning reconciliation system resolves them.
