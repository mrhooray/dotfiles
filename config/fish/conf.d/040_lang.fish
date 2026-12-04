# Go
set -gx GOPATH $XDG_DATA_HOME/go
fish_add_path -g $GOPATH/bin

# JS/TS
if type -q bun
    set -gx BUN_INSTALL $HOME/.bun
    fish_add_path -g $BUN_INSTALL/bin
end

# Python
set -gx PIPENV_VENV_IN_PROJECT 1
set -gx IPYTHONDIR $XDG_CONFIG_HOME/ipython
set -gx PYTHONSTARTUP $XDG_CONFIG_HOME/python/pythonrc
set -gx PYTHON_HISTORY $XDG_STATE_HOME/python/python_history

# Rust
set -gx CARGO_HOME $XDG_DATA_HOME/cargo
fish_add_path -g $CARGO_HOME/bin
