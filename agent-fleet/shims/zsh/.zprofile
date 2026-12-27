if [[ -n ${_fleet_worker_path-} ]]; then
  export PATH="$_fleet_worker_path"
  unset _fleet_worker_path
fi
