import type { McposResultStatus, McposTransport } from "@medusajs/payment-mcpos"

type Operation = "initiate" | "authorize" | "status" | "capture" | "cancel"
type Outcome = McposResultStatus | Error

type State = {
  calls: { operation: Operation; input: Record<string, unknown> }[]
  script: Partial<Record<Exclude<Operation, "initiate">, Outcome>>
  sequence: number
}

/**
 * In-memory MCPOS EC transport for integration tests only. medusa-config.js loads the built copy
 * and the specs load the source copy, so the state lives on `globalThis` to be shared by both.
 */
const STATE_KEY = "__medusa_mcpos_ec_test_transport__"
const globalState = globalThis as unknown as Record<string, State | undefined>

export const mcposTestTransportState = (): State => {
  globalState[STATE_KEY] ??= { calls: [], script: {}, sequence: 0 }
  return globalState[STATE_KEY]!
}

export const resetMcposTestTransport = (script: State["script"] = {}) => {
  const state = mcposTestTransportState()
  state.calls = []
  state.script = script
}

const record = (operation: Operation, input: object) => {
  mcposTestTransportState().calls.push({
    operation,
    input: JSON.parse(JSON.stringify(input)),
  })
}

const respond = async (
  operation: Exclude<Operation, "initiate">,
  input: { scope: { currency: string } },
  fallback: McposResultStatus
) => {
  record(operation, input)
  const outcome = mcposTestTransportState().script[operation] ?? fallback
  if (outcome instanceof Error) {
    throw outcome
  }
  return { status: outcome, currency: input.scope.currency }
}

export const mcposTestTransport: McposTransport = {
  async initiate(input) {
    record("initiate", input)
    const state = mcposTestTransportState()
    state.sequence += 1
    return {
      paymentId: `mcpos_pay_${state.sequence}`,
      currency: input.currency,
    }
  },
  authorize: (input) => respond("authorize", input, "captured"),
  status: (input) => respond("status", input, "captured"),
  capture: (input) => respond("capture", input, "captured"),
  cancel: (input) => respond("cancel", input, "canceled"),
}
