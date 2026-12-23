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
# EXPECTED_SOURCE_LOGIN, EXPECTED_TARGET_LOGIN  the login of each URL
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
#     drop the five schemas with the target login, then start again;
#   * the dump is deleted once it is restored, and on every exit. Only a brutal
#     stop leaves it, until the pod is deleted.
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
write_queries() {
  cat > "$WORK/measure.sql" <<SQL
set search_path = '';
set datestyle = 'ISO, YMD';
set timezone = 'UTC';
set intervalstyle = 'postgres';
set extra_float_digits = 1;
set bytea_output = 'hex';
with spaces as (select oid, nspname from pg_namespace where nspname in ($SCHEMAS)),
relations as (select c.*, format('%I.%I', s.nspname, c.relname) as name, s.nspname <> 'cluster_mesh' as pretty
                from pg_class c join spaces s on s.oid = c.relnamespace),
definitions(kind, name, definition) as (
  select 'schema', nspname::text, '' from spaces
  union all
  select 'relation', name, concat_ws('|', relkind, relpersistence, relrowsecurity, relforcerowsecurity,
                                     relreplident, relispartition, reloptions::text)
    from relations where relkind not in ('i', 'I')
  union all
  select 'column', format('%s.%I', r.name, a.attname),
         concat_ws('|', a.attnum, format_type(a.atttypid, a.atttypmod), a.attnotnull, a.attidentity,
                   a.attgenerated, a.attcollation::regcollation, pg_get_expr(d.adbin, d.adrelid, r.pretty))
    from relations r join pg_attribute a on a.attrelid = r.oid and a.attnum > 0 and not a.attisdropped
    left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
   where r.relkind not in ('i', 'I')
  union all
  select 'constraint', format('%s.%I', coalesce(r.name, k.contypid::regtype::text), k.conname),
         concat_ws('|', k.convalidated, pg_get_constraintdef(k.oid, coalesce(r.pretty, true)))
    from pg_constraint k left join relations r on r.oid = k.conrelid
   where k.connamespace in (select oid from spaces)
  union all
  select 'index', format('%s.%s', r.name, i.indexrelid::regclass),
         concat_ws('|', i.indisvalid, i.indisreplident, pg_get_indexdef(i.indexrelid, 0, r.pretty))
    from relations r join pg_index i on i.indrelid = r.oid
  union all
  select 'function', p.oid::regprocedure::text,
         case when p.prokind in ('f', 'p') then pg_get_functiondef(p.oid) else p.prokind::text end
    from pg_proc p join spaces s on s.oid = p.pronamespace
  union all
  select 'trigger', format('%s.%I', r.name, t.tgname), concat_ws('|', t.tgenabled, pg_get_triggerdef(t.oid, true))
    from relations r join pg_trigger t on t.tgrelid = r.oid and not t.tgisinternal
  union all
  select 'rule', format('%s.%I', r.name, w.rulename), pg_get_ruledef(w.oid, true)
    from relations r join pg_rewrite w on w.ev_class = r.oid
  union all
  select 'policy', format('%s.%I', r.name, p.polname),
         concat_ws('|', p.polcmd, p.polpermissive, pg_get_expr(p.polqual, p.polrelid, true), pg_get_expr(p.polwithcheck, p.polrelid, true))
    from relations r join pg_policy p on p.polrelid = r.oid
  union all
  select 'type', t.oid::regtype::text,
         concat_ws('|', t.typtype, t.typnotnull, format_type(t.typbasetype, t.typtypmod), t.typdefault,
                   (select string_agg(e.enumlabel, ',' order by e.enumsortorder) from pg_enum e where e.enumtypid = t.oid))
    from pg_type t join spaces s on s.oid = t.typnamespace where t.typtype in ('d', 'e', 'r')
  union all
  select 'sequence', r.name, concat_ws('|', q.seqtypid::regtype, q.seqstart, q.seqincrement, q.seqmax, q.seqmin,
                                       q.seqcache, q.seqcycle, d.deptype, d.refobjid::regclass, d.refobjsubid)
    from relations r join pg_sequence q on q.seqrelid = r.oid
    left join pg_depend d on d.objid = r.oid and d.classid = 'pg_class'::regclass
                         and d.refclassid = 'pg_class'::regclass and d.deptype in ('a', 'i')
  union all
  -- Every object of a schema, by catalogue: a kind that no line above describes
  -- still cannot disappear.
  select 'objects', format('%I.%s', s.nspname, d.classid::regclass), count(*)::text
    from pg_depend d join spaces s on s.oid = d.refobjid and d.refclassid = 'pg_namespace'::regclass
   where d.classid not in ('pg_default_acl'::regclass, 'pg_publication_namespace'::regclass)
   group by s.nspname, d.classid
)
select format('structure|%s|%s|%s', kind, name, md5(definition)) from definitions
 order by format('structure|%s|%s|%s', kind, name, md5(definition)) collate "C";
-- Each row is hashed whole. The sums do not depend on the order of the rows, and
-- a row present twice counts twice.
select format(\$query\$
  select 'rows|%1\$s|' || count(*) || '|' || coalesce(sum(('x' || left(hashed.hash, 16))::bit(64)::bigint), 0)
         || ':' || coalesce(sum(('x' || substr(hashed.hash, 17, 16))::bit(64)::bigint), 0)
    from only %1\$s as pages_copy_row
   cross join lateral (select encode(sha256(convert_to(pages_copy_row::text, 'UTF8')), 'hex') as hash) as hashed
\$query\$, format('%I.%I', n.nspname, c.relname))
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
 where c.relkind = 'r' and n.nspname in ($SCHEMAS)
 order by n.nspname collate "C", c.relname collate "C"
\gexec
\qecho end
SQL
  cat > "$WORK/sequences.sql" <<SQL
select format('select %L || (last_value + case when is_called then %s else 0 end) from %I.%I',
              format('%I.%I|', n.nspname, c.relname), q.seqincrement, n.nspname, c.relname)
  from pg_sequence q join pg_class c on c.oid = q.seqrelid join pg_namespace n on n.oid = c.relnamespace
 where n.nspname in ($SCHEMAS)
 order by n.nspname collate "C", c.relname collate "C"
\gexec
\qecho end
SQL
  # The login that runs the copy owns it, and no other may enter: the restore
  # carries no grant, and pages_runtime gets its rights from pages-roles.sql.
  cat > "$WORK/rights.sql" <<SQL
with known as (
  select (select oid from pg_roles where rolname = current_user) as login, to_regrole('pages_runtime')::oid as runtime
), spaces as (
  select n.* from pg_namespace n where n.nspname in ($SCHEMAS)
), owners(space, owner) as (
  select oid, nspowner from spaces
  union all select relnamespace, relowner from pg_class
  union all select pronamespace, proowner from pg_proc
  union all select typnamespace, typowner from pg_type
), grants(space, grantee, privilege) as (
  select s.oid, a.grantee, a.privilege_type from spaces s cross join lateral aclexplode(s.nspacl) a
  union all select c.relnamespace, a.grantee, '' from pg_class c cross join lateral aclexplode(c.relacl) a
  -- PostgreSQL lets everyone execute a function, which needs the schema first.
  union all select p.pronamespace, a.grantee, '' from pg_proc p cross join lateral aclexplode(p.proacl) a where a.grantee <> 0
), offenders(what) as (
  select 'schema ' || s.nspname from spaces s cross join known k
   where exists (select 1 from owners o where o.space = s.oid and o.owner <> k.login)
      or exists (select 1 from grants g where g.space = s.oid and g.grantee <> k.login
                    and (g.grantee is distinct from k.runtime or g.privilege = 'CREATE'))
      or exists (select 1 from pg_roles r
                  where r.rolname in ('remote_owner', 'audit_owner', 'remote_migration', 'remote_app', 'remote_audit_writer')
                    and (has_schema_privilege(r.oid, s.oid, 'USAGE') or has_schema_privilege(r.oid, s.oid, 'CREATE')))
  union all
  select 'default rights of ' || current_user
   where exists (select 1 from known k join pg_default_acl d on d.defaclrole = k.login cross join lateral aclexplode(d.defaclacl) a
                  where a.grantee <> k.login and (a.grantee is distinct from k.runtime or a.privilege_type = 'CREATE')
                    and not (a.grantee = 0 and d.defaclobjtype in ('f', 'T')))
)
select count(*) = 0 as rights_ok, string_agg(what, ', ' order by what collate "C") as offenders from offenders
\gset
\if :rights_ok
\else
  \warn difference: owner or rights on :offenders
  do 'begin raise exception ''the copy must belong to its login, and to no other''; end';
\endif
SQL
}

# verdict <file>: compares one measure of the target with the source. A sequence
# must lie between its two readings of the source, which are equal once the
# source is frozen. Prints names, counts and hashes only.
verdict() {
  different=0
  grep -q '^rows|' "$WORK/source.measure" || fail 'the source has no table to compare'
  # A file cut short, by a full disk for instance, lacks its last line.
  for file in source.measure source.before source.after; do
    [ "$(tail -n 1 "$WORK/$file")" = end ] || fail "$file is incomplete"
  done
  diff -U 0 "$WORK/source.measure" "$1.measure" > "$WORK/differences" || different=1
  sed -n -e 's/^-\([rs]\)/difference: source \1/p' -e 's/^+\([rs]\)/difference: target \1/p' "$WORK/differences" >&2
  cut -d'|' -f1 "$WORK/source.before" > "$WORK/source.names"
  cut -d'|' -f1 "$WORK/source.after" | cmp -s "$WORK/source.names" - || fail 'the sequences of the source changed during the copy'
  cut -d'|' -f1 "$1.sequences" | cmp -s "$WORK/source.names" - || { say 'difference: list of sequences' >&2; return 1; }
  paste -d'|' "$WORK/source.before" "$WORK/source.after" "$1.sequences" > "$WORK/sequences" || fail 'the sequences cannot be compared'
  while IFS='|' read -r name before _ after _ next; do
    [ "$name" != end ] || break
    if ! { [ "$next" -ge "$before" ] && [ "$next" -le "$after" ]; }; then
      say "difference: sequence $name, next value $next, source $before to $after" >&2
      different=1
    fi
  done < "$WORK/sequences"
  return "$different"
}

# remove: drops the copy this run wrote. The identifiers noted just before the
# commit tell it from any other schema of the same name, and the lock waits for a
# commit that was still in flight when the run was stopped.
remove() {
  cat > "$WORK/remove.sql" <<SQL
begin;
select pg_advisory_xact_lock(hashtext('pages-data-copy'));
select count(*) = 0 as gone, coalesce(string_agg(oid::text, ',' order by oid), '') = :'written' as ours
  from pg_namespace where nspname in ($SCHEMAS)
\gset
\if :gone
\elif :ours
  drop schema artifacts, artifact_host, pages_app, cluster_mesh, cluster_mesh_outbox cascade;
\else
  do 'begin raise exception ''the target holds other schemas than the ones of this run''; end';
\endif
commit;
SQL
  sql target "$WORK/remove.sql" -v written="$(cat "$WORK/written")" -o /dev/null
}

# forget: deletes the dump, the only files here that hold rows. The volume of a
# finished pod outlives the Job. A pg_dump still running can write no new file,
# since the directory is gone.
forget() {
  rm -rf "${WORK:?}/data" || say 'WARNING: the dump may remain in the work volume, delete the pod' >&2
}

# Any exit but a success removes the copy that this run wrote. `owned` stays empty
# when `compare` refuses to judge a copy: that one is not touched.
finish() {
  status=$?   # not `code`, which `sql` sets
  trap - EXIT
  trap '' HUP INT TERM
  [ -z "$child" ] || { kill "$child" 2>/dev/null || true; wait "$child" 2>/dev/null || true; child=''; }
  forget
  if [ "$status" -ne 0 ] && [ -n "$owned" ] && [ -s "$WORK/written" ]; then
    if remove; then
      say 'FAILED: the target keeps nothing of this run' >&2
    else
      say "FAILED: THE COPY MAY REMAIN in $target_place and must not be used: drop its five schemas" >&2
    fi
  fi
  exit "$status"
}

check_servers() {
  cat > "$WORK/probe.sql" <<SQL
select concat_ws('|', current_setting('server_version_num')::int / 10000, current_setting('server_encoding'),
                 (select count(*) from pg_namespace where nspname in ($SCHEMAS)),
                 has_database_privilege(current_database(), 'create'),
                 (select rolsuper from pg_roles where rolname = current_user),
                 (select format('%s/%s/%s/%s/%s', datcollate, datctype, datlocprovider, datlocale, datcollversion) from pg_database where datname = current_database()),
                 current_user);
SQL
  cat > "$WORK/others.sql" <<SQL
select format('note: not copied, schema %s of the source holds %s table(s)', n.nspname, count(*))
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
 where c.relkind in ('r', 'p', 'v', 'm', 'f') and n.nspname not in ($SCHEMAS)
   and n.nspname !~ '^pg_' and n.nspname <> 'information_schema'
 group by n.nspname order by 1;
select format('note: not copied, publication %s of the source covers Pages tables', p.pubname)
  from pg_publication p
 where p.puballtables
    or exists (select 1 from pg_publication_rel r join pg_class c on c.oid = r.prrelid
                 join pg_namespace n on n.oid = c.relnamespace where r.prpubid = p.oid and n.nspname in ($SCHEMAS))
    or exists (select 1 from pg_publication_namespace r join pg_namespace n on n.oid = r.pnnspid
                where r.pnpubid = p.oid and n.nspname in ($SCHEMAS))
 order by 1;
SQL
  # What the measure does not describe is refused, not skipped: some relations,
  # aggregates, policies, some types, casts, event triggers, and every other kind of
  # object that belongs to a schema (operators, collations, statistics, extensions...).
  cat > "$WORK/unproven.sql" <<SQL
set search_path = '';
with spaces as (select oid from pg_namespace where nspname in ($SCHEMAS)),
types as (select t.* from pg_type t join spaces s on s.oid = t.typnamespace),
functions as (select p.* from pg_proc p join spaces s on s.oid = p.pronamespace),
relations as (select c.* from pg_class c join spaces s on s.oid = c.relnamespace),
unproven(class, object) as (
  select 'pg_class'::regclass, oid from relations
   where relkind in ('m', 'p', 'f') or oid in (select inhrelid from pg_inherits)
  union
  select 'pg_proc'::regclass, oid from functions where prokind in ('a', 'w')
  union
  select 'pg_policy'::regclass, oid from pg_policy where polrelid in (select oid from relations)
  union
  select 'pg_type'::regclass, oid from types
   where typtype in ('r', 'p') or (typtype = 'b' and typinput <> 'array_in'::regproc)
  union
  select 'pg_cast'::regclass, oid from pg_cast
   where castsource in (select oid from types) or casttarget in (select oid from types) or castfunc in (select oid from functions)
  union
  select 'pg_event_trigger'::regclass, oid from pg_event_trigger where evtfoid in (select oid from functions)
  union
  select classid, objid from pg_depend
   where refclassid = 'pg_namespace'::regclass and refobjid in (select oid from spaces)
     and classid not in ('pg_class'::regclass, 'pg_proc'::regclass, 'pg_type'::regclass, 'pg_default_acl'::regclass,
                         'pg_publication_namespace'::regclass)
),
-- What Pages needs from another schema is not in the dump. Identifiers from 16384
-- on belong to users. The catalogue knows no dependency of a function body: there,
-- an outside object is found by its name, if it is written with its schema. Case,
-- quotes and spaces around the dot do not matter.
mine(class, object) as (
  select 'pg_class'::regclass::oid, oid from relations
  union all select 'pg_proc'::regclass, oid from functions
  union all select 'pg_type'::regclass, oid from types
  union all select 'pg_constraint'::regclass, oid from pg_constraint where connamespace in (select oid from spaces)
  union all select 'pg_trigger'::regclass, oid from pg_trigger where tgrelid in (select oid from relations)
  union all select 'pg_rewrite'::regclass, oid from pg_rewrite where ev_class in (select oid from relations)
  union all select 'pg_attrdef'::regclass, oid from pg_attrdef where adrelid in (select oid from relations)
),
outside(space, name) as (
  select replace(n.nspname, '"', ''), replace(o.name, '"', '') from pg_namespace n
    join (select relnamespace, relname from pg_class union select pronamespace, proname from pg_proc
          union select typnamespace, typname from pg_type) as o(space, name) on o.space = n.oid
   where n.oid not in (select oid from spaces) and n.nspname !~ '^pg_' and n.nspname <> 'information_schema'
),
findings(what) as (
  select pg_describe_object(class, object, 0) from unproven
  union
  select pg_describe_object(d.classid, d.objid, 0) || ' needs ' || pg_describe_object(d.refclassid, d.refobjid, 0)
    from pg_depend d join mine m on m.class = d.classid and m.object = d.objid
   where d.refobjid >= 16384 and (d.refclassid, d.refobjid) not in (select class, object from mine)
     and not (d.refclassid = 'pg_namespace'::regclass and d.refobjid in (select oid from spaces))
  union
  select format('%s names %s.%s', pg_describe_object('pg_proc'::regclass, f.oid, 0), o.space, o.name)
    from functions f join outside o
      on replace(f.prosrc, '"', '') ~* format('(^|[^[:alnum:]_$])%s\s*[.]\s*%s($|[^[:alnum:]_$])',
           regexp_replace(o.space, '([^[:alnum:]_])', '\\\\\\1', 'g'), regexp_replace(o.name, '([^[:alnum:]_])', '\\\\\\1', 'g'))
)
select coalesce(string_agg(what, ', ' order by what collate "C"), '') from findings;
SQL
  sql source "$WORK/probe.sql" -o "$WORK/source.probe" || fail 'the source cannot be read'
  sql target "$WORK/probe.sql" -o "$WORK/target.probe" || fail 'the target cannot be read'
  sql source "$WORK/unproven.sql" -o "$WORK/source.unproven" || fail 'the kinds of objects of the source cannot be read'
  IFS='|' read -r major encoding schemas _ _ locale login < "$WORK/source.probe"
  [ "$major" = "$MAJOR" ] || fail "the source runs PostgreSQL $major, expected $MAJOR"
  [ "$schemas" = 5 ] || fail "the source holds $schemas of the 5 Pages schemas"
  [ "$login" = "$source_login" ] || fail "the source sees the login $login, not $source_login"
  unproven="$(cat "$WORK/source.unproven")"
  [ -z "$unproven" ] || fail "the source holds objects that this copy cannot prove: $unproven"
  IFS='|' read -r major target_encoding schemas creates super target_locale login < "$WORK/target.probe"
  [ "$major" = "$MAJOR" ] || fail "the target runs PostgreSQL $major, expected $MAJOR"
  [ "$encoding" = "$target_encoding" ] || fail "the encodings differ: $encoding, $target_encoding"
  [ "$schemas" = 0 ] || fail "the target is not empty: it holds $schemas of the 5 Pages schemas. Nothing was changed"
  [ "$super" = f ] || fail "$target_login is a superuser: Pages must own its schemas through its own login"
  [ "$login" = "$target_login" ] || fail "the target sees the login $login, not $target_login"
  [ "$creates" = t ] || fail "$target_login may not create a schema in $target_place"
  # Text is equal byte for byte under every database locale; only its order may differ.
  [ "$locale" = "$target_locale" ] || say "note: the locales differ, $locale on the source, $target_locale on the target"
  sql source "$WORK/others.sql"
}

copy() {
  owned=yes
  rm -f "$WORK"/written "$WORK"/accepted "$WORK"/source.* "$WORK"/target.*
  forget
  mkdir "$WORK/data"
  date +%s > "$WORK/started"
  say "copy from $source_place (login $source_login) to $target_place (login $target_login), keep: $COPY_KEEP"
  write_queries
  check_servers

  # One read-only transaction holds the snapshot for the measure and the dump.
  # The server refuses the snapshot once that transaction has ended.
  cat > "$WORK/dump.sql" <<SQL
begin isolation level repeatable read read only;
select pg_export_snapshot() as snapshot \gset
\setenv PAGES_SNAPSHOT :snapshot
\o $WORK/source.before
\i $WORK/sequences.sql
\o $WORK/source.measure
\i $WORK/measure.sql
\o
\! exec pg_dump --format=custom --no-owner --no-acl --no-publications --no-subscriptions --no-security-labels --no-tablespaces --strict-names --schema=artifacts --schema=artifact_host --schema=pages_app --schema=cluster_mesh --schema=cluster_mesh_outbox --lock-wait-timeout=60000 --snapshot="\$PAGES_SNAPSHOT" --file="\$WORK/data/pages.dump"
\if :SHELL_ERROR
  do 'begin raise exception ''pg_dump failed''; end';
\endif
\o $WORK/source.after
\i $WORK/sequences.sql
\o
commit;
SQL
  sql source "$WORK/dump.sql" || fail 'the source could not be measured and dumped'

  # Writing the archive out as SQL reads every block of it.
  pg_restore --no-owner --no-acl --file="$WORK/data/pages.sql" "$WORK/data/pages.dump" || fail 'the archive does not read back'
  [ -s "$WORK/data/pages.sql" ] || fail 'the archive is empty'
  say "archive: $(wc -c < "$WORK/data/pages.dump") bytes, sha256 $(sha256sum "$WORK/data/pages.dump" | cut -d' ' -f1)"
  rm -f "$WORK/data/pages.dump"

  # The restore and its comparison share one transaction: nothing unequal is
  # ever visible to another session.
  cat > "$WORK/restore.sql" <<SQL
begin;
select pg_advisory_xact_lock(hashtext('pages-data-copy')) \g /dev/null
\i $WORK/data/pages.sql
\o $WORK/target.measure
\i $WORK/measure.sql
\o $WORK/target.sequences
\i $WORK/sequences.sql
\o
\! exec sh "\$COPY_SCRIPT" verdict "\$WORK/target"
\if :SHELL_ERROR
  do 'begin raise exception ''the restored data differ from the source''; end';
\endif
\i $WORK/rights.sql
\o $WORK/written
select string_agg(oid::text, ',' order by oid) from pg_namespace where nspname in ($SCHEMAS);
\o
commit;
SQL
  sql target "$WORK/restore.sql" -o /dev/null || fail 'the restore was rolled back'
  forget
  say 'restored and equal, committed'
}

compare() {
  [ -s "$WORK/written" ] || fail 'there is no copy to compare: run copy first, with the same WORK'
  [ ! -e "$WORK/accepted" ] || fail 'this copy was already accepted: Pages may have changed it since'
  owned=yes
  cat > "$WORK/compare.sql" <<SQL
begin isolation level repeatable read read only;
\o $WORK/target.measure
\i $WORK/measure.sql
\o $WORK/target.sequences
\i $WORK/sequences.sql
\o
\i $WORK/rights.sql
commit;
SQL
  sql target "$WORK/compare.sql" || fail 'the target could not be read again, or its rights are wrong'
  verdict "$WORK/target" || fail 'the target differs from the source'

  outcome=kept
  if [ "$COPY_KEEP" = no ]; then
    remove || fail 'the copy could not be removed'
    rm -f "$WORK/written"
    outcome=removed
  fi
  : > "$WORK/accepted"
  grep '^rows|' "$WORK/target.measure"
  sed -n 's/^.*|/sequence|&/p' "$WORK/target.sequences"
  say 'not compared: object comments. Function bodies are searched as text for schema.name of another schema: any other way to reach it is not seen'
  say "structure: $(grep -c '^structure|' "$WORK/target.measure") definitions, sha256 $(grep '^structure|' "$WORK/target.measure" | sha256sum | cut -d' ' -f1)"
  say "result: EQUAL, $(awk -F'|' '$1 == "rows" { t++; n += $3 } END { printf "%d tables, %.0f rows", t, n }' "$WORK/target.measure"), $(grep -c "|" "$WORK/target.sequences") sequences, copy $outcome, $(($(date +%s) - $(cat "$WORK/started"))) s"
}

: "${WORK:?WORK is required}"
if [ "${1:-}" = verdict ]; then
  verdict "$2"
  exit
fi

[ "$#" -gt 0 ] || fail 'usage: copy.sh copy | compare | copy compare'
for command in "$@"; do
  case "$command" in copy | compare) ;; *) fail 'usage: copy.sh copy | compare | copy compare' ;; esac
done
case "${COPY_KEEP:-}" in yes | no) ;; *) fail 'COPY_KEEP must be yes or no' ;; esac
[ -d "$WORK" ] && [ -w "$WORK" ] || fail 'WORK must be a writable directory'

read_url SOURCE_DATABASE_URL "${SOURCE_DATABASE_URL:-}"
source_host="$host" source_port="$port" source_database="$database" source_login="$login" source_password="$password" source_place="$place"
read_url TARGET_DATABASE_URL "${TARGET_DATABASE_URL:-}"
target_host="$host" target_port="$port" target_database="$database" target_login="$login" target_password="$password" target_place="$place"
unset SOURCE_DATABASE_URL TARGET_DATABASE_URL password account rest PGSERVICE PGHOSTADDR PGPASSFILE PGSSLMODE
[ "$source_place" = "${EXPECTED_SOURCE:-}" ] || fail "the source is $source_place, EXPECTED_SOURCE is ${EXPECTED_SOURCE:-not set}"
[ "$target_place" = "${EXPECTED_TARGET:-}" ] || fail "the target is $target_place, EXPECTED_TARGET is ${EXPECTED_TARGET:-not set}"
[ "$source_login" = "${EXPECTED_SOURCE_LOGIN:-}" ] || fail "the source login is $source_login, EXPECTED_SOURCE_LOGIN is ${EXPECTED_SOURCE_LOGIN:-not set}"
[ "$target_login" = "${EXPECTED_TARGET_LOGIN:-}" ] || fail "the target login is $target_login, EXPECTED_TARGET_LOGIN is ${EXPECTED_TARGET_LOGIN:-not set}"
[ "$source_place" != "$target_place" ] || fail 'the source and the target are the same database'

COPY_SCRIPT="$0"
export WORK COPY_SCRIPT HOME="$WORK" PGAPPNAME=pages-data-copy PGCONNECT_TIMEOUT=10
trap finish EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
for command in "$@"; do "$command"; done
