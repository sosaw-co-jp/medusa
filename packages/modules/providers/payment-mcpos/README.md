# @medusajs/payment-mcpos

MCPOS EC payment boundary for Medusa. It delegates transport details to an
injected interface, uses idempotency keys and scoped operations, stores only
opaque provider identifiers, and keeps failed or ambiguous authorization
attempts non-authorized.

See [AGENTS.md](./AGENTS.md) for registration and contract details.
