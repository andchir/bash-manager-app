# Launched with bash -c. The first three lines of stdin belong to this
# bootstrap, never to the script. Do not export, trace or evaluate them.
set +avx
unset bm_host bm_login bm_password
IFS= read -r bm_host && IFS= read -r bm_login && IFS= read -r bm_password || exit 1
[[ -n $bm_login && -n $bm_password && $bm_host =~ ^[][a-z0-9._:-]+$ ]] || exit 1
bm_mode=$1
bm_ttl=$2
shift 2

bm_dir=$(mktemp -d /tmp/bm-git.XXXXXXXXXXXX) || exit 1
bm_socket=$bm_dir/socket
bm_cleanup() {
    git credential-cache --socket="$bm_socket" exit </dev/null
    rmdir -- "$bm_dir"
}
trap bm_cleanup EXIT
# A pipe, not a here-document: long passwords must not spill to a file.
builtin printf 'protocol=https\nhost=%s\nusername=%s\npassword=%s\n\n' \
    "$bm_host" "$bm_login" "$bm_password" |
    git credential-cache --socket="$bm_socket" --timeout="$bm_ttl" store || exit 1
unset bm_login bm_password

# Answer only "get". In particular, never persist a credential supplied by
# a different remote, and never let a missing host match a cache entry.
bm_helper='!f() {
    [ "$1" = get ] || return 0
    protocol= host= user=
    while IFS= read -r line && [ -n "$line" ]; do
        case "$line" in
            protocol=*) protocol=${line#*=} ;;
            host=*) host=${line#*=} ;;
            username=*) user=$line ;;
        esac
    done
    host=$(printf "%s" "$host" | LC_ALL=C tr A-Z a-z)
    host=${host%:443}
    if [ "$protocol" != https ] || [ "$host" != "'$bm_host'" ]; then
        echo quit=true
        return
    fi
    printf "protocol=https\nhost=%s\n%s\n\n" "$host" "$user" |
        git credential-cache --socket="'$bm_socket'" get
}; f'

# sudo clears Git's environment. Use a short-lived, separate cache belonging
# to the target user. Only a non-secret socket path is passed in Git options.
sudo() {
    local -a opts=()
    while (( $# )); do
        case "$1" in
            -u|-g|--user|--group) (( $# >= 2 )) || break; opts+=("$1" "$2"); shift 2 ;;
            -n|-H|-E|--non-interactive|--set-home|-u?*|--user=*|--group=*) opts+=("$1"); shift ;;
            --) opts+=("$1"); shift; break ;;
            *) break ;;
        esac
    done
    case "${1-}" in
        git|/usr/bin/git|/bin/git) ;;
        *) command sudo "${opts[@]}" "$@"; return ;;
    esac

    local dir socket helper status=0
    # exec keeps the script as sudo's parent (sudo timestamp without a TTY).
    dir=$(exec sudo "${opts[@]}" mktemp -d /tmp/bm-git.XXXXXXXXXXXX </dev/null) || return 1
    [[ $dir =~ ^/tmp/bm-git\.[a-zA-Z0-9]{12}$ ]] || return 1
    socket=$dir/socket
    helper=${GIT_CONFIG_VALUE_1/"$BM_GIT_SOCKET"/"$socket"}
    {
        builtin printf 'protocol=https\nhost=%s\n' "$BM_GIT_HOST"
        builtin printf 'protocol=https\nhost=%s\n\n' "$BM_GIT_HOST" |
            git credential-cache --socket="$BM_GIT_SOCKET" get
    } | command sudo "${opts[@]}" "$1" credential-cache --socket="$socket" --timeout="$BM_GIT_TTL" store || status=$?
    if (( status == 0 )); then
        command sudo "${opts[@]}" "$1" -c credential.helper= -c "credential.helper=$helper" \
            -c http.followRedirects=false -c http.sslVerify=true "${@:2}" || status=$?
    fi
    command sudo "${opts[@]}" "$1" credential-cache --socket="$socket" exit </dev/null || return 1
    command sudo "${opts[@]}" rmdir -- "$dir" </dev/null || return 1
    return "$status"
}

export BM_GIT_HOST="$bm_host" BM_GIT_SOCKET="$bm_socket" BM_GIT_TTL="$bm_ttl"
export -f sudo
export GIT_TERMINAL_PROMPT=0 GIT_CONFIG_COUNT=4
export GIT_CONFIG_KEY_0=credential.helper GIT_CONFIG_VALUE_0=''
export GIT_CONFIG_KEY_1=credential.helper GIT_CONFIG_VALUE_1="$bm_helper"
export GIT_CONFIG_KEY_2=http.followRedirects GIT_CONFIG_VALUE_2=false
export GIT_CONFIG_KEY_3=http.sslVerify GIT_CONFIG_VALUE_3=true

# Keep the original PID for sudo and leave the script's EXIT trap alone.
# EOF on the private pipe also covers an interrupted script.
exec {bm_fd}> >(cat >/dev/null; bm_cleanup)
trap - EXIT
if [[ $bm_mode == remote ]]; then
    exec bash -s -- "$@"
else
    exec bash "$@"
fi
