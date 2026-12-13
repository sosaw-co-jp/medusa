# @medusajs/payment-mcpos

MCPOS EC payment provider **foundation** for Medusa. The package is `private` (never published; it has no changeset and `changeset publish` skips it), so it is only reachable inside this repo's tests. It is not connected and refuses to load
outside tests (`NODE_ENV=test` with an explicit `testOnlyTransport`), because the MCPOS EC OpenAPI
contract (#263), a sanctioned card/token handoff, and an EC-only void/refund contract do not exist yet.

The provider never returns `pending_authorization` (which would let `completeCartWorkflow` create an
unpaid order), only treats an MCPOS-confirmed capture as orderable, voids authorized-only results,
accepts no card or token data (the store and admin payment-session routes refuse client `data` for `pp_mcpos-ec_*` providers before anything is persisted), and uses operation-specific idempotency keys. Refunds fail with
`NOT_ALLOWED` without contacting MCPOS, per MCPOS #265 and spec #262.

See [AGENTS.md](./AGENTS.md) for the status contract and test registration.
