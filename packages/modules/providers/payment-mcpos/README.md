# @medusajs/payment-mcpos

MCPOS EC payment boundary for Medusa. It delegates transport details to an
injected interface, uses idempotency keys and scoped operations, stores only
opaque provider identifiers, and keeps failed or ambiguous authorization
attempts non-authorized.

Refunds are not supported: per MCPOS #265 and spec #262, EC payments and
refunds are recorded only in `ec_payments` and the EC audit log, never through
the ordinary MCPOS Payment, E5, or Refund path. Until an EC-only refund contract
is connected, `refundPayment` fails with `NOT_ALLOWED` without contacting MCPOS.

See [AGENTS.md](./AGENTS.md) for registration and contract details.
