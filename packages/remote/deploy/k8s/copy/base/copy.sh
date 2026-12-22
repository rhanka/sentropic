#!/bin/sh
# Copies the five Pages schemas from one PostgreSQL to another, in either
# direction, and proves that nothing is missing or changed.
#
#   copy.sh copy            dump the source, restore the target
#   copy.sh compare         read the target again and compare it with the source
#   copy.sh copy compare    what the Job runs, in one process
#
# SOURCE_DATABASE_URL, TARGET_DATABASE_URL  postgresql://login:password@host[:port]/database
# EXPECTED_SOURCE, EXPECTED_TARGET          host/database (host:port/database off 5432)
# COPY_KEEP                                 yes, or no to remove the copy once it is compared
# WORK                                      private directory shared by the two commands
#
# What holds at every exit:
#   * the source is only read;
#   * the restore commits only after its rows, sequences and structure equal the
#     source, so an interrupted run leaves nothing or a copy that was equal;
#   * a failure or a signal before the end of `compare` removes what this run
#     wrote, and only that. After a brutal stop (SIGKILL, lost node) a copy may
#     remain without a finished Job: the next run refuses it. If no Pages uses it,
#     drop the five schemas with the target login, then start again.
# The log carries names, counts and hashes: never a row, a password or a URL.
set -eu
umask 077

SCHEMAS="'artifacts', 'artifact_host', 'pages_app', 'cluster_mesh', 'cluster_mesh_outbox'"
MAJOR=17
child=''
owned=''

say() { printf 'pages-data-copy: %s\n' "$*"; }
fail() { say "FAILED: $*" >&2; exit 1; }

# read_url <variable name> <url>: sets host, port, database, login and password.
# The messages name the variable and never quote its value.
read_url() {
  rest="${2#postgres://}"
  [ "$rest" != "$2" ] || rest="${2#postgresql://}"
  [ "$rest" != "$2" ] || fail "$1 must start with postgresql://"
  case "$rest" in *@*@*) fail "$1 has more than one @: percent-encode the password" ;; esac
  case "$rest" in *:*@*/*) ;; *) fail "$1 must be postgresql://login:password@host/database" ;; esac
  account="${rest%%@*}"
  address="${rest#*@}"
  login="${account%%:*}"
  password="${account#*:}"
  database="${address#*/}"
  address="${address%%/*}"
  host="${address%%:*}"
  port=5432
  [ "$host" = "$address" ] || port="${address#*:}"
  case "$login" in '' | *[!A-Za-z0-9_-]*) fail "$1 has an unsupported login name" ;; esac
  case "$host" in '' | *[!A-Za-z0-9.-]*) fail "$1 has an unsupported host name" ;; esac
  case "$port" in '' | *[!0-9]*) fail "$1 has an unsupported port" ;; esac
  case "$database" in '' | *[!A-Za-z0-9_-]*) fail "$1 has an unsupported database name, or connection options" ;; esac
  case "$password" in *%*)
    password="$(printf '%s' "$password" | sed -e 's/\\/\\\\/g' -e 's/%\([0-9A-Fa-f][0-9A-Fa-f]\)/\\x\1/g')"
    password="$(printf '%b' "$password")" ;;
  esac
  [ -n "$password" ] || fail "$1 has an empty password"
  place="$host/$database"
  [ "$port" = 5432 ] || place="$host:$port/$database"
}

# connect <source|target> <command...>: the connection travels in the
# environment of that one command, never in its arguments.
connect() {
  if [ "$1" = source ]; then
    export PGHOST="$source_host" PGPORT="$source_port" PGDATABASE="$source_database"
    export PGUSER="$source_login" PGPASSWORD="$source_password"
    export PGOPTIONS='-c default_transaction_read_only=on -c row_security=off -c lock_timeout=60s'
  else
    export PGHOST="$target_host" PGPORT="$target_port" PGDATABASE="$target_database"
    export PGUSER="$target_login" PGPASSWORD="$target_password"
    export PGOPTIONS='-c row_security=off -c lock_timeout=30s -c client_min_messages=warning'
  fi
  shift
  exec "$@"
}

# sql <source|target> <file> [psql option...]: runs one file. The psql is a
# background child, so a signal is handled at once. `terse` keeps DETAIL and
# CONTEXT, which quote rows, out of the log.
sql() {
  side="$1"; file="$2"; shift 2
  (connect "$side" psql -X -q -t -A -v ON_ERROR_STOP=1 -v VERBOSITY=terse -v SHOW_CONTEXT=never "$@" -f "$file") &
  child=$!
  code=0
  wait "$child" || code=$?
  child=''
  return "$code"
}

# measure.sql prints one line per definition and per table. The formats are set
# first: the same value then has the same text on both servers. Owners and grants
# are left out on purpose, as they differ. `attnum` is kept, because Pages
# includes it in the fingerprint that it checks when it starts. A restore may print
# `(a AND b) AND c` with other parentheses, so definitions are read in the form that
# drops the redundant ones, except in cluster_mesh: Pages compares that text as is.
# sequences.sql prints the next value of each sequence. It is apart because a
# sequence ignores snapshots: a source in use moves it during the copy.
