# Route interactive pi commands in this checkout to its bundled runtime.
typeset -g APOLLO_PI_PROJECT_DIR="${${(%):-%x}:A:h:h}"
function pi {
  if [[ "${PWD:A}" == "$APOLLO_PI_PROJECT_DIR" || "${PWD:A}" == "$APOLLO_PI_PROJECT_DIR/"* ]]; then
    "$APOLLO_PI_PROJECT_DIR/.pi/run-pi" "$@"
  else
    command pi "$@"
  fi
}
