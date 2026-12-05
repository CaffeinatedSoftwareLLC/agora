#!/usr/bin/env bash
# Set a new password for a person's Agora account, from the machine Agora runs on.
#
#   bash install/reset-password.sh [--user NAME] [--password-file FILE] [--dir <install folder>]
#
# For someone who is locked out: they don't know the password and have no passkey for the address
# they are on (a passkey only works on the address it was added on). Someone who is still signed
# in changes it in Agora instead: Settings → Account & security → Password.
#
# --user NAME          the account's username or email. Without it: the instance admin, when
#                      there is exactly one.
# --password-file F    the new password, in a file (8 characters or more). Without it the script
#                      asks, hidden; Enter generates one and shows it once.
#
# It ends every session of that account. Passkeys, bots and everything else stay as they are.
# The password is hashed inside the api container and never reaches a command line or a log.
# On Windows run it inside the distro (wsl -d Agora), on a Mac: install/macos/agora-vm.sh reset-password.
set -euo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=lib/common.sh
. "$HERE/lib/common.sh"

SELF=$(cd "$HERE/.." && pwd)
DIR='' WHO='' PW_FILE=''
while [ $# -gt 0 ]; do
    case "$1" in
        --dir) DIR=${2:?--dir needs a folder}; shift ;;
        --user) WHO=${2:?--user needs a username or an email}; shift ;;
        --password-file) PW_FILE=${2:?--password-file needs a file}; shift ;;
        -h|--help) sed -n '2,17p' "$0"; exit 0 ;;
        *) echo "reset-password.sh: unknown option $1" >&2; exit 2 ;;
    esac
    shift
done
DIR=$(cd "${DIR:-$SELF}" && pwd)
ENV="$DIR/$ENV_FILE_NAME"
[ -f "$ENV" ] || die "no $ENV_FILE_NAME in $DIR"
[ -z "$PW_FILE" ] || [ -r "$PW_FILE" ] || die "can't read --password-file $PW_FILE"
pick_docker || die "Docker isn't reachable"

DB=$(env_get "$ENV" POSTGRES_DB); DB=${DB:-agora}
# One SQL script on stdin; values go in as psql variables, quoted by psql (:'name')
sql() { compose_in "$DIR" exec -T postgres psql -U accord -d "$DB" -At -v ON_ERROR_STOP=1 -q "$@" -f -; }

# ─── Which account ───
if [ -z "$WHO" ]; then
    admins=$(printf '%s\n' "SELECT username FROM users WHERE is_instance_admin AND NOT bot ORDER BY username;" | sql) \
        || die "could not read the accounts: is Agora running? (bash $DIR/install/doctor.sh)"
    n=$(printf '%s\n' "$admins" | sed '/^$/d' | wc -l | tr -d ' ')
    [ "$n" = 1 ] || die "this Agora has $n instance admins: say which account with --user NAME"
    WHO=$(printf '%s\n' "$admins" | sed '/^$/d')
fi
found=$(printf '%s\n' "SELECT username FROM users WHERE NOT bot AND (lower(username) = lower(:'who') OR lower(email) = lower(:'who')) ORDER BY (username = :'who') DESC, id;" | sql -v "who=$WHO") \
    || die "could not read the accounts: is Agora running? (bash $DIR/install/doctor.sh)"
n=$(printf '%s\n' "$found" | sed '/^$/d' | wc -l | tr -d ' ')
[ "$n" != 0 ] || die "no person's account is called $WHO (bots have no password)"
[ "$n" = 1 ] || die "$n accounts match $WHO: give the exact username"
NAME=$(printf '%s\n' "$found" | sed '/^$/d')

# ─── The new password ───
tmp=$(mktemp -d); chmod 700 "$tmp"
trap 'rm -rf "$tmp"' EXIT
GENERATED=0
if [ -n "$PW_FILE" ]; then
    tr -d '\r\n' < "$PW_FILE" > "$tmp/pw"
else
    [ -t 0 ] || die "no terminal for a hidden prompt; give the password in a file: --password-file FILE. Nothing was changed"
    say "New password for $NAME."
    typed='' again=''
    if ! read -r -s -p '  New password (Enter generates one): ' typed; then printf '\n'; die "cancelled; nothing was changed"; fi
    printf '\n'
    if [ -n "$typed" ]; then
        if ! read -r -s -p '  The same again: ' again; then printf '\n'; die "cancelled; nothing was changed"; fi
        printf '\n'
        [ "$typed" = "$again" ] || die "the two passwords are not the same; nothing was changed"
        printf '%s' "$typed" > "$tmp/pw"
    else
        gen_password > "$tmp/pw"; GENERATED=1
    fi
fi
len=$(wc -c < "$tmp/pw" | tr -d ' ')
[ "$len" -ge 8 ] || die "the password must be at least 8 characters; nothing was changed"
[ "$len" -le 1024 ] || die "the password must be at most 1024 characters; nothing was changed"

# ─── Hash it where Agora hashes passwords (argon2id, in the api container), then store it ───
hash=$(compose_in "$DIR" exec -T api node -e 'let p="";process.stdin.setEncoding("utf8").on("data",d=>{p+=d}).on("end",()=>{require("argon2").hash(p,{type:require("argon2").argon2id}).then(h=>process.stdout.write(h),e=>{console.error(String(e));process.exit(1)})})' < "$tmp/pw") \
    || die "could not hash the password in the api container: is Agora running? (bash $DIR/install/doctor.sh)"
printf '%s' "$hash" | grep -Eq '^\$argon2id\$[A-Za-z0-9$=,+/]+$' || die "the api container did not return a password hash; nothing was changed"
changed=$({ printf "\\set hash '%s'\n" "$hash"; printf '%s\n' "UPDATE users SET password_hash = :'hash', token_version = token_version + 1 WHERE NOT bot AND username = :'name' RETURNING username;"; } | sql -v "name=$NAME") \
    || die "could not store the new password; nothing was changed"
[ "$(printf '%s' "$changed" | tr -d '\r\n')" = "$NAME" ] || die "the account $NAME was not updated; nothing was changed"

ok "new password set for $NAME; every session of that account is signed out (a page that is open now closes within 5 minutes)"
[ "$GENERATED" = 0 ] || say "  Password:  $(cat "$tmp/pw")   (shown once; change it in Settings → Account & security)"
say "  Sign in with it on any address. To use a passkey on another address, sign in there and add one there."
