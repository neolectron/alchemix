/**
 * Custom packages written in TypeScript: no default.nix, typed attributes,
 * dependencies picked from the typed nixpkgs set.
 */
import { mkDerivation, nix, pkgs, textFile, writeShellApplication } from "../src/index.ts";

/** A C program compiled by stdenv: proves real builds, not just wrappers. */
export const greet = mkDerivation({
  pname: "greet",
  version: "1.0.0",
  src: textFile("greet.c", '#include <stdio.h>\nint main(void) { puts("hello from a TypeScript derivation"); return 0; }\n'),
  dontUnpack: true,
  buildPhase: nix`$CC -O2 -o greet $src`,
  installPhase: "install -Dm755 greet $out/bin/greet",
  meta: { description: "Greets, from a derivation written in TypeScript", mainProgram: "greet" },
});

/** A shell tool whose dependencies are typed nixpkgs packages. */
export const lsTree = writeShellApplication({
  name: "ls-tree",
  runtimeInputs: [pkgs.eza],
  // Explicit path: without one, eza reads paths from a non-terminal stdin.
  text: 'exec eza --tree --level "${1:-2}" "${2:-.}"',
});
