import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import {
  ContainerRegistrationKeys,
  Modules,
  ProductStatus,
} from "@medusajs/utils"
import {
  mcposTestTransportState,
  resetMcposTestTransport,
} from "../../../src/utils/providers/mcpos-ec-test-transport"
import {
  createAdminUser,
  generatePublishableKey,
  generateStoreHeaders,
} from "../../../../helpers/create-admin-user"

jest.setTimeout(100000)

const env = {}
const adminHeaders = { headers: { "x-medusa-access-token": "test_token" } }
const providerId = "pp_mcpos-ec_mcpos"
const SECRET_TOKEN = "tok_live_SECRET_9f8e7d"
const SECRET_PAN = "4242424242424242"

const callsOf = (operation: string) =>
  mcposTestTransportState().calls.filter((call) => call.operation === operation)

medusaIntegrationTestRunner({
  env,
  testSuite: ({ dbConnection, getContainer, api }) => {
    let appContainer
    let storeHeaders
    let cart

    beforeAll(async () => {
      appContainer = getContainer()
    })

    beforeEach(async () => {
      resetMcposTestTransport()
      await createAdminUser(dbConnection, adminHeaders, appContainer)

      const publishableKey = await generatePublishableKey(appContainer)
      storeHeaders = generateStoreHeaders({ publishableKey })

      const region = (
        await api.post(
          "/admin/regions",
          {
            payment_providers: [providerId],
            name: "MCPOS Region",
            currency_code: "jpy",
            countries: ["jp"],
            automatic_taxes: false,
          },
          adminHeaders
        )
      ).data.region

      const salesChannel = (
        await api.post(
          "/admin/sales-channels",
          { name: "EC", is_disabled: false },
          adminHeaders
        )
      ).data.sales_channel

      const shippingProfile = (
        await api.post(
          "/admin/shipping-profiles",
          { name: "Default", type: "default" },
          adminHeaders
        )
      ).data.shipping_profile

      const product = (
        await api.post(
          "/admin/products",
          {
            title: "Test Product",
            status: ProductStatus.PUBLISHED,
            options: [{ title: "Size", values: ["S"] }],
            variants: [
              {
                title: "Test Variant",
                sku: "MCPOS-VARIANT",
                prices: [{ currency_code: "jpy", amount: 1500 }],
                options: { Size: "S" },
                manage_inventory: false,
              },
            ],
            sales_channels: [{ id: salesChannel.id }],
            shipping_profile_id: shippingProfile.id,
          },
          adminHeaders
        )
      ).data.product

      const stockLocation = (
        await api.post(
          "/admin/stock-locations",
          { name: "EC location" },
          adminHeaders
        )
      ).data.stock_location

      await api.post(
        `/admin/stock-locations/${stockLocation.id}/sales-channels`,
        { add: [salesChannel.id] },
        adminHeaders
      )

      const fulfillmentSets = (
        await api.post(
          `/admin/stock-locations/${stockLocation.id}/fulfillment-sets?fields=*fulfillment_sets`,
          { name: "EC Set", type: "test-type" },
          adminHeaders
        )
      ).data.stock_location.fulfillment_sets

      const fulfillmentSet = (
        await api.post(
          `/admin/fulfillment-sets/${fulfillmentSets[0].id}/service-zones`,
          {
            name: "JP",
            geo_zones: [{ type: "country", country_code: "jp" }],
          },
          adminHeaders
        )
      ).data.fulfillment_set

      await api.post(
        `/admin/stock-locations/${stockLocation.id}/fulfillment-providers`,
        { add: ["manual_test-provider"] },
        adminHeaders
      )

      const shippingOption = (
        await api.post(
          "/admin/shipping-options",
          {
            name: "Standard",
            service_zone_id: fulfillmentSet.service_zones[0].id,
            shipping_profile_id: shippingProfile.id,
            provider_id: "manual_test-provider",
            price_type: "flat",
            type: { label: "Std", description: "Std", code: "std" },
            prices: [{ currency_code: "jpy", amount: 500 }],
            rules: [],
          },
          adminHeaders
        )
      ).data.shipping_option

      cart = (
        await api.post(
          "/store/carts",
          {
            currency_code: "jpy",
            sales_channel_id: salesChannel.id,
            region_id: region.id,
            email: "ec@example.com",
            shipping_address: {
              address_1: "1-1",
              city: "Tokyo",
              country_code: "jp",
              postal_code: "100-0001",
            },
            items: [{ variant_id: product.variants[0].id, quantity: 1 }],
          },
          storeHeaders
        )
      ).data.cart

      await api.post(
        `/store/carts/${cart.id}/shipping-methods`,
        { option_id: shippingOption.id },
        storeHeaders
      )
    })

    const createSession = async (data?: Record<string, unknown>) => {
      const paymentCollection = (
        await api.post(
          "/store/payment-collections",
          { cart_id: cart.id },
          storeHeaders
        )
      ).data.payment_collection

      const response = await api
        .post(
          `/store/payment-collections/${paymentCollection.id}/payment-sessions`,
          { provider_id: providerId, ...(data ? { data } : {}) },
          storeHeaders
        )
        .catch((e) => e.response)

      return { paymentCollection, response }
    }

    const complete = () =>
      api
        .post(`/store/carts/${cart.id}/complete`, {}, storeHeaders)
        .catch((e) => e.response)

    const countOrdersForCart = async () => {
      const query = appContainer.resolve(ContainerRegistrationKeys.QUERY)
      const { data } = await query.graph({
        entity: "order_cart",
        fields: ["order_id"],
        filters: { cart_id: cart.id },
      })
      const rows = await dbConnection.raw(
        `select count(*)::int as count from "order" where deleted_at is null`
      )
      return { links: data.length, orders: rows.rows[0].count }
    }

    const sessionRow = async (collectionId: string) => {
      const paymentModule = appContainer.resolve(Modules.PAYMENT)
      const [session] = await paymentModule.listPaymentSessions(
        { payment_collection_id: collectionId },
        { relations: ["payment"] }
      )
      return session
    }

    describe("order gate in completeCartWorkflow", () => {
      it.each(["unknown", "pending"])(
        "does not create an order when MCPOS returns %s, and retries with the same authorize key",
        async (status) => {
          resetMcposTestTransport({ authorize: status as "unknown" })
          const { paymentCollection, response } = await createSession()
          expect(response.status).toBe(200)

          const first = await complete()
          expect(first.data.type).not.toBe("order")
          expect(await countOrdersForCart()).toEqual({ links: 0, orders: 0 })

          const session = await sessionRow(paymentCollection.id)
          // Never pending_authorization: completeCartWorkflow would create an unpaid order for it.
          expect(session.status).toBe("requires_more")
          expect(session.payment).toBeFalsy()
          expect(session.data).toEqual(
            expect.objectContaining({
              status,
              reconciliation: "awaiting_reconciliation",
            })
          )

          // MCPOS later confirms the capture: the retry reuses the operation key and completes.
          mcposTestTransportState().script.authorize = "captured"
          const second = await complete()
          expect(second.data.type).toBe("order")
          expect(await countOrdersForCart()).toEqual({ links: 1, orders: 1 })

          const keys = callsOf("authorize").map((c) => c.input.idempotencyKey)
          expect(keys).toEqual([
            `medusa:ec:authorize:${session.id}`,
            `medusa:ec:authorize:${session.id}`,
          ])

          const order = (
            await api.get(
              `/admin/orders/${second.data.order.id}?fields=+payment_status`,
              adminHeaders
            )
          ).data.order
          expect(order.payment_status).toBe("captured")
        }
      )

      it("voids an authorized-only result with the cancel key and creates no order", async () => {
        resetMcposTestTransport({ authorize: "authorized" })
        const { paymentCollection } = await createSession()

        const result = await complete()
        expect(result.data.type).not.toBe("order")
        expect(await countOrdersForCart()).toEqual({ links: 0, orders: 0 })

        const session = await sessionRow(paymentCollection.id)
        const mcposPaymentId = session.data.payment_id
        expect(callsOf("cancel")).toEqual([
          {
            operation: "cancel",
            input: {
              paymentId: mcposPaymentId,
              scope: {
                storeId: "store_test",
                channel: "ec",
                transactionId: mcposPaymentId,
                currency: "JPY",
              },
              idempotencyKey: `medusa:ec:cancel:${mcposPaymentId}`,
            },
          },
        ])
        expect(session.status).toBe("error")
        expect(session.payment).toBeFalsy()
      })

      it("creates an order only for an MCPOS-confirmed capture", async () => {
        const { paymentCollection } = await createSession()
        const result = await complete()

        expect(result.data.type).toBe("order")
        const session = await sessionRow(paymentCollection.id)
        expect(session.status).toBe("authorized")
        expect(session.payment.captured_at).toBeTruthy()
        // Already captured by MCPOS: the Payment Module must not capture again.
        expect(callsOf("capture")).toHaveLength(0)
      })
    })

    describe("card and token data", () => {
      it("refuses client payment data before any persistence and never calls the transport", async () => {
        const paymentModule = appContainer.resolve(Modules.PAYMENT)
        const sessionService = (paymentModule as any).paymentSessionService_
        const createSpy = jest.spyOn(sessionService, "create")

        try {
          for (const data of [
            { payment_token: SECRET_TOKEN, card: { number: SECRET_PAN } },
            { anything: "x" },
          ]) {
            const { paymentCollection, response } = await createSession(data)

            expect(response.status).toBe(400)
            expect(JSON.stringify(response.data)).not.toContain(SECRET_TOKEN)
            expect(JSON.stringify(response.data)).not.toContain(SECRET_PAN)

            // Rejected by the route middleware: the Payment Module never inserted a row, not even
            // a transient one that a WAL or replica could have captured.
            expect(createSpy).not.toHaveBeenCalled()
            const rows = await dbConnection.raw(
              `select count(*)::int as count from payment_session where payment_collection_id = ?`,
              [paymentCollection.id]
            )
            expect(rows.rows[0].count).toBe(0)
            expect(await sessionRow(paymentCollection.id)).toBeUndefined()
          }

          expect(mcposTestTransportState().calls).toEqual([])
        } finally {
          createSpy.mockRestore()
        }
      })

      it("keeps session data limited to opaque public fields", async () => {
        const { paymentCollection } = await createSession()
        await complete()

        const cartResponse = (
          await api.get(
            `/store/carts/${cart.id}?fields=*payment_collection.payment_sessions`,
            storeHeaders
          )
        ).data.cart
        const sessions = cartResponse.payment_collection?.payment_sessions ?? []
        for (const session of sessions) {
          expect(Object.keys(session.data ?? {}).sort()).toEqual(
            [
              "amount_minor",
              "currency",
              "payment_id",
              "reconciliation",
              "status",
            ].sort()
          )
        }

        const rows = await dbConnection.raw(
          `select data from payment_session where payment_collection_id = ?`,
          [paymentCollection.id]
        )
        for (const row of rows.rows) {
          expect(Object.keys(row.data).sort()).toEqual(
            [
              "amount_minor",
              "currency",
              "payment_id",
              "reconciliation",
              "status",
            ].sort()
          )
        }
      })
    })

    describe("compensation", () => {
      it("cancels with a valid cancel key when the Payment Module fails to record a captured payment", async () => {
        const paymentModule = appContainer.resolve(Modules.PAYMENT)
        const paymentService = (paymentModule as any).paymentService_
        const spy = jest
          .spyOn(paymentService, "create")
          .mockRejectedValueOnce(new Error("simulated DB failure"))

        try {
          const { paymentCollection } = await createSession()
          const result = await complete()

          expect(result.data.type).not.toBe("order")
          expect(await countOrdersForCart()).toEqual({ links: 0, orders: 0 })

          const session = await sessionRow(paymentCollection.id)
          const mcposPaymentId = session.data.payment_id
          // The Payment Module passes `idempotency_key: undefined` here; the provider derives the key.
          expect(callsOf("cancel").map((c) => c.input.idempotencyKey)).toEqual([
            `medusa:ec:cancel:${mcposPaymentId}`,
          ])
        } finally {
          spy.mockRestore()
        }
      })

      it("cancels the captured payment when cart completion fails after authorization", async () => {
        const orderModule = appContainer.resolve(Modules.ORDER)
        const spy = jest
          .spyOn(orderModule, "addOrderTransactions")
          .mockRejectedValueOnce(new Error("simulated failure after payment"))

        try {
          const { paymentCollection } = await createSession()
          const result = await complete()

          expect(result.status).toBeGreaterThanOrEqual(400)
          expect(await countOrdersForCart()).toEqual({ links: 0, orders: 0 })

          expect(callsOf("authorize")).toHaveLength(1)
          const mcposPaymentId = callsOf("authorize")[0].input.paymentId
          // Known gap in Medusa core, and one reason this provider stays unconnected: after the refund
          // compensation fails, refundPaymentsStep only logs, and the recreate step deletes the local
          // session and payment. The MCPOS payment id survives only in the provider's cancel call.
          const rows = await dbConnection.raw(
            `select id from payment_session where payment_collection_id = ?`,
            [paymentCollection.id]
          )
          expect(rows.rows).toEqual([])
          expect(callsOf("cancel").map((c) => c.input.idempotencyKey)).toEqual([
            `medusa:ec:cancel:${mcposPaymentId}`,
          ])
          // The refund compensation is refused before any transport call (#265: no ordinary MCPOS refund).
          expect(
            mcposTestTransportState().calls.map((c) => c.operation)
          ).toEqual(["initiate", "authorize", "cancel"])
        } finally {
          spy.mockRestore()
        }
      })
    })
  },
})
