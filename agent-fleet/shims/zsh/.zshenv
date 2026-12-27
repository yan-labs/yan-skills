# Keep the dispatcher's toolchain and cache settings. Never source user profiles.
if [[ -d "$HOME/bin/wt-shims" && ":$PATH:" != *":$HOME/bin/wt-shims:"* ]]; then
  export PATH="$HOME/bin/wt-shims:$PATH"
fi
# macOS /etc/zprofile runs path_helper after this file and reorders shims.
if [[ -o login ]]; then
  typeset -g _fleet_worker_path="$PATH"
fi
