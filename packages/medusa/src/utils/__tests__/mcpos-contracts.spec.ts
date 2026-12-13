import {
  applyMcposCatalogProjection,
  canonicalFingerprint,
  McposCatalogProjection,
  McposCatalogProjectionState,
  McposTaxDecisionSnapshot,
  createMcposTaxWorkflowGuard,
  reconcileMcposTaxDecisionSnapshot,
  saveMcposTaxDecisionSnapshot,
} from "../mcpos-contracts"

class CatalogStore {
  values = new Map<string, McposCatalogProjectionState>()
  inbox = new Map<string, string>()

  applyAtomically = async (
    key: string,
    next: McposCatalogProjectionState
  ): Promise<"applied" | "duplicate" | "ignored"> => {
    const seen = this.inbox.get(next.eventId)
    if (seen) return seen === next.fingerprint ? "duplicate" : this.conflict()
    const current = this.values.get(key)
    if (
      current &&
      next.expectedVersion !== undefined &&
      next.expectedVersion !== current.externalVersion
    ) {
      return this.reverse()
    }
    if (current && next.externalVersion < current.externalVersion) {
      this.inbox.set(next.eventId, next.fingerprint)
      return "ignored"
    }
    if (current && next.externalVersion === current.externalVersion) {
      return current.fingerprint === next.fingerprint ? "duplicate" : this.conflict()
    }
    this.values.set(key, next)
    this.inbox.set(next.eventId, next.fingerprint)
    return "applied"
  }

  private conflict(): never {
    throw new Error("conflicts")
  }

  private reverse(): never {
    throw new Error("older")
  }
}

class TaxStore {
  values = new Map<string, McposTaxDecisionSnapshot>()
  fingerprints = new Map<string, string>()

  saveAtomically = async (
    key: string,
    snapshot: McposTaxDecisionSnapshot,
    fingerprint: string
  ): Promise<McposTaxDecisionSnapshot> => {
    const current = this.values.get(key)
    if (current) {
      if (this.fingerprints.get(key) === fingerprint) return current
      throw new Error("conflicts")
    }
    this.values.set(key, snapshot)
    this.fingerprints.set(key, fingerprint)
    return snapshot
  }

  get = async (key: string) => this.values.get(key)
}

const context = {
  isStoreKnown: async (id: string) => id === "store_a" || id === "store_b",
  isChannelInStore: async (channel: string, store: string) =>
    (store === "store_a" && channel === "channel_a") ||
    (store === "store_b" && channel === "channel_b"),
  isCurrencySupported: async (currency: string, store: string) =>
    (currency === "jpy" && store === "store_a") ||
    (currency === "usd" && store === "store_b"),
}

const projection = (overrides: Partial<McposCatalogProjection> = {}) => ({
  eventId: "event_1",
  eventSource: "mcpos-outbox",
  eventType: "CatalogItemUpserted" as const,
  storeId: "store_a",
  channelId: "channel_a",
  externalVersion: 1,
  currencyCode: "JPY",
  payload: { itemId: "item_1", nested: { b: 2, a: 1 } },
  ...overrides,
})

const orderContext = {
  storeId: "store_a",
  channelId: "channel_a",
  currencyCode: "JPY",
  clock: { now: () => new Date("2026-06-01T00:00:00.000Z") },
}

const snapshot = (overrides: Partial<McposTaxDecisionSnapshot> = {}) => ({
  taxDecisionId: "tax_decision_1",
  taxVersion: 3,
  storeId: "store_a",
  channelId: "channel_a",
  currencyCode: "jpy",
  validFrom: "2026-01-01T00:00:00.000Z",
  validUntil: "2027-01-01T00:00:00.000Z",
  lines: [
    {
      lineId: "line_1",
      taxableAmount: 1000,
      standardTaxAmount: 100,
      reducedTaxAmount: 0,
      alcoholTaxAmount: 0,
      roundingAdjustment: 0,
      taxIncludedAmount: 1100,
      taxAmount: 100,
    },
  ],
  ...overrides,
})

describe("MCPOS contract domain", () => {
  it("uses a canonical fingerprint independent of object key order", () => {
    expect(canonicalFingerprint({ b: 2, a: { d: 4, c: 3 } })).toBe(
      canonicalFingerprint({ a: { c: 3, d: 4 }, b: 2 })
    )
  })

  it("handles duplicate and concurrent delivery atomically", async () => {
    const store = new CatalogStore()
    const results = await Promise.all([
      applyMcposCatalogProjection(projection(), context, store),
      applyMcposCatalogProjection(projection(), context, store),
    ])
    expect(results.sort()).toEqual(["applied", "duplicate"])
    expect(store.values.get("store_a|channel_a|jpy")?.payload).toEqual(
      projection().payload
    )
  })

  it("ignores reverse order and rejects same-version conflicts", async () => {
    const store = new CatalogStore()
    await applyMcposCatalogProjection(projection({ externalVersion: 2 }), context, store)
    await expect(
      applyMcposCatalogProjection(projection({ eventId: "event_0" }), context, store)
    ).resolves.toBe("ignored")
    expect(store.values.get("store_a|channel_a|jpy")?.externalVersion).toBe(2)
    await expect(
      applyMcposCatalogProjection(
        projection({
          eventId: "event_2_conflict",
          externalVersion: 2,
          payload: { itemId: "different" },
        }),
        context,
        store
      )
    ).rejects.toThrow("conflicts")
  })

  it("accepts an initial version gap and ignores later stale events", async () => {
    const store = new CatalogStore()
    await expect(
      applyMcposCatalogProjection(projection({ externalVersion: 7 }), context, store)
    ).resolves.toBe("applied")
    await expect(
      applyMcposCatalogProjection(
        projection({ eventId: "stale", externalVersion: 3 }),
        context,
        store
      )
    ).resolves.toBe("ignored")
  })

  it("isolates versions by store, channel, and currency", async () => {
    const store = new CatalogStore()
    await applyMcposCatalogProjection(projection({ externalVersion: 4 }), context, store)
    await expect(
      applyMcposCatalogProjection(
        projection({
          eventId: "event_store_b",
          storeId: "store_b",
          channelId: "channel_b",
          currencyCode: "USD",
          externalVersion: 1,
        }),
        context,
        store
      )
    ).resolves.toBe("applied")
    await expect(
      applyMcposCatalogProjection(
        projection({ eventId: "event_eur", currencyCode: "EUR" }),
        context,
        store
      )
    ).rejects.toThrow("not supported")
  })

  it("accepts all listing event types", async () => {
    const store = new CatalogStore()
    for (const [version, eventType] of [
      [1, "ListingVisibilityChanged"],
      [2, "ListingAllocationChanged"],
    ] as const) {
      await expect(
        applyMcposCatalogProjection(
          projection({ eventId: `event_${version}`, externalVersion: version, eventType }),
          context,
          store
        )
      ).resolves.toBe("applied")
    }
  })

  it("receives, stores, and reconciles all required tax amounts", async () => {
    const store = new TaxStore()
    const value = snapshot()
    await saveMcposTaxDecisionSnapshot(value, orderContext, store)
    await expect(
      reconcileMcposTaxDecisionSnapshot("tax_decision_1", orderContext, store)
    ).resolves.toEqual(value)
  })

  it("injects the same snapshot guard before order, capture, and refund", async () => {
    const store = new TaxStore()
    await saveMcposTaxDecisionSnapshot(snapshot(), orderContext, store)
    const guard = createMcposTaxWorkflowGuard(store)
    await expect(guard.beforeOrderConfirmation("tax_decision_1", orderContext)).resolves.toBeDefined()
    await expect(guard.beforeCapture("tax_decision_1", orderContext)).resolves.toBeDefined()
    await expect(guard.beforeRefund("tax_decision_1", orderContext)).resolves.toBeDefined()
    await expect(guard.beforeCapture("missing", orderContext)).rejects.toThrow("was not received")
  })

  it("uses scope in tax keys and rejects concurrent conflicting saves", async () => {
    const store = new TaxStore()
    const value = snapshot()
    const results = await Promise.all([
      saveMcposTaxDecisionSnapshot(value, orderContext, store),
      saveMcposTaxDecisionSnapshot(value, orderContext, store),
    ])
    expect(results).toHaveLength(2)
    await expect(
      saveMcposTaxDecisionSnapshot(
        { ...value, currencyCode: "usd", storeId: "store_b", channelId: "channel_b" },
        { ...orderContext, currencyCode: "USD", storeId: "store_b", channelId: "channel_b" },
        store
      )
    ).resolves.toBeDefined()
    expect(store.values.size).toBe(2)
  })

  it("accepts validity boundaries and rejects outside snapshots", async () => {
    const store = new TaxStore()
    await expect(
      saveMcposTaxDecisionSnapshot(
        snapshot(),
        {
          ...orderContext,
          clock: { now: () => new Date("2026-01-01T00:00:00.000Z") },
        },
        store
      )
    ).resolves.toBeDefined()
    await expect(
      saveMcposTaxDecisionSnapshot(
        snapshot({ taxDecisionId: "outside" }),
        {
          ...orderContext,
          clock: { now: () => new Date("2027-01-01T00:00:00.001Z") },
        },
        store
      )
    ).rejects.toThrow("outside")
  })

  it("rejects missing, mismatched currency, and invalid required tax fields", async () => {
    const store = new TaxStore()
    await expect(
      reconcileMcposTaxDecisionSnapshot("missing", orderContext, store)
    ).rejects.toThrow("was not received")
    await expect(
      saveMcposTaxDecisionSnapshot(
        snapshot({ currencyCode: "usd" }),
        orderContext,
        store
      )
    ).rejects.toThrow("does not match")
    await expect(
      saveMcposTaxDecisionSnapshot(
        snapshot({ lines: [{ ...snapshot().lines[0], taxableAmount: -1 }] }),
        orderContext,
        store
      )
    ).rejects.toThrow("taxableAmount")
    await expect(
      saveMcposTaxDecisionSnapshot(
        snapshot({ lines: [{ ...snapshot().lines[0], standardTaxAmount: 99 }] }),
        orderContext,
        store
      )
    ).rejects.toThrow("taxAmount does not equal")
    await expect(
      saveMcposTaxDecisionSnapshot(
        snapshot({ lines: [{ ...snapshot().lines[0], taxIncludedAmount: 1001 }] }),
        orderContext,
        store
      )
    ).rejects.toThrow("taxIncludedAmount does not equal")
  })
})
