switch (uname)
    case Darwin
        set -gx XDG_RUNTIME_DIR (getconf DARWIN_USER_TEMP_DIR)
        set -gx HOMEBREW_CASK_OPTS --appdir=/Applications

        if test -x /opt/homebrew/bin/brew
            eval (/opt/homebrew/bin/brew shellenv fish)
        else if type -q brew
            eval (brew shellenv fish)
        end
    case Linux
        set -gx XDG_RUNTIME_DIR /run/user/(id -u)

        if test -x /home/linuxbrew/.linuxbrew/bin/brew
            eval (/home/linuxbrew/.linuxbrew/bin/brew shellenv fish)
        else if type -q brew
            eval (brew shellenv fish)
        end
end
