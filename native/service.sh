#!/bin/sh
# Run from the repository root, in the logged-in user's GUI session.
set -eu
umask 077

label=com.k4ush.neuralyzer
root=$(pwd -P)
local_dir=$root/.local
plist=$local_dir/$label.plist
login_link=$HOME/Library/LaunchAgents/$label.plist
domain=gui/$(id -u)
service=$domain/$label
device=${PF_DEVICE:-cpu}
login=${LOGIN:-0}

die() { echo "service: $*" >&2; exit 1; }

[ "$#" -eq 1 ] || die "usage: sh native/service.sh start|stop|status"
case $1 in start|stop|status) ;; *) die "usage: sh native/service.sh start|stop|status" ;; esac
case $device in cpu|gpu) ;; *) die "PF_DEVICE must be cpu or gpu" ;; esac
case $login in 0|1) ;; *) die "LOGIN must be 0 or 1" ;; esac
[ -f "$root/native/service.sh" ] || die "run from the repository root"
[ ! -L "$local_dir" ] || die ".local must not be a symlink"

# Check the domain separately so an unavailable GUI session is not reported as stopped.
launchctl print "$domain" >/dev/null 2>&1 || die "GUI launchd domain unavailable: $domain"
job=$(launchctl print "$service" 2>/dev/null | sed -nE '/^[[:space:]]+(path|state|last exit code|last terminating signal) = /p')
if [ -n "$job" ]; then
    job_path=$(printf '%s\n' "$job" | sed -n 's/^[[:space:]]*path = //p')
    if [ "$job_path" != "$plist" ]; then
        [ "$job_path" = "$login_link" ] && [ -L "$login_link" ] &&
            [ "$(readlink "$login_link")" = "$plist" ] ||
            die "label is owned by another job: $job_path"
    fi
fi

case $1 in
    status)
        if [ -z "$job" ]; then
            echo stopped
        elif printf '%s\n' "$job" | grep -Eq '^[[:space:]]*state = running[[:space:]]*$'; then
            echo running
            if curl -q --noproxy '*' --max-time 10 -fsS http://127.0.0.1:8787/health >/dev/null; then
                echo "health: ok"
            else
                echo "health: unavailable" >&2
                exit 1
            fi
        elif printf '%s\n' "$job" | grep -Eq 'last exit code = [1-9]|last terminating signal = |state = throttled'; then
            die "worker failed; launchd will retry on demand"
        else
            echo waiting
        fi
        ;;
    stop)
        if [ -n "$job" ]; then
            launchctl bootout "$service" || die "could not stop service"
        fi
        if [ -L "$login_link" ] && [ "$(readlink "$login_link")" = "$plist" ]; then
            rm "$login_link"
        fi
        echo stopped
        ;;
    start)
        [ -x "$local_dir/detect" ] || die "missing executable: $local_dir/detect"
        [ -f "$local_dir/privacy-filter-nemotron-q8.gguf" ] || die "missing model in .local"
        if [ "$login" = 1 ] && { [ -e "$login_link" ] || [ -L "$login_link" ]; }; then
            [ -L "$login_link" ] && [ "$(readlink "$login_link")" = "$plist" ] ||
                die "login agent path already belongs to another file"
        fi
        mkdir -p "$local_dir"
        tmp=$(mktemp -d "$local_dir/.service.XXXXXXXX")
        trap 'rm -f "$tmp/cpu.plist" "$tmp/gpu.plist"; rmdir "$tmp"' EXIT
        trap 'exit 1' HUP INT TERM
        make_plist() {
            file=$1
            pf_device=$2
            plutil -create xml1 "$file"
            plutil -insert Label -string "$label" "$file"
            plutil -insert ProgramArguments -array "$file"
            plutil -insert ProgramArguments.0 -string "$local_dir/detect" "$file"
            plutil -insert ProgramArguments.1 -string "$local_dir/privacy-filter-nemotron-q8.gguf" "$file"
            plutil -insert EnvironmentVariables -dictionary "$file"
            plutil -insert EnvironmentVariables.NEURALYZER_SERVE -string 1 "$file"
            plutil -insert EnvironmentVariables.NEURALYZER_LAUNCHD -string 1 "$file"
            plutil -insert EnvironmentVariables.PF_DEVICE -string "$pf_device" "$file"
            plutil -insert Sockets -dictionary "$file"
            plutil -insert Sockets.HTTP -dictionary "$file"
            plutil -insert Sockets.HTTP.SockFamily -string IPv4 "$file"
            plutil -insert Sockets.HTTP.SockNodeName -string 127.0.0.1 "$file"
            plutil -insert Sockets.HTTP.SockServiceName -string 8787 "$file"
        }
        make_plist "$tmp/cpu.plist" cpu
        make_plist "$tmp/gpu.plist" gpu
        if [ -e "$plist" ] || [ -L "$plist" ]; then
            [ ! -L "$plist" ] && [ -f "$plist" ] &&
                { cmp -s "$plist" "$tmp/cpu.plist" || cmp -s "$plist" "$tmp/gpu.plist"; } ||
                die "refusing to overwrite unrecognized plist: $plist"
            if [ -n "$job" ] && ! cmp -s "$plist" "$tmp/$device.plist"; then
                die "stop the service before changing PF_DEVICE"
            fi
        elif [ -n "$job" ]; then
            die "loaded job's plist is missing"
        fi
        if [ -z "$job" ]; then
            mv "$tmp/$device.plist" "$plist"
            launchctl bootstrap "$domain" "$plist" || die "could not start service"
        fi
        if [ "$login" = 1 ] && [ ! -L "$login_link" ]; then
            mkdir -p "$HOME/Library/LaunchAgents"
            ln -s "$plist" "$login_link"
        fi
        echo "service loaded"
        ;;
esac
