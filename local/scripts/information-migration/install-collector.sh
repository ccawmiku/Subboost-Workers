#!/bin/sh
set -eu
umask 077

workdir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
collector_dir=/usr/local/lib/vless-traffic-sub
legacy="$collector_dir/collector.py"
settings=/etc/vless-traffic-sub/subboost-information.json
dropin_dir=/etc/systemd/system/vless-traffic-push.service.d
dropin="$dropin_dir/60-subboost-information.conf"
expected='[Service]
ExecStart=
ExecStart=/usr/bin/python3 -B /usr/local/lib/vless-traffic-sub/subboost_push.py'

die() {
  printf '%s\n' "$1" >&2
  exit 1
}

copy_atomic() {
  copy_tmp=$(mktemp "$2.new.XXXXXX")
  if ! install -m "$3" "$1" "$copy_tmp" || ! mv -f -- "$copy_tmp" "$2"; then
    rm -f -- "$copy_tmp"
    die 'Unable to install collector file.'
  fi
}

action=${1:-}
case "$action" in
  --dry-run|--install)
    [ "$#" -eq 2 ] || die 'Usage: install-collector.sh --dry-run|--install SETTINGS_JSON'
    [ "$(id -u)" -eq 0 ] || die 'Run as root to read the protected legacy state.'
    [ -f "$legacy" ] || die 'Legacy collector is missing.'
    [ "$(sha256sum "$legacy" | cut -d' ' -f1)" =       8045954b71b692a517634ad4aea226edcb232bdf0baf817e7b69207f8cc1ffed ] ||       die 'Unexpected original collector version. Leave the installed collector unchanged.'
    systemctl show -p ExecStart --value vless-traffic-push.service |       grep -Eq ' /usr/local/lib/vless-traffic-sub/(collector.py push|subboost_push.py)' ||       die 'Unexpected vless-traffic-push.service ExecStart.'
    [ ! -e "$dropin" ] || [ "$(cat "$dropin")" = "$expected" ] ||       die 'The intended drop-in path contains a different configuration.'
    /usr/bin/python3 -B "$workdir/subboost_push.py" --check "$2" "$legacy"
    if [ "$action" = --dry-run ]; then
      printf '%s\n' 'Existing collector state and proposed settings verified.'
      exit 0
    fi

    # Only the push service is redirected. The original sampler, config,
    # checkpoint and timer units stay installed and running.
    install -d -m 0755 "$dropin_dir"
    copy_atomic "$workdir/subboost_transport.py" "$collector_dir/subboost_transport.py" 0644
    copy_atomic "$workdir/subboost_push.py" "$collector_dir/subboost_push.py" 0644
    copy_atomic "$2" "$settings" 0600
    dropin_tmp=$(mktemp "$dropin_dir/.subboost-information.XXXXXX")
    trap 'rm -f -- "$dropin_tmp"' EXIT
    printf '%s\n' "$expected" > "$dropin_tmp"
    chmod 0644 "$dropin_tmp"
    mv -f -- "$dropin_tmp" "$dropin"
    systemctl daemon-reload
    printf '%s\n' 'Collector push override installed. Existing timers were kept.'
    ;;
  --rollback)
    [ "$#" -eq 1 ] || die 'Usage: install-collector.sh --rollback'
    [ "$(id -u)" -eq 0 ] || die 'Run as root to restore the original push unit.'
    if [ -e "$dropin" ]; then
      [ "$(cat "$dropin")" = "$expected" ] || die 'The drop-in contains a different configuration.'
      rm -- "$dropin"
    fi
    systemctl daemon-reload
    printf '%s\n' 'The original push unit configuration is active.'
    ;;
  *) die 'Usage: install-collector.sh --dry-run|--install SETTINGS_JSON, or --rollback' ;;
esac
