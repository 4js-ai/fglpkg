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
}
it "pack refuses the same version" _agree_version_pack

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
}
it "pack refuses the same constraint" _agree_constraint_pack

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
