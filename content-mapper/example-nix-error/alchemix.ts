// Minimal stand-in for an alchemix "NixOS service" resource.
export interface NixModule<Options> {
  readonly kind: "nixos-module";
  readonly fileName: string;
  readonly __options?: Options;
}

/** Enable a NixOS module on a host with options typed from the module's own declarations. */
export function nixService<O>(module: NixModule<O>, options: NoInfer<O>): { module: string; options: O } {
  return { module: module.fileName, options };
}
