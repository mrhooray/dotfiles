if test (uname) != Darwin
    return
end

set -gx XDG_RUNTIME_DIR (getconf DARWIN_USER_TEMP_DIR)

set -gx HOMEBREW_CASK_OPTS --appdir=/Applications

if test -x /opt/homebrew/bin/brew
    eval (/opt/homebrew/bin/brew shellenv fish)
else if type -q brew
    eval (brew shellenv fish)
end
