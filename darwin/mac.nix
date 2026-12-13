# Base nix-darwin configuration of the Mac the local stack deploys to (the
# macOS CI runner). It plays the role of "the Mac before Alchemy touched it".
{
  _class = "darwin";

  system.stateVersion = 6;
  # Nix itself is installed and managed outside nix-darwin (the Nix installer).
  nix.enable = false;
  # Leave the runner's shell files in /etc alone.
  programs.zsh.enable = false;
  programs.bash.enable = false;
}
