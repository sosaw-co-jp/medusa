# @medusajs/payment-mcpos

Payment Module provider foundation for the MCPOS EC payment API. It is **not connected and cannot be
registered outside tests**: the module provider loader calls `validateOptions` at boot, and it throws
`NOT_ALLOWED` unless `NODE_ENV` is `test` and a `testOnlyTransport` is passed.

## Using this package

The package is `private: true` and has no changeset: it is never published.

There is no production use yet. Three prerequisites are missing, and the guard stays until all exist:

1. The MCPOS EC OpenAPI contract (#263). HTTP paths and payloads stay outside this package;
   `McposTransport` is the boundary, and the fixture under `src/__fixtures__` is not a wire contract.
2. A sanctioned ephemeral card/token handoff. `completeCartWorkflow` calls `authorizePaymentSession`
   with no context, and session `data` is persisted (`{ ...input.data, ...providerData }`) and returned to
   storefront clients, so Medusa has no channel that reaches `authorizePayment` without storing the
   secret. The provider therefore takes no card or token at all. The Payment Module inserts the session
   with the request `data` before it calls the provider, so a provider-side reject is too late: the
   `POST /store|admin/payment-collections/:id/payment-sessions` middleware
   (`packages/medusa/src/api/utils/middlewares/reject-ec-payment-session-data.ts`) answers 400 for any
   non-empty `data` on a `pp_mcpos-ec_*` provider, before the workflow runs. `initiatePayment`,
   `updatePayment` and `authorizePayment` still reject any client data key outside the opaque public
   fields as a second layer.
3. An EC-only void/refund contract. When cart completion fails after a capture, Medusa compensates
   with `cancelPayment` and then a refund. Per MCPOS #265 / spec #262, EC refunds never use the ordinary
   MCPOS Payment, E5, or Refund APIs, so `refundPayment` throws `NOT_ALLOWED` before any transport call.

Tests register it like this (see `integration-tests/http/medusa-config.js`):

```js
{
  resolve: "@medusajs/payment-mcpos",
  id: "mcpos",
  options: { storeId: "store_test", channel: "ec", testOnlyTransport: fakeTransport },
}
```

The provider id is `pp_mcpos-ec_<id>`. The package exports the `McposTransport` and related types.

## Architecture

Status contract with the Payment Module and `completeCartWorkflow`:

- Only an MCPOS-confirmed `captured` result returns `captured`, the only orderable status.
- It never returns `pending_authorization`: `completeCartWorkflow` deliberately creates an order without
  a payment for that status (deferred methods such as bank transfer).
- `unknown` / `pending` (and any status query that is not final) return `requires_more` with
  `reconciliation: "awaiting_reconciliation"`. `authorizePaymentSession` throws for it, the workflow
  rolls back the order, and the session stays retryable with the same authorize key.
- `authorized` without capture is voided at once through `transport.cancel`. A confirmed void returns
  `error`; an unconfirmed or failed void returns `requires_more` with reconciliation required.
- `declined` / `error` return `error`; `canceled` / `refunded` return `canceled`.

Idempotency keys are `medusa:ec:<operation>:<value>`. `initiate`, `authorize` and `capture` require
`context.idempotency_key` (the Payment Module passes the session id and the capture id). `cancel`
always uses `medusa:ec:cancel:<MCPOS payment_id>`: one MCPOS payment is canceled at most once, and the
Payment Module's compensation after a failed DB write passes no key at all.

Every transport call carries store, channel, transaction (`payment_id`) and currency scope. Currency
codes must be three letters; sessions store them upper-cased, and responses must match the session.

## Development

Run `yarn test` and `yarn build` from this package. The workflow-level tests are
`integration-tests/http/__tests__/payment/store/mcpos-ec.spec.ts` (order gate, card/token data,
compensation).

## Gotchas

- `getWebhookActionAndData` always returns `not_supported`; MCPOS EC webhooks are not connected.
- A captured payment whose cart completion fails is canceled with the cancel key; whether MCPOS can
  cancel a captured EC payment is part of the missing void/refund contract. If it cannot, the refund
  compensation fails with `NOT_ALLOWED` and the payment needs manual reconciliation. Medusa core
  then loses the local record: `refundPaymentsStep` only logs the refund failure, and
  `refundPaymentAndRecreatePaymentSessionWorkflow` deletes the session and payment before trying to
  recreate a session (which this provider rejects). The integration test pins this behavior.
- This package has no EC ledger, audit log, inbox, or durable reconciliation worker.
