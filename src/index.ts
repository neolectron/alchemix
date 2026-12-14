import * as Layer from "effect/Layer";
import { HomeProvider } from "./Home.ts";
import { MachineProvider } from "./Machine.ts";

export { Home, type HomeAttributes, type HomeProps, HomeResource, homeDrvPath } from "./Home.ts";
export * from "./Machine.ts";
export * from "./modules.ts";
export * from "./Services.ts";
export {
  flakes,
  module,
  type ModuleArgs,
  flakeInput,
  flakeConfiguration,
  type FlakeConfiguration,
  flakeModules,
  homeModule,
  nixosModule,
  override,
  toJSON,
  type FlakeInput,
  type FlakeModule,
  getExe,
  member,
  mkAfter,
  mkBefore,
  mkDefault,
  mkForce,
  mkMerge,
  mkOrder,
  mkDerivation,
  nix,
  textFile,
  writeShellApplication,
  type DerivationAttrs,
  type Package,
  pkg,
  pkgs,
  raw,
} from "./nix.ts";
export type { HomeConfig } from "../generated/home.ts";
export type { DarwinOptions, HomeOptions, NixosOptions } from "./nix.ts";
export type { NixosConfig } from "../generated/nixos.ts";
export type { DarwinConfig } from "../generated/darwin.ts";
export type { PackageName, Pkgs } from "../generated/packages.ts";
export type { SshTarget, System } from "./target.ts";

/** Registers the Nix providers (machines and homes) on a stack. */
export const providers = () => Layer.mergeAll(MachineProvider(), HomeProvider());
