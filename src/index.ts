import * as Layer from "effect/Layer";
import { HomeProvider } from "./Home.ts";
import { MachineProvider } from "./Machine.ts";

export { Home, type HomeAttributes, type HomeProps, HomeResource } from "./Home.ts";
export * from "./Machine.ts";
export * from "./modules.ts";
export * from "./Services.ts";
export type { SshTarget, System } from "./target.ts";

/** Registers the Nix providers (machines and homes) on a stack. */
export const providers = () => Layer.mergeAll(MachineProvider(), HomeProvider());
