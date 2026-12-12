import { MachineProvider } from "./Machine.ts";

export * from "./Machine.ts";
export * from "./Services.ts";

/** Registers the Nix providers on a stack. */
export const providers = () => MachineProvider();
