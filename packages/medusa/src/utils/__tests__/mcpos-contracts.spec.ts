import {
  applyMcposCatalogProjection,
  McposCatalogProjection,
  McposCatalogProjectionState,
  McposTaxDecisionSnapshot,
  reconcileMcposTaxDecisionSnapshot,
  saveMcposTaxDecisionSnapshot,
} from "../mcpos-contracts"

class CatalogStore {
  values = new Map<string, McposCatalogProjectionState>()
  get = async (key: string) => this.values.get(key)
  put = async (key: string, value: McposCatalogProjectionState) => {
    this.values.set(key, value)
  }
}

class TaxStore {
  values = new Map<string, McposTaxDecisionSnapshot>()
  get = async (key: string) => this.values.get(key)
  put = async (value: McposTaxDecisionSnapshot) => {
    this.values.set(value.taxDecisionId, value)
  }
}

const context = {
  isStoreKnown: async (id: string) => id === "store_a" || id === "store_b",
  isChannelInStore: async (channel: string, store: string) =>
    (store === "store_a" && channel === "channel_a") ||
    (store === "store_b" && channel === "channel_b"),
  isCurrencySupported: async (currency: string, store: string) =>
    currency === "jpy" && store === "store_a",
}

const projection = (overrides: Partial<McposCatalogProjection> = {}) => ({
  eventId: "event_1",
  eventType: "CatalogItemUpserted" as const,
  storeId: "store_a",
  channelId: "channel_a",
  externalVersion: 1,
  currencyCode: "JPY",
  payload: { itemId: "item_1" },
  ...overrides,
})

describe("MCPOS contract domain", () => {
  it("applies events once and treats an identical retry as a duplicate", async () => {
    const store = new CatalogStore()
    expect(await applyMcposCatalogProjection(projection(), context, store)).toBe("applied")
    expect(await applyMcposCatalogProjection(projection(), context, store)).toBe("duplicate")
  })

  it("rejects reverse order and same-version conflicts", async () => {
    const store = new CatalogStore()
    await applyMcposCatalogProjection(projection({ externalVersion: 2 }), context, store)
    await expect(
      applyMcposCatalogProjection(projection({ eventId: "event_0" }), context, store)
    ).rejects.toThrow("older than 2")
    await expect(
      applyMcposCatalogProjection(
        projection({ externalVersion: 2, payload: { itemId: "different" } }),
        context,
        store
      )
    ).rejects.toThrow("conflicts")
  })

  it("isolates versions by store and rejects invalid store, channel, and currency", async () => {
    const store = new CatalogStore()
    await applyMcposCatalogProjection(projection({ externalVersion: 4 }), context, store)
    await expect(
      applyMcposCatalogProjection(projection({ storeId: "unknown" }), context, store)
    ).rejects.toThrow("Unknown MCPOS store")
    await expect(
      applyMcposCatalogProjection(projection({ channelId: "channel_b" }), context, store)
    ).rejects.toThrow("does not belong")
    await expect(
      applyMcposCatalogProjection(projection({ currencyCode: "USD" }), context, store)
    ).rejects.toThrow("not supported")
    await expect(
      applyMcposCatalogProjection(
        projection({ storeId: "store_b", channelId: "channel_b", externalVersion: 1 }),
        context,
        store
      )
    ).resolves.toBe("applied")
  })

  it("receives, stores, and reconciles a tax decision snapshot", async () => {
    const store = new TaxStore()
    const snapshot: McposTaxDecisionSnapshot = {
      taxDecisionId: "tax_decision_1",
      taxVersion: 3,
      storeId: "store_a",
      channelId: "channel_a",
      currencyCode: "jpy",
      validFrom: "2026-01-01T00:00:00.000Z",
      validUntil: "2027-01-01T00:00:00.000Z",
      lines: [{ lineId: "line_1", taxAmount: 100 }],
    }
    const orderContext = {
      storeId: "store_a",
      channelId: "channel_a",
      currencyCode: "JPY",
      at: new Date("2026-06-01T00:00:00.000Z"),
    }
    await saveMcposTaxDecisionSnapshot(snapshot, orderContext, store)
    await expect(
      reconcileMcposTaxDecisionSnapshot("tax_decision_1", orderContext, store)
    ).resolves.toEqual(snapshot)
  })

  it("rejects tax snapshots with missing, mismatched, or invalid fields", async () => {
    const store = new TaxStore()
    const base: McposTaxDecisionSnapshot = {
      taxDecisionId: "tax_decision_1",
      taxVersion: 1,
      storeId: "store_a",
      channelId: "channel_a",
      currencyCode: "jpy",
      validFrom: "2026-01-01T00:00:00.000Z",
      validUntil: "2027-01-01T00:00:00.000Z",
      lines: [{ lineId: "line_1", taxAmount: 100 }],
    }
    const orderContext = {
      storeId: "store_a",
      channelId: "channel_a",
      currencyCode: "JPY",
      at: new Date("2026-06-01T00:00:00.000Z"),
    }
    await expect(
      saveMcposTaxDecisionSnapshot(
        { ...base, storeId: "store_b" },
        orderContext,
        store
      )
    ).rejects.toThrow("does not match")
    await expect(
      saveMcposTaxDecisionSnapshot({ ...base, lines: [] }, orderContext, store)
    ).rejects.toThrow("at least one")
    await expect(
      reconcileMcposTaxDecisionSnapshot("missing", orderContext, store)
    ).rejects.toThrow("was not received")
  })
})
