// nixfiles modules/apps/chrome.nix (Home Manager half), in TypeScript.
import { homeModule, pkgs, toJSON } from "../../src/nix.ts";

export const chrome = homeModule("chrome", {
  home: { packages: [pkgs["google-chrome"]] },
  xdg: {
    mimeApps: { enable: true, defaultApplications: { "application/pdf": ["google-chrome.desktop"] } },
    // Register spotify:// protocol handler so Chrome allows external app launches
    configFile: {
      "google-chrome/policies/managed/spotify-protocol.json": {
        text: toJSON({
          AutoLaunchProtocolsFromOrigins: [
            { protocol: "spotify", allowed_origins: ["https://open.spotify.com", "https://spotify.link"] },
          ],
          ExternalProtocolDialogShowAlwaysOpenCheckbox: true,
        }),
      },
    },
  },
});
