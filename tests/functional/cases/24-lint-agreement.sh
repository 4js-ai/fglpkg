suite "lint agrees with pack and publish"

# GIS-631. lint exists to predict what pack and publish will say. It did not:
# publish validated the version format, GIS-374 gave pack its own COPY of that
# check, and lint had neither — so a CI job that linted before packing got a
# green light and then a failure. The format checks now come from one shared
# definition (manifest.FormatProblems), and these cases assert the three
# commands agree rather than testing lint on its own.

# Writes a package project whose manifest is $1 (a JSON body).
_mkmanifest() {
  mkdir -p examples
  printf 'stub-pcode' > examples/Demo.42m
  cat > fglpkg.json
}

# --- a version that is not semver -------------------------------------------

_agree_version_lint() {
  _mkmanifest <<'EOF'
{
  "name": "verstest", "version": "1.2",
  "description": "d", "license": "MIT",
  "repository": "https://github.com/example/d", "author": "a"
}
EOF
  run lint
  assert_failure
  assert_contains "is not valid semver"
}
it "lint rejects a version that pack refuses" _agree_version_lint

_agree_version_pack() {
  _mkmanifest <<'EOF'
{
  "name": "verstest", "version": "1.2",
  "description": "d", "license": "MIT",
  "repository": "https://github.com/example/d", "author": "a"
}
EOF
  run pack --list
  assert_failure
  assert_contains "is not valid semver"
  # pack checks the formats itself, BEFORE the staging walk, so the author gets
  # the plain line rather than a validation report wrapped around it. Dropping
  # that block leaves pack still exiting 1 (enforceLint catches the same
  # problem), so only the wording can pin it (PR #114 review, mutant B1).
  assert_not_contains "failed validation"
}
it "pack refuses the same version, in its own plain wording" _agree_version_pack

# --- a dependency constraint nobody can resolve ------------------------------
#
# This one is worse than a bad version: the value is published, so the failure
# lands on whoever installs the package, not on its author.

_agree_constraint_lint() {
  _mkmanifest <<'EOF'
{
  "name": "deptest", "version": "1.0.0",
  "description": "d", "license": "MIT",
  "repository": "https://github.com/example/d", "author": "a",
  "dependencies": { "fgl": { "my-utils": "not-a-semver" } }
}
EOF
  run lint
  assert_failure
  assert_contains "my-utils"
}
it "lint rejects an unresolvable dependency constraint" _agree_constraint_lint

_agree_constraint_pack() {
  _mkmanifest <<'EOF'
{
  "name": "deptest", "version": "1.0.0",
  "description": "d", "license": "MIT",
  "repository": "https://github.com/example/d", "author": "a",
  "dependencies": { "fgl": { "my-utils": "not-a-semver" } }
}
EOF
  run pack --list
  assert_failure
  assert_contains "my-utils"
  assert_not_contains "failed validation"
  # The block the problem sits in, so the author knows which one to edit.
  assert_contains "dependencies:"
}
it "pack refuses the same constraint, and names the block" _agree_constraint_pack

# A constraint install resolves must still pass: the check delegates to the
# resolver's own parser, so this guards against inventing a stricter opinion.
_agree_constraint_ok() {
  _mkmanifest <<'EOF'
{
  "name": "oktest", "version": "1.0.0",
  "description": "d", "license": "MIT",
  "repository": "https://github.com/example/d", "author": "a",
  "dependencies": { "fgl": { "my-utils": ">=1.0 <2.0" } }
}
EOF
  run lint
  assert_success
  assert_not_contains "my-utils"
}
it "lint accepts a constraint the resolver accepts" _agree_constraint_ok

# --- the consumer manifest ---------------------------------------------------

# `fglpkg init --yes` beside BDL sources wrote a manifest that lint then failed,
# because lint judged it as a package to publish. There was no way to check such
# a file at all.
_consumer_init_manifest() {
  cat > app.4gl <<'EOF'
MAIN
END MAIN
EOF
  run init --yes
  assert_success
  run lint --consumer
  assert_success
  assert_not_contains "none of it was staged"
  assert_not_contains "required before publishing"
}
it "lint --consumer accepts what 'init --yes' writes beside BDL source" _consumer_init_manifest

# The default is unchanged: --consumer is an opt-in, not a relaxation.
_consumer_default_still_strict() {
  cat > app.4gl <<'EOF'
MAIN
END MAIN
EOF
  run init --yes
  assert_success
  run lint
  assert_failure
  assert_contains "none of it was staged"
}
it "plain lint still reports the dropped-BDL error" _consumer_default_still_strict

# A consumer manifest's dependency constraints are still its own business.
_consumer_bad_constraint() {
  cat > fglpkg.json <<'EOF'
{
  "name": "myproject", "version": "0.1.0",
  "dependencies": { "fgl": { "my-utils": "not-a-semver" } }
}
EOF
  run lint --consumer
  assert_failure
  assert_contains "my-utils"
}
it "lint --consumer rejects an unresolvable constraint" _consumer_bad_constraint

# --- the block a problem belongs to ------------------------------------------
#
# DependencyField exists so a diagnostic names the key the author actually
# wrote. lint printed it; pack and publish dropped it, so one line stood for
# dependencies, devDependencies and optionalDependencies alike (PR #114 review).

_names_dev_block() {
  _mkmanifest <<'EOF'
{
  "name": "devtest", "version": "1.0.0",
  "description": "d", "license": "MIT",
  "repository": "https://github.com/example/d", "author": "a",
  "devDependencies": { "fgl": { "fglunit": "not-a-semver" } }
}
EOF
  run lint
  assert_failure
  assert_contains "devDependencies:"
  run pack --list
  assert_failure
  assert_contains "devDependencies:"
}
it "lint and pack both name devDependencies as the block at fault" _names_dev_block

# --- a blank constraint ------------------------------------------------------
#
# ParseConstraint reads a blank as "match any", so a blank constraint silently
# resolves to the latest version. The string form trimmed; the object form
# tested == "" only, so {"version": "   "} loaded, linted clean and installed
# as latest (PR #114 review).

_blank_object_constraint() {
  cat > fglpkg.json <<'EOF'
{
  "name": "myproject", "version": "0.1.0",
  "dependencies": { "fgl": { "my-utils": { "version": "   " } } }
}
EOF
  run lint --consumer
  assert_failure
  assert_contains "my-utils"
}
it "a blank constraint in the object form is refused, not read as match-any" _blank_object_constraint

# The control: the object form is not broken, registry pin and all.
_object_constraint_ok() {
  cat > fglpkg.json <<'EOF'
{
  "name": "myproject", "version": "0.1.0",
  "registries": [ { "name": "acme", "type": "artifactory", "url": "https://example.invalid/r", "repoKey": "generic-local", "priority": 2 } ],
  "dependencies": { "fgl": { "my-utils": { "version": "^1.0.0", "registry": "acme" } } }
}
EOF
  run lint --consumer
  assert_success
}
it "lint --consumer accepts a real constraint in the object form" _object_constraint_ok

# --- what --consumer does NOT relax ------------------------------------------
#
# The mode skips the package checks, not the structural ones. Documented in the
# user guide and in `fglpkg help lint`, because install/env/list accept a
# manifest with neither field and a --consumer CI gate does not.

_consumer_still_requires_version() {
  cat > fglpkg.json <<'EOF'
{
  "name": "myproject",
  "dependencies": { "fgl": {} }
}
EOF
  run lint --consumer
  assert_failure
  assert_contains "missing required field: version"
  # Reported ONCE: an absent version is a missing field, not a malformed value.
  assert_not_contains "is not valid semver"
}
it "lint --consumer still requires version, and says so once" _consumer_still_requires_version
