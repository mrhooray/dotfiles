if type -q mise
    set -gx MISE_FISH_AUTO_ACTIVATE 0
    mise activate fish | source
end

status is-interactive; or return

if type -q atuin
    atuin init fish | source
end

if type -q starship
    starship init fish | source
end

if type -q zoxide
    zoxide init fish | source
end
