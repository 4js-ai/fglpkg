suite "lint programs"

# lint's contract here is that it warns when `fglpkg bdl` could not launch the
# entry: cmdBdl compares the typed name to the declaration verbatim, then opens
# pkgDir + root + name + ".42m".
#
# A PATH-QUALIFIED entry therefore means exactly one file and is matched
# exactly, root-relative. lint used to index staged modules by basename alone,
# so it warned about correct path-qualified entries while the advice the warning
# implies (drop the path) breaks `bdl`. A BARE entry keeps its basename match,
# because it also excludes a module from the merged library root through
# materialize.programSets wherever that module sits. GIS-657.

# Writes a manifest whose single program is declared as $1, with the module
# staged at examples/Demo.42m under the default root.
_mkprogpkg() {  # _mkprogpkg <declared-program> [root] [module-path] [import-root]
  local prog="$1" root="${2:-.}" mod="${3:-examples/Demo.42m}" iroot="${4:-}"
  local rootblock="  \"root\": \"$root\","
  if [ -n "$iroot" ]; then
    rootblock="  \"root\": \"$root\",
  \"importRoot\": \"$iroot\","
  fi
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
$rootblock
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

# The bare form that genuinely resolves: the module sits directly under root,
# so bdl opens root + "Demo" + ".42m" and finds it.
_lint_program_basename() {
  _mkprogpkg "Demo" "." "Demo.42m"
  run lint
  assert_success
  assert_not_contains "does not resolve to a staged"
}
it "lint accepts a bare program name whose module is staged at root" _lint_program_basename

# A path names exactly one file, so a basename staged elsewhere must not rescue
# it: bdl would fail with "module file not found: .../wrong/Demo.42m".
_lint_program_wrong_dir() {
  _mkprogpkg "wrong/Demo"
  run lint
  assert_success
  assert_contains "does not resolve to a staged"
}
it "lint warns for a path-qualified program naming the wrong directory" _lint_program_wrong_dir

# The declaration is resolved UNDER root, so spelling it archive-relative looks
# in src/src/demo/Prog.42m.
_lint_program_archive_relative() {
  _mkprogpkg "src/demo/Prog" "src" "src/demo/Prog.42m"
  run lint
  assert_success
  assert_contains "does not resolve to a staged"
}
it "lint warns for an archive-relative spelling under a non-default root" _lint_program_archive_relative

# The reference says names are given WITHOUT the extension; cmdBdl appends a
# second one, so such an entry can never launch.
_lint_program_with_extension() {
  _mkprogpkg "examples/Demo.42m"
  run lint
  assert_success
  assert_contains "declare it without the .42m extension"
}
it "lint warns, and explains, for a program declared with .42m" _lint_program_with_extension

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

# importRoot rebases the archive, and PublishCopy rewrites the SHIPPED root to
# Rel(importRoot, root) — that shipped root is the one the installed manifest
# carries and cmdBdl joins. With root "build/bin" + importRoot "build" the
# module stages at "bin/demo/Prog.42m" and the shipped root is "bin", so
# "demo/Prog" is the spelling bdl can launch. Matching against the AUTHOR's
# root would strip "build/bin/", never match, and warn about a correct entry.
_lint_program_import_root() {
  _mkprogpkg "demo/Prog" "build/bin" "build/bin/demo/Prog.42m" "build"
  run lint
  assert_success
  assert_not_contains "does not resolve to a staged"
}
it "lint resolves a program against the shipped root when importRoot rebases the archive" _lint_program_import_root

# Same archive, spelled archive-relative: bdl opens bin/bin/demo/Prog.42m and
# fails, so this must warn. It is the importRoot twin of the non-default-root
# archive-relative case above.
_lint_program_import_root_archive_relative() {
  _mkprogpkg "bin/demo/Prog" "build/bin" "build/bin/demo/Prog.42m" "build"
  run lint
  assert_success
  assert_contains "does not resolve to a staged"
}
it "lint warns for an archive-relative spelling when importRoot rebases the archive" _lint_program_import_root_archive_relative
