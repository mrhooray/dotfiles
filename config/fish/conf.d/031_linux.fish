if test (uname) != Linux
    return
end

set -gx XDG_RUNTIME_DIR /run/user/(id -u)

if test -x /home/linuxbrew/.linuxbrew/bin/brew
    eval (/home/linuxbrew/.linuxbrew/bin/brew shellenv fish)
else if type -q brew
    eval (brew shellenv fish)
end
