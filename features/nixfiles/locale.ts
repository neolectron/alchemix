// nixfiles modules/system/locale.nix (NixOS half), in TypeScript.
import { nix, nixosModule, pkgs } from "../../src/nix.ts";

const fr = "fr_FR.UTF-8";

export const locale = nixosModule("locale", {
  // Timezone & locale
  time: { timeZone: "Europe/Paris" },
  i18n: {
    defaultLocale: "en_US.UTF-8",
    extraLocaleSettings: {
      LC_ADDRESS: fr, LC_IDENTIFICATION: fr, LC_MEASUREMENT: fr, LC_MONETARY: fr, LC_NAME: fr,
      LC_NUMERIC: fr, LC_PAPER: fr, LC_TELEPHONE: fr, LC_TIME: fr,
    },
  },
  // Keyboard layout — qwerty-fr (QWERTY with French accents via AltGr)
  services: {
    xserver: {
      xkb: {
        layout: "us_qwerty-fr",
        variant: "qwerty-fr",
        extraLayouts: {
          "us_qwerty-fr": {
            description: "US QWERTY with French accents",
            languages: ["eng", "fra"],
            symbolsFile: nix`${pkgs["qwerty-fr"]}/share/X11/xkb/symbols/us_qwerty-fr`,
          },
        },
      },
    },
  },
});
