suite "lint programs"

# `programs` may name a module by its path under root or by its basename:
# env.programMatcher and materialize.programSets both accept either spelling,
# so a module is recognised "however it was declared". lint indexed staged
# modules by basename alone, so every path-qualified program warned even though
# pack had staged it at exactly that path — and the advice the warning implies
# (drop the path) breaks `fglpkg bdl`, which resolves root + program + ".42m".
# GIS-657.

# Writes a manifest whose single program is declared as $1, with the module
# staged at examples/Demo.42m under the default root.
_mkprogpkg() {  # _mkprogpkg <declared-program> [root] [module-path]
  local prog="$1" root="${2:-.}" mod="${3:-examples/Demo.42m}"
  mkdir -p "$(dirname "$mod")"
  printf 'stub-pcode' > "$mod"
  cat > fglpkg.json <<EOF
{
  "name": "demo.pkg",
  "version": "1.0.0",
  "description": "demo package for functional tests",
  "license": "MIT",
  "repository": "https://github.com/example/demo",
  "author": "fglpkg functional tests",
  "root": "$root",
  "programs": ["$prog"]
}
EOF
}

_lint_program_path_qualified() {
  _mkprogpkg "examples/Demo"
  run lint
  assert_success
  assert_not_contains "does not resolve to a staged"
}
it "lint accepts a program declared by its path under root" _lint_program_path_qualified

_lint_program_basename() {
  _mkprogpkg "Demo"
  run lint
  assert_success
  assert_not_contains "does not resolve to a staged"
}
it "lint still accepts a program declared by basename alone" _lint_program_basename

# root is kept as a prefix inside the archive ("src/demo/Prog.42m") while the
# declaration is resolved underneath it, so the two spellings only meet once
# the root prefix is stripped.
_lint_program_under_root() {
  _mkprogpkg "demo/Prog" "src" "src/demo/Prog.42m"
  run lint
  assert_success
  assert_not_contains "does not resolve to a staged"
}
it "lint resolves a path-qualified program relative to a non-default root" _lint_program_under_root

# The check must still catch what it exists to catch.
_lint_program_missing() {
  _mkprogpkg "examples/Absent"
  run lint
  assert_success   # it is a warning, not an error: lint still exits 0
  assert_contains "does not resolve to a staged"
}
it "lint still warns for a program that was never staged" _lint_program_missing
