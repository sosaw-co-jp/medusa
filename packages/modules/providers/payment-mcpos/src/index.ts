import { ModuleProvider, Modules } from "@medusajs/framework/utils"
import { McposProviderService } from "./services"

export * from "./types"

export default ModuleProvider(Modules.PAYMENT, {
  services: [McposProviderService],
})
