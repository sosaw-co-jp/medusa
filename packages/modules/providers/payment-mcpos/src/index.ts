import { ModuleProvider, Modules } from "@medusajs/framework/utils"
import { McposProviderService } from "./services"

export default ModuleProvider(Modules.PAYMENT, {
  services: [McposProviderService],
})
