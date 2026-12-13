import {
  primaryKeys,
  requiredColumns,
} from "../mcpos-catalog-tax"

describe("MCPOS persistence schema fixture", () => {
  it("requires the durable inbox payload used by stale and replay writes", () => {
    expect(requiredColumns.mcpos_catalog_event_inbox.payload).toEqual({
      dataType: "jsonb",
      nullable: "NO",
    })
  })

  it("keeps the CAS and inbox uniqueness contract explicit", () => {
    expect(primaryKeys.mcpos_catalog_projection_state).toEqual(["scope_key"])
    expect(primaryKeys.mcpos_catalog_event_inbox).toEqual(["event_source", "event_id"])
    expect(primaryKeys.mcpos_tax_decision_snapshot).toEqual(["scope_key"])
    for (const columns of Object.values(requiredColumns)) {
      for (const definition of Object.values(columns)) {
        expect(definition.nullable).toBe("NO")
        expect(definition.dataType).toBeTruthy()
      }
    }
  })
})
