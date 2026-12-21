#!/usr/bin/env node
// @ts-check
/**
 * acp - command-line tool of the Agentic Company Platform (ACP).
 *
 * PURPOSE
 *   Every repository managed by the platform contains `.acp/project.json` and this file,
 *   copied verbatim as `.acp/acp.mjs`. Whatever the CI system (GitHub Actions, GitLab CI, Azure
 *   Pipelines, Bitbucket Pipelines, Jenkins or the platform's built-in runner), the build job
 *   runs the project's own build and test commands (test results as JUnit XML, TRX or
 *   `go test -json` under `reports/`, and `reports/build-status` containing `success` or
 *   `failure`), an optional Semgrep job writes `reports/*.sarif`, then the report job runs:
 *
 *       node .acp/acp.mjs report        # build the pipeline report and upload it
 *       node .acp/acp.mjs gate --wait   # wait for the security gate decided by the platform
 *
 *   The platform analyses the vulnerabilities, deduplicates the tickets and decides the gate.
 *
 * COMMANDS
 *   version [--branch <b>] [--build <n>] [--format semver|pep440|maven]
 *       Version to build for the branch (gitflow), also written to reports/version.txt.
 *   scan secrets [--out reports/secrets.json] [--fail]
 *       Regex secret scanner (only SHA-256 hashes of the values are kept).
 *   scan sast [--out reports/acp-sast.sarif] [--fail]
 *       Built-in static analysis (SARIF 2.1.0), defence in depth when Semgrep is not available.
 *   deps [--out reports/dependencies.json]
 *       Dependency inventory (OSV ecosystems) from the lock files and manifests.
 *   report [--status success|failure] [--sarif <glob>...] [--junit <glob>...] [--coverage <file>]
 *          [--no-secrets] [--no-sast] [--dry-run] [--fail-on-error] [--out <file>]
 *       Builds reports/acp-report.json (acp-pipeline-report/1) and uploads it.
 *   gate [--wait] [--timeout <seconds>] [--interval <seconds>]
 *       Prints the security gate of the uploaded report; exit 1 when it failed.
 *   artifact push [<file>...] [--project-globs] [--name <n>] [--version <v>] [--kind <k>]
 *          [--media-type <t>] [--file-name <f>] [--dry-run] [--fail-on-error]
 *       Stores build outputs in the platform's built-in artifact repository (streamed upload,
 *       SHA-256 verified by the platform; the same file again changes nothing).
 *   help | --help | --version
 *   Global options: --root <dir>, --project-file <path>, --reports-dir <dir>, --json.
 *
 * ENVIRONMENT
 *   ACP_URL           platform URL (default: `platformUrl` of .acp/project.json)
 *   ACP_TOKEN         pipeline token of the project (Authorization: Bearer); never printed
 *   ACP_REPORT_MODE   `file` (write reports/acp-report.json only) or `upload` (default when
 *                     ACP_TOKEN is set)
 *   ACP_PROJECT       project key when .acp/project.json has none
 *   ACP_VERSION       version computed by the platform (when reports/version.txt is absent)
 *   ACP_DEBUG         print stack traces of unexpected errors
 *   CI variables      GitHub Actions (GITHUB_*), GitLab CI (CI_*), Azure Pipelines (BUILD_*,
 *                     SYSTEM_*), Bitbucket Pipelines (BITBUCKET_*), Jenkins (JENKINS_URL,
 *                     BRANCH_NAME, CHANGE_*…) and the built-in runner (ACP_CI=builtin,
 *                     ACP_RUN_ID, ACP_RUN_NUMBER, ACP_RUN_URL, ACP_BRANCH, ACP_SHA,
 *                     ACP_PULL_REQUEST)
 *
 * EXIT CODES
 *   0  success
 *   1  failure: gate failed or timed out, build failure reported by `gate`, upload failed with
 *      --fail-on-error, `--fail` scans with findings
 *   2  usage or configuration error (unknown option, invalid project file, no commit SHA…)
 *
 * SECURITY
 *   - No dependency: node: built-ins and the global fetch only (ES module, Node.js >= 20).
 *   - Only `git` is spawned, with an argument array, without shell and with a timeout, and
 *     only when it is installed; without git the tool walks the file tree.
 *   - Secret values are never printed, logged, written or uploaded: findings carry the SHA-256
 *     of the value; failure messages, SARIF messages, snippets, docs and skills are redacted.
 *     ACP_TOKEN is filtered out of every printed line and of the report, and it is only sent
 *     to the origin of the configured platform URL.
 *   - Every read is bounded (2 MB per scanned file; binary files skipped), symbolic links are
 *     never followed outside the repository, outputs are written inside it (no symbolic link
 *     targets), and the report lists are capped to the platform limits with a warning.
 *   - Regular expressions are linear-time (no nested quantifiers; measured by the tests); XML
 *     is read by a small tokenizer that never processes DTDs: only the five predefined entities
 *     and numeric references are decoded, `<!DOCTYPE`/`<!ENTITY` declarations are skipped.
 *
 * CONTRACTS
 *   Replicated here because this file is copied alone: packages/shared/src/pipeline.ts
 *   (`acp-pipeline-report/1`, `acp-project/1`, report and gate responses), project-stacks.ts,
 *   sdlc-constants.ts and the `acp-skill/1` import items of api.ts. Field names must stay exact.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  createReadStream,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, posix, relative, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';

// ---------------------------------------------------------------------------------------------
// Constants and types
// ---------------------------------------------------------------------------------------------

/**
 * Version of this tool (`acp --version`, `tool` field of the reports): the platform's version, as
 * the `version` of packages/acp-cli/package.json (a test keeps them equal; the tool is
 * dependency-free and committed into the repositories, so it cannot read that file).
 */
export const TOOL_VERSION = '12.0.0';
/** User agent of the HTTP requests. */
export const TOOL_NAME = `acp/${TOOL_VERSION}`;

/**
 * Format of the pipeline report built by `acp report` (`reports/acp-report.json`), as
 * `FORMAT_PIPELINE_REPORT` of packages/shared/src/pipeline.ts.
 */
export const FORMAT_PIPELINE_REPORT = 'acp-pipeline-report/1';
/**
 * Format of the project file `.acp/project.json` written by the platform, as `FORMAT_PROJECT_FILE`
 * of packages/shared/src/pipeline.ts.
 */
export const FORMAT_PROJECT_FILE = 'acp-project/1';
/** The format of the project files written until 8.3 (read only). */
export const LEGACY_FORMAT_PROJECT_FILE = 'asf-project/1'; // acp-rename: keep
/**
 * Format of the file written by `acp scan secrets` (`reports/secrets.json`, only SHA-256 hashes of
 * the values).
 */
export const FORMAT_SECRETS = 'acp-secrets/1';
/** Format of the dependency inventory written by `acp deps` (`reports/dependencies.json`). */
export const FORMAT_DEPENDENCIES = 'acp-dependencies/1';
/**
 * Formats accepted for the skills of the repository (`.acp/skills/*.json`, sent with the report
 * from `develop` and `main`): `FORMAT_SKILL` and `LEGACY_FORMAT_SKILL` of
 * packages/shared/src/constants.ts.
 */
export const SKILL_FORMATS = ['acp-skill/1', 'vsb-skill/1', 'asf-skill/1']; // acp-rename: keep

/**
 * Severities of the findings, from the most to the least severe (`SEVERITIES` of
 * packages/shared/src/sdlc-constants.ts).
 * @type {readonly Severity[]}
 */
export const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'];
/**
 * Stacks of a project (`stack` of the project file), as `PROJECT_STACKS` of
 * packages/shared/src/sdlc-constants.ts; guessed by {@link detectStack} when the project file has
 * none.
 */
export const PROJECT_STACKS = [
  'node',
  'dotnet',
  'java',
  'python',
  'go',
  'flutter',
  'genero',
  'other',
];
/**
 * Ecosystems of the publications declared in `reports/artifacts.json` ({@link readArtifacts}), as
 * `ARTIFACT_ECOSYSTEMS` of packages/shared/src/sdlc-constants.ts.
 */
export const ARTIFACT_ECOSYSTEMS = ['npm', 'nuget', 'maven', 'pypi', 'oci', 'generic'];
const CONFIDENTIALITY_LEVELS = ['public', 'internal', 'confidential', 'restricted'];
const SKILL_KINDS = ['role', 'product_knowledge', 'process', 'workflow'];

/**
 * Gitflow branch names and prefixes used when the project file leaves one out or empty.
 * @type {Readonly<Gitflow>}
 */
export const DEFAULT_GITFLOW = Object.freeze({
  main: 'main',
  develop: 'develop',
  featurePrefix: 'feature/',
  releasePrefix: 'release/',
  hotfixPrefix: 'hotfix/',
});
/**
 * Documentation published from `develop` and `main` when the project file names no `docs` globs
 * ({@link collectDocs}).
 */
export const DEFAULT_DOCS = ['README.md', 'docs/**/*.md'];

/**
 * Folders never scanned for secrets, code or dependencies (build outputs, dependency folders,
 * virtual environments, reports, the platform folder); globs that name them are still walked.
 */
export const EXCLUDED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'target',
  'bin',
  'obj',
  '.venv',
  'venv',
  '__pycache__',
  'vendor',
  '.gradle',
  'reports',
  'coverage',
  '.acp',
]);

const KB = 1024;
const MB = 1024 * KB;

/** Bounds of every read, request and list sent to the platform (PipelineReportSchema). */
export const LIMITS = Object.freeze({
  scanFileBytes: 2 * MB,
  manifestBytes: 64 * MB,
  reportFileBytes: 64 * MB,
  configFileBytes: 1 * MB,
  eventFileBytes: 25 * MB,
  responseBytes: 4 * MB,
  httpTimeoutMs: 60_000,
  walkEntries: 200_000,
  walkDepth: 32,
  scanFiles: 50_000,
  sastLineLength: 4096,
  testFailures: 50,
  failureMessage: 2000,
  /** Test cases detailed in a report (`tests.cases`), failed ones kept first. */
  testCases: 20_000,
  /** JSON size of the test cases of a report (the report itself is limited to 16 MiB). */
  testCasesBytes: 8 * MB,
  sastFindings: 2000,
  sastMessage: 2000,
  secrets: 500,
  dependencies: 20_000,
  artifacts: 100,
  docs: 200,
  docBytes: 200_000,
  docsTotalBytes: 5 * MB,
  skills: 50,
  skillBytes: 1 * MB,
});

/** Binary file extensions skipped without reading them. */
const BINARY_EXTENSIONS = new Set(
  (
    'png jpg jpeg gif bmp ico icns webp avif tif tiff psd ai sketch fig pdf doc docx xls xlsx ppt ' +
    'pptx odt ods odp zip gz tgz bz2 xz 7z rar zst tar jar war ear aar apk ipa class dex so dll ' +
    'dylib exe msi bin obj o a lib pdb wasm woff woff2 ttf otf eot mp3 mp4 m4a wav ogg flac avi ' +
    'mov mkv webm sqlite db mdb dat pyc pyo nupkg snupkg gem whl egg keystore jks p12 pfx der ' +
    'mo kra blend glb fbx'
  ).split(' '),
);

/**
 * @typedef {'critical' | 'high' | 'medium' | 'low' | 'info'} Severity
 * @typedef {'runtime' | 'development' | 'unknown'} DependencyScope
 *
 * @typedef {object} Gitflow
 * @property {string} main
 * @property {string} develop
 * @property {string} featurePrefix
 * @property {string} releasePrefix
 * @property {string} hotfixPrefix
 *
 * @typedef {object} ProjectCommands
 * @property {string} image
 * @property {string[]} install
 * @property {string[]} build
 * @property {string[]} test
 * @property {string[]} lint
 * @property {string[]} publish
 * @property {string[]} testReports
 * @property {string[]} artifacts globs of build outputs pushed by `artifact push --project-globs`
 *
 * @typedef {object} ProjectConfig `.acp/project.json` with defaults applied.
 * @property {string} format
 * @property {string} platformUrl
 * @property {string} project
 * @property {string} stack
 * @property {ProjectCommands} commands
 * @property {Gitflow} gitflow
 * @property {string[]} docs
 * @property {string[]} protectedPaths
 * @property {{ tool: string }} sast
 * @property {boolean} found whether the project file exists
 *
 * @typedef {object} Io
 * @property {(line: string) => void} out results (stdout)
 * @property {(line: string) => void} err diagnostics (stderr)
 *
 * @typedef {object} Context
 * @property {string} root real path of the repository root
 * @property {Record<string, string | undefined>} env
 * @property {Io} io
 * @property {ProjectConfig} project
 * @property {string} reportsDir reports directory, relative POSIX path (default `reports`)
 * @property {(args: string[]) => string | null} git read-only git command run in the root, null
 *   when git is unavailable or the command fails
 * @property {typeof fetch} fetch
 * @property {(ms: number) => Promise<void>} sleep
 * @property {() => Date} now
 * @property {number} retryDelayMs delay before retrying a failed upload
 * @property {number} httpTimeoutMs timeout of each HTTP request
 * @property {(message: string) => void} warn
 */

/** Error reported to the user without a stack trace. */
export class AcpError extends Error {
  /**
   * @param {string} message
   * @param {{ exitCode?: number, cause?: unknown }} [options] exitCode 1 (failure) or 2 (usage)
   */
  constructor(message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'AcpError';
    this.exitCode = options.exitCode ?? 1;
  }
}

/** @param {string} message */
function usageError(message) {
  return new AcpError(message, { exitCode: 2 });
}

// ---------------------------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------------------------

/**
 * SHA-256 of a string (hashed as UTF-8) or of bytes, as 64 lower-case hexadecimal digits.
 * @param {string | Uint8Array} data
 */
export function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** @param {unknown} value */
function asString(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

/**
 * @param {unknown} value
 * @returns {unknown[]}
 */
function asArray(value) {
  return Array.isArray(value) ? value : [];
}

/** @returns {Record<string, unknown>} object without prototype (keys come from files) */
function dict() {
  return /** @type {Record<string, unknown>} */ (Object.create(null));
}

/**
 * JSON value of a text, undefined when invalid.
 * @param {string} text
 * @returns {unknown}
 */
function tryParseJson(text) {
  try {
    return /** @type {unknown} */ (JSON.parse(text));
  } catch {
    return undefined;
  }
}

/** @param {unknown} err */
function errorMessage(err) {
  return err instanceof Error ? err.message : String(err);
}

/**
 * `text` cut to at most `max` characters, the last one replaced by `…` when it is cut.
 * @param {string} text
 * @param {number} max
 */
export function truncate(text, max) {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}

/** Whitespace-collapsed form of a code line or snippet: what fingerprints hash. */
export function normaliseSnippet(/** @type {string} */ text) {
  return text.trim().replace(/\s+/g, ' ');
}

/**
 * Shannon entropy in bits per character.
 * @param {string} text
 */
export function shannonEntropy(text) {
  const chars = [...text];
  if (chars.length === 0) return 0;
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const ch of chars) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / chars.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

/** @param {number} value */
function round2(value) {
  return Math.round(value * 100) / 100;
}

/** @param {string} line */
function stripCr(line) {
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}

/**
 * Removes terminal escape sequences and control characters (keeps tabs and newlines).
 * @param {string} text
 */
export function stripControl(text) {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 27) {
      if (text.charAt(i + 1) === '[') {
        let j = i + 2;
        while (j < text.length && /[0-9;?]/.test(text.charAt(j))) j++;
        i = j;
      }
      continue;
    }
    if ((code < 32 && code !== 9 && code !== 10) || code === 127) continue;
    out += text.charAt(i);
  }
  return out;
}

/** @param {Uint8Array} buf */
function decodeText(buf) {
  const text = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength).toString('utf8');
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** @param {Uint8Array} buf NUL byte in the first 8000 bytes, like git. */
function isBinary(buf) {
  return buf.subarray(0, 8000).includes(0);
}

/** @param {string} path */
function extensionOf(path) {
  const base = posix.basename(path);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

/**
 * Non-negative integer or null.
 * @param {unknown} value
 */
function toNonNegativeInt(value) {
  const text = asString(value).trim();
  if (!/^\d{1,15}$/.test(text)) return null;
  return Number(text);
}

/**
 * Number from an XML attribute or JSON value (null when absent or invalid).
 * @param {unknown} value
 */
function toNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const text = asString(value).trim();
  if (!text) return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

/** @param {number} ms */
function defaultSleep(ms) {
  return new Promise((done) => setTimeout(done, ms));
}

// ---------------------------------------------------------------------------------------------
// File system: bounded reads, safe writes, bounded walks
// ---------------------------------------------------------------------------------------------

/**
 * @param {string} rootReal
 * @param {string} path absolute
 */
function isInside(rootReal, path) {
  if (path === rootReal) return true;
  return path.startsWith(rootReal.endsWith(sep) ? rootReal : rootReal + sep);
}

/**
 * Real path of `abs` when it exists and resolves inside the repository, else null.
 * @param {string} rootReal
 * @param {string} abs
 */
function realInside(rootReal, abs) {
  try {
    const real = realpathSync(abs);
    return isInside(rootReal, real) ? real : null;
  } catch {
    return null;
  }
}

/** @param {string} abs */
function existsNoFollow(abs) {
  try {
    lstatSync(abs);
    return true;
  } catch {
    return false;
  }
}

/**
 * Reads a regular file of at most `maxBytes` bytes (null when missing, special or too large).
 * @param {string} abs
 * @param {number} maxBytes
 * @returns {Buffer | null}
 */
export function readBounded(abs, maxBytes) {
  try {
    const st = statSync(abs);
    if (!st.isFile() || st.size > maxBytes) return null;
  } catch {
    return null;
  }
  /** @type {number | undefined} */
  let fd;
  try {
    fd = openSync(abs, 'r');
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return null;
    const buf = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = readSync(fd, buf, offset, st.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return offset === st.size ? buf : buf.subarray(0, offset);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Reads a file of the repository: the path (relative to the root) must resolve inside the
 * repository, also through symbolic links.
 * @param {string} rootReal
 * @param {string} rel
 * @param {number} maxBytes
 */
export function readRepoFile(rootReal, rel, maxBytes) {
  const real = realInside(rootReal, resolve(rootReal, rel));
  return real ? readBounded(real, maxBytes) : null;
}

/**
 * Reads a path given explicitly by the user: inside the repository it must not escape through
 * a symbolic link; an explicit path outside the repository is read as is.
 * @param {string} rootReal
 * @param {string} path
 * @param {number} maxBytes
 */
function readUserFile(rootReal, path, maxBytes) {
  const abs = resolve(rootReal, path);
  return isInside(rootReal, abs)
    ? readRepoFile(rootReal, abs, maxBytes)
    : readBounded(abs, maxBytes);
}

/**
 * Text of a repository file, or null.
 * @param {string} rootReal
 * @param {string} rel
 * @param {number} maxBytes
 */
function readRepoText(rootReal, rel, maxBytes) {
  const buf = readRepoFile(rootReal, rel, maxBytes);
  return buf ? decodeText(buf) : null;
}

/**
 * JSON of a repository file, or undefined when missing or invalid.
 * @param {string} rootReal
 * @param {string} rel
 * @param {number} maxBytes
 * @returns {unknown}
 */
function readRepoJson(rootReal, rel, maxBytes) {
  const text = readRepoText(rootReal, rel, maxBytes);
  return text === null ? undefined : tryParseJson(text);
}

/**
 * Regular file (not a symbolic link) of the repository.
 * @param {string} rootReal
 * @param {string} rel
 */
function isRepoRegularFile(rootReal, rel) {
  const abs = resolve(rootReal, rel);
  if (!isInside(rootReal, abs)) return false;
  try {
    if (!lstatSync(abs).isFile()) return false;
  } catch {
    return false;
  }
  return realInside(rootReal, abs) === abs;
}

/**
 * Directory of the repository (a symbolic link must resolve inside it).
 * @param {string} rootReal
 * @param {string} abs
 */
function isRepoDirectory(rootReal, abs) {
  const real = realInside(rootReal, abs);
  if (!real) return false;
  try {
    return statSync(real).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Writes an output file. A relative path must stay inside the repository, also through
 * symbolic links (a committed `reports -> /somewhere` link is refused); an explicit absolute
 * path outside the repository is written as is. `-` writes to stdout. The value of ACP_TOKEN
 * is replaced by `[REDACTED]` in every file written by the tool.
 * @param {Context} ctx
 * @param {string} target
 * @param {string} rawContent
 */
export function writeOutput(ctx, target, rawContent) {
  const content = redactValue(rawContent, (ctx.env.ACP_TOKEN ?? '').trim());
  if (target === '-') {
    ctx.io.out(content.endsWith('\n') ? content.slice(0, -1) : content);
    return;
  }
  const abs = resolve(ctx.root, target);
  const inside = isInside(ctx.root, abs);
  if (inside) {
    let probe = dirname(abs);
    while (!existsNoFollow(probe) && dirname(probe) !== probe) probe = dirname(probe);
    if (!realInside(ctx.root, probe)) {
      throw new AcpError(`refusing to write ${target}: it resolves outside the repository`);
    }
  }
  mkdirSync(dirname(abs), { recursive: true });
  if (inside && !realInside(ctx.root, dirname(abs))) {
    throw new AcpError(`refusing to write ${target}: it resolves outside the repository`);
  }
  let isLink = false;
  try {
    isLink = lstatSync(abs).isSymbolicLink();
  } catch {
    // the file does not exist yet
  }
  if (isLink) throw new AcpError(`refusing to write ${target}: it is a symbolic link`);
  writeFileSync(abs, content);
}

/**
 * Bounded listing of the regular files under `startRel` (relative POSIX paths, sorted).
 * Symbolic links are never followed; `prune(name, relPath)` skips directories.
 * @param {string} rootReal
 * @param {string} startRel
 * @param {(name: string, relPath: string) => boolean} prune
 * @param {{ maxEntries?: number, maxDepth?: number, warn?: (message: string) => void }} [limits]
 * @returns {string[]}
 */
export function walkFiles(rootReal, startRel, prune, limits = {}) {
  const maxEntries = limits.maxEntries ?? LIMITS.walkEntries;
  const maxDepth = limits.maxDepth ?? LIMITS.walkDepth;
  /** @type {string[]} */
  const files = [];
  const startAbs = startRel ? resolve(rootReal, startRel) : rootReal;
  if (!isInside(rootReal, startAbs)) return files;
  try {
    if (!lstatSync(startAbs).isDirectory()) return files;
  } catch {
    return files;
  }
  if (realInside(rootReal, startAbs) !== startAbs) return files;
  let seen = 0;
  /** @type {Array<{ rel: string, depth: number }>} */
  const stack = [{ rel: startRel, depth: 0 }];
  while (stack.length > 0) {
    const item = stack.pop();
    if (!item) break;
    /** @type {import('node:fs').Dirent[]} */
    let entries;
    try {
      entries = readdirSync(item.rel ? resolve(rootReal, item.rel) : rootReal, {
        withFileTypes: true,
      });
    } catch {
      continue;
    }
    for (const entry of entries) {
      seen++;
      if (seen > maxEntries) {
        limits.warn?.(`file listing stopped after ${maxEntries} entries`);
        return files.sort();
      }
      const rel = item.rel ? `${item.rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (item.depth + 1 < maxDepth && !prune(entry.name, rel)) {
          stack.push({ rel, depth: item.depth + 1 });
        }
      } else if (entry.isFile()) {
        files.push(rel);
      }
    }
  }
  return files.sort();
}

/** Default prune function of scans: the excluded folders. */
const pruneExcluded = (/** @type {string} */ name) => EXCLUDED_DIRS.has(name);

// ---------------------------------------------------------------------------------------------
// Globs: `**` (any number of segments), `*` (any characters but `/`), `?` (one character)
// ---------------------------------------------------------------------------------------------

/** @param {string} pattern */
function normaliseGlob(pattern) {
  let p = pattern
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/{2,}/g, '/');
  while (p.startsWith('./')) p = p.slice(2);
  while (p.startsWith('/')) p = p.slice(1);
  return p.endsWith('/') ? `${p}**` : p;
}

/** @param {string} text */
function hasWildcard(text) {
  return text.includes('*') || text.includes('?');
}

/**
 * Wildcard match of one path segment (`*` and `?`), linear in practice.
 * @param {string} pattern
 * @param {string} text
 */
export function matchSegment(pattern, text) {
  let p = 0;
  let t = 0;
  let star = -1;
  let mark = 0;
  while (t < text.length) {
    const pc = pattern.charAt(p);
    if (p < pattern.length && (pc === '?' || pc === text.charAt(t))) {
      p++;
      t++;
    } else if (p < pattern.length && pc === '*') {
      star = p++;
      mark = t;
    } else if (star !== -1) {
      p = star + 1;
      t = ++mark;
    } else {
      return false;
    }
  }
  while (pattern.charAt(p) === '*') p++;
  return p === pattern.length;
}

/**
 * Matches a relative POSIX path against a glob.
 * @param {string} pattern
 * @param {string} path
 */
export function globMatch(pattern, path) {
  const p = normaliseGlob(pattern).split('/');
  const s = path.split('/');
  /** @type {Map<number, boolean>} */
  const memo = new Map();
  /**
   * @param {number} i
   * @param {number} j
   * @returns {boolean}
   */
  const match = (i, j) => {
    const key = i * (s.length + 1) + j;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    let result;
    if (i === p.length) result = j === s.length;
    else if (p[i] === '**') result = match(i + 1, j) || (j < s.length && match(i, j + 1));
    else result = j < s.length && matchSegment(p[i] ?? '', s[j] ?? '') && match(i + 1, j + 1);
    memo.set(key, result);
    return result;
  };
  return match(0, 0);
}

/**
 * Files of the repository matching any of the globs (relative POSIX paths, sorted). Excluded
 * folders are walked only when a pattern names them (`reports/**`, `**\/target/...`).
 * @param {string} rootReal
 * @param {string[]} patterns
 * @param {(message: string) => void} [warn]
 */
export function globFiles(rootReal, patterns, warn) {
  /** @type {Set<string>} */
  const out = new Set();
  /** @type {Map<string, string[]>} */
  const groups = new Map();
  for (const raw of patterns) {
    const pattern = normaliseGlob(raw);
    if (!pattern || pattern.split('/').includes('..')) continue;
    if (!hasWildcard(pattern)) {
      if (isRepoRegularFile(rootReal, pattern)) out.add(pattern);
      continue;
    }
    const segments = pattern.split('/');
    let k = 0;
    while (k < segments.length - 1 && !hasWildcard(segments[k] ?? '')) k++;
    const base = segments.slice(0, k).join('/');
    groups.set(base, [...(groups.get(base) ?? []), pattern]);
  }
  for (const [base, group] of groups) {
    const literal = new Set(group.flatMap((p) => p.split('/').filter((s) => !hasWildcard(s))));
    const files = walkFiles(
      rootReal,
      base,
      (name) => EXCLUDED_DIRS.has(name) && !literal.has(name),
      {
        warn,
      },
    );
    for (const file of files) if (group.some((p) => globMatch(p, file))) out.add(file);
  }
  return [...out].sort();
}

// ---------------------------------------------------------------------------------------------
// git (optional)
// ---------------------------------------------------------------------------------------------

/**
 * Runs a read-only git command (no shell); null when git is missing or the command fails.
 * @param {string} cwd
 * @param {string[]} args
 */
export function runGit(cwd, args) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 15_000,
      maxBuffer: 64 * MB,
      windowsHide: true,
    });
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// Project file (.acp/project.json)
// ---------------------------------------------------------------------------------------------

const DEFAULT_TEST_REPORTS = ['reports/**/*.xml', 'reports/**/*.trx'];

/** Default test report globs by stack (packages/shared/src/project-stacks.ts). */
/** @type {Record<string, string[]>} */
const STACK_TEST_REPORTS = {
  java: ['**/target/surefire-reports/*.xml', ...DEFAULT_TEST_REPORTS],
  go: ['reports/go-test.json', ...DEFAULT_TEST_REPORTS],
};

/**
 * @param {unknown} value
 * @param {string[]} fallback
 */
function stringList(value, fallback) {
  if (!Array.isArray(value)) return fallback;
  return value.filter((v) => typeof v === 'string' && v.trim() !== '').map((v) => String(v).trim());
}

/**
 * Stack guessed from the files at the root (used when the project file does not say).
 * @param {string} rootReal
 */
export function detectStack(rootReal) {
  /** @type {string[]} */
  let names = [];
  try {
    names = readdirSync(rootReal);
  } catch {
    return 'other';
  }
  const has = (/** @type {string} */ name) => names.includes(name);
  if (has('pubspec.yaml')) return 'flutter';
  if (has('go.mod')) return 'go';
  if (has('pom.xml') || has('build.gradle') || has('build.gradle.kts')) return 'java';
  if (names.some((n) => /\.(sln|slnx|csproj|fsproj)$/i.test(n)) || has('Directory.Build.props')) {
    return 'dotnet';
  }
  if (has('pyproject.toml') || has('requirements.txt') || has('setup.py') || has('Pipfile')) {
    return 'python';
  }
  if (has('package.json')) return 'node';
  return 'other';
}

/**
 * Loads `.acp/project.json` (or `projectFile`) and applies the defaults; a missing default file
 * gives the defaults, an invalid one is an error.
 * @param {string} rootReal
 * @param {string | undefined} projectFile
 * @param {(message: string) => void} warn
 * @returns {ProjectConfig}
 */
export function loadProject(rootReal, projectFile, warn) {
  const path = projectFile ?? '.acp/project.json';
  const buf = readUserFile(rootReal, path, LIMITS.configFileBytes);
  /** @type {Record<string, unknown>} */
  let data = {};
  if (buf) {
    /** @type {unknown} */
    let parsed;
    try {
      parsed = JSON.parse(decodeText(buf));
    } catch (err) {
      throw new AcpError(`invalid JSON in ${path}: ${errorMessage(err)}`, {
        exitCode: 2,
        cause: err,
      });
    }
    if (!isRecord(parsed))
      throw new AcpError(`${path} must contain a JSON object`, { exitCode: 2 });
    data = parsed;
    // Version 8.4: the 8.3 spelling of the format is read too (a file written before the rename).
    if (
      data.format !== undefined &&
      data.format !== FORMAT_PROJECT_FILE &&
      data.format !== LEGACY_FORMAT_PROJECT_FILE
    ) {
      warn(
        `${path}: unexpected format ${JSON.stringify(data.format)} (expected ${FORMAT_PROJECT_FILE})`,
      );
    }
  } else if (projectFile) {
    throw new AcpError(`project file not found: ${projectFile}`, { exitCode: 2 });
  }
  const stackValue = asString(data.stack);
  if (stackValue && !PROJECT_STACKS.includes(stackValue)) {
    warn(
      `${path}: unknown stack ${JSON.stringify(truncate(stackValue, 20))}, detected from the files`,
    );
  }
  const stack = PROJECT_STACKS.includes(stackValue) ? stackValue : detectStack(rootReal);
  const commands = isRecord(data.commands) ? data.commands : {};
  const gitflow = isRecord(data.gitflow) ? data.gitflow : {};
  const flow = (/** @type {keyof Gitflow} */ key) => {
    const value = gitflow[key];
    return typeof value === 'string' && value.trim() ? value.trim() : DEFAULT_GITFLOW[key];
  };
  const sast = isRecord(data.sast) ? data.sast : {};
  return {
    format: FORMAT_PROJECT_FILE,
    platformUrl: asString(data.platformUrl).trim(),
    project: asString(data.project).trim(),
    stack,
    commands: {
      image: asString(commands.image),
      install: stringList(commands.install, []),
      build: stringList(commands.build, []),
      test: stringList(commands.test, []),
      lint: stringList(commands.lint, []),
      publish: stringList(commands.publish, []),
      testReports: stringList(
        commands.testReports,
        STACK_TEST_REPORTS[stack] ?? DEFAULT_TEST_REPORTS,
      ),
      artifacts: stringList(commands.artifacts, []),
    },
    gitflow: {
      main: flow('main'),
      develop: flow('develop'),
      featurePrefix: flow('featurePrefix'),
      releasePrefix: flow('releasePrefix'),
      hotfixPrefix: flow('hotfixPrefix'),
    },
    docs: stringList(data.docs, DEFAULT_DOCS),
    protectedPaths: stringList(data.protectedPaths, []),
    sast: { tool: sast.tool === 'none' ? 'none' : 'semgrep' },
    found: buf !== null,
  };
}

// ---------------------------------------------------------------------------------------------
// Versions
// ---------------------------------------------------------------------------------------------

/**
 * @typedef {'semver' | 'pep440' | 'maven'} VersionFormat
 * @typedef {'release' | 'prerelease' | 'none'} VersionChannel
 */

/**
 * Version syntaxes of `acp version --format`: semantic versioning, PEP 440 (Python) and Maven.
 * @type {readonly VersionFormat[]}
 */
export const VERSION_FORMATS = ['semver', 'pep440', 'maven'];

/**
 * @param {string} value
 * @returns {VersionFormat | null}
 */
function asVersionFormat(value) {
  const format = value.trim().toLowerCase();
  return format === 'semver' || format === 'pep440' || format === 'maven' ? format : null;
}

/**
 * Version format of a stack: PEP 440 for Python, Maven-compatible for Java, SemVer otherwise.
 * @param {string} stack
 * @returns {VersionFormat}
 */
export function defaultVersionFormat(stack) {
  if (stack === 'python') return 'pep440';
  return stack === 'java' ? 'maven' : 'semver';
}

/** Build (run) number variable of each CI system. */
const BUILD_NUMBER_BY_CI = /** @type {Record<string, string[]>} */ ({
  builtin: ['ACP_RUN_NUMBER', 'ACP_RUN_ID'],
  'github-actions': ['GITHUB_RUN_NUMBER'],
  'gitlab-ci': ['CI_PIPELINE_IID'],
  'azure-pipelines': ['BUILD_BUILDID'],
  'bitbucket-pipelines': ['BITBUCKET_BUILD_NUMBER'],
  jenkins: ['BUILD_NUMBER'],
});

/** Build number variables, tried in this order when the CI system is not recognised. */
export const BUILD_NUMBER_VARIABLES = [
  'ACP_RUN_NUMBER',
  'GITHUB_RUN_NUMBER',
  'CI_PIPELINE_IID',
  'BUILD_BUILDID',
  'BITBUCKET_BUILD_NUMBER',
  'BUILD_NUMBER',
];

/**
 * `X.Y.Z` core of a version (`v1.2`, `1.2.3-beta.1`, `1.2.3.4`, `1.7.0-SNAPSHOT`…), or null.
 * @param {string | null | undefined} text
 * @returns {[number, number, number] | null}
 */
export function parseVersionCore(text) {
  const m = /^\s*v?(\d{1,9})(?:\.(\d{1,9}))?(?:\.(\d{1,9}))?/.exec(text ?? '');
  if (!m) return null;
  return [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)];
}

/**
 * Prerelease label of a branch: lowercase alphanumerics and dashes, at most 50 characters.
 * @param {string} branch
 */
export function sanitiseBranch(branch) {
  let label = branch
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  label = label.slice(0, 50).replace(/-+$/, '');
  if (!label) return 'branch';
  return /^\d+$/.test(label) ? `branch-${label}` : label;
}

/**
 * Version to build for a branch (gitflow names of the project):
 * - main → `X.Y.Z` (release);
 * - `release/x.y.z`, `hotfix/x.y.z` → `x.y.z-rc.<build>` (base version when the branch name
 *   holds none);
 * - develop → next minor `X.(Y+1).0-dev.<build>`;
 * - other branches → `X.Y.Z-<sanitised branch>.<build>` (channel none).
 * PEP 440 gives `1.3.0rc42`, `1.3.0.dev42` and `1.2.0.dev42+feature.x`. The Maven format uses
 * the SemVer strings (Maven orders them; `-SNAPSHOT` is never produced).
 * @param {{ base: string | null, branch: string, build: number, gitflow: Gitflow, format?: VersionFormat }} input
 * @returns {{ version: string, channel: VersionChannel }}
 */
export function computeVersion({ base, branch, build, gitflow, format = 'semver' }) {
  const [major, minor, patch] = parseVersionCore(base) ?? [0, 1, 0];
  const core = `${major}.${minor}.${patch}`;
  const pep440 = format === 'pep440';
  if (branch === gitflow.main) return { version: core, channel: 'release' };
  for (const prefix of [gitflow.releasePrefix, gitflow.hotfixPrefix]) {
    if (prefix && branch.startsWith(prefix) && branch.length > prefix.length) {
      const target = parseVersionCore(branch.slice(prefix.length))?.join('.') ?? core;
      const version = pep440 ? `${target}rc${build}` : `${target}-rc.${build}`;
      return { version, channel: 'prerelease' };
    }
  }
  if (branch === gitflow.develop) {
    const next = `${major}.${minor + 1}.0`;
    return {
      version: pep440 ? `${next}.dev${build}` : `${next}-dev.${build}`,
      channel: 'prerelease',
    };
  }
  const label = sanitiseBranch(branch);
  if (pep440)
    return { version: `${core}.dev${build}+${label.replace(/-/g, '.')}`, channel: 'none' };
  return { version: `${core}-${label}.${build}`, channel: 'none' };
}

/**
 * Build number of the CI run (variable of the detected CI system first), or null.
 * @param {Record<string, string | undefined>} env
 * @returns {number | null}
 */
export function buildNumberFromEnv(env) {
  const own = BUILD_NUMBER_BY_CI[detectCi(env).type] ?? [];
  for (const name of [...own, ...BUILD_NUMBER_VARIABLES]) {
    const n = toNonNegativeInt(env[name]);
    if (n !== null) return n;
  }
  return null;
}

/**
 * UTC timestamp `YYYYMMDDHHmmss` used as build number outside CI.
 * @param {Date} date
 */
export function timestampBuildNumber(date) {
  return Number(date.toISOString().replace(/\D/g, '').slice(0, 14));
}

/** @param {string} rootReal */
function versionFromPackageJson(rootReal) {
  const data = readRepoJson(rootReal, 'package.json', LIMITS.configFileBytes);
  return isRecord(data) ? asString(data.version) || null : null;
}

/** @param {string} rootReal */
function versionFromDotnet(rootReal) {
  const projects = walkFiles(rootReal, '', pruneExcluded, { maxEntries: 50_000 })
    .filter((f) => /\.(csproj|fsproj|vbproj)$/i.test(f))
    .sort((a, b) => a.split('/').length - b.split('/').length || (a < b ? -1 : 1));
  for (const rel of ['Directory.Build.props', ...projects]) {
    const text = readRepoText(rootReal, rel, LIMITS.configFileBytes);
    if (!text) continue;
    const props = msbuildProperties(parseXmlTree(text), new Map());
    for (const tag of ['version', 'versionprefix']) {
      const value = props.get(tag) ?? '';
      if (value && !value.includes('$(') && parseVersionCore(value)) return value;
    }
  }
  return null;
}

/** @param {string} rootReal */
function versionFromPom(rootReal) {
  const text = readRepoText(rootReal, 'pom.xml', LIMITS.configFileBytes);
  if (!text) return null;
  const project = childElement(parseXmlTree(text), 'project');
  // The project's own <version>, not the one of <parent>.
  const value = project ? childText(project, 'version') : '';
  return value && !value.includes('${') ? value : null;
}

/** @param {string} rootReal */
function versionFromPyproject(rootReal) {
  const text = readRepoText(rootReal, 'pyproject.toml', LIMITS.configFileBytes);
  if (!text) return null;
  const doc = parseToml(text);
  const project = isRecord(doc.project) ? doc.project : {};
  const tool = isRecord(doc.tool) ? doc.tool : {};
  const poetry = isRecord(tool.poetry) ? tool.poetry : {};
  return asString(project.version) || asString(poetry.version) || null;
}

/** @param {string} rootReal */
function versionFromPubspec(rootReal) {
  const text = readRepoText(rootReal, 'pubspec.yaml', LIMITS.configFileBytes);
  const m = text ? /^version:[ \t]*["']?([^"'\s#]+)/m.exec(text) : null;
  return m?.[1] ?? null;
}

/**
 * Base version from the project manifest of the stack (every known manifest for `other`):
 * package.json, Directory.Build.props / *.csproj, pom.xml, pyproject.toml, pubspec.yaml.
 * @param {string} rootReal
 * @param {string} stack
 */
export function readBaseVersion(rootReal, stack) {
  /** @type {Record<string, (root: string) => string | null>} */
  const readers = {
    node: versionFromPackageJson,
    dotnet: versionFromDotnet,
    java: versionFromPom,
    python: versionFromPyproject,
    flutter: versionFromPubspec,
  };
  const reader = readers[stack];
  const order = reader ? [reader] : stack === 'other' ? Object.values(readers) : [];
  for (const read of order) {
    const value = read(rootReal);
    if (value && parseVersionCore(value)) return value;
  }
  return null;
}

/**
 * Highest `vX.Y.Z` tag, or null.
 * @param {(args: string[]) => string | null} git
 */
export function latestVersionTag(git) {
  const output = git(['tag', '--list', 'v*']);
  if (!output) return null;
  /** @type {[number, number, number] | null} */
  let best = null;
  for (const line of output.split('\n')) {
    const m = /^v(\d{1,9})\.(\d{1,9})\.(\d{1,9})$/.exec(line.trim());
    if (!m) continue;
    /** @type {[number, number, number]} */
    const v = [Number(m[1]), Number(m[2]), Number(m[3])];
    const greater =
      !best ||
      v[0] > best[0] ||
      (v[0] === best[0] && (v[1] > best[1] || (v[1] === best[1] && v[2] > best[2])));
    if (greater) best = v;
  }
  return best ? best.join('.') : null;
}

/**
 * Current branch from git (null when detached or unavailable).
 * @param {(args: string[]) => string | null} git
 */
function gitBranch(git) {
  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'])?.trim();
  return branch && branch !== 'HEAD' ? branch : null;
}

/**
 * @typedef {object} ResolvedVersion
 * @property {string} version
 * @property {VersionChannel} channel
 * @property {VersionFormat} format
 * @property {string} base base version
 * @property {'manifest' | 'tag' | 'default'} baseSource
 * @property {string} branch
 * @property {number} build
 */

/**
 * Version of this run: base version (manifest, else the latest `vX.Y.Z` tag, else 0.1.0),
 * branch (option, CI, git, else `local`), build number (option, CI run number, else a UTC
 * timestamp) and format (option, else by stack).
 * @param {Context} ctx
 * @param {{ build?: number | null, branch?: string | null, format?: VersionFormat | null }} [options]
 * @returns {ResolvedVersion}
 */
export function resolveVersion(ctx, options = {}) {
  const manifest = readBaseVersion(ctx.root, ctx.project.stack);
  const tag = manifest ? null : latestVersionTag(ctx.git);
  const base = manifest ?? tag ?? '0.1.0';
  /** @type {'manifest' | 'tag' | 'default'} */
  const baseSource = manifest ? 'manifest' : tag ? 'tag' : 'default';
  const branch = options.branch || detectCi(ctx.env).branch || gitBranch(ctx.git) || 'local';
  const build = options.build ?? buildNumberFromEnv(ctx.env) ?? timestampBuildNumber(ctx.now());
  const format = options.format ?? defaultVersionFormat(ctx.project.stack);
  const result = computeVersion({ base, branch, build, gitflow: ctx.project.gitflow, format });
  return { ...result, format, base, baseSource, branch, build };
}

// ---------------------------------------------------------------------------------------------
// CI context
// ---------------------------------------------------------------------------------------------

/**
 * @typedef {object} CiInfo
 * @property {string} type `github-actions`, `gitlab-ci`, `azure-pipelines`, `bitbucket-pipelines`, `jenkins`, `builtin` or `unknown`
 * @property {string} runId
 * @property {string | null} runUrl
 * @property {string | null} branch
 * @property {string | null} sha
 * @property {number | null} pullRequest
 */

const FULL_SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/** @param {string | null} ref */
function stripHeads(ref) {
  return ref && ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
}

/** @param {unknown} value */
function toPullRequest(value) {
  const n = toNonNegativeInt(value);
  return n !== null && n >= 1 ? n : null;
}

/**
 * CI context from the environment variables of GitHub Actions, GitLab CI, Azure Pipelines,
 * Bitbucket Pipelines, Jenkins and the built-in runner (git is not used here).
 * @param {Record<string, string | undefined>} env
 * @returns {CiInfo}
 */
export function detectCi(env) {
  const v = (/** @type {string} */ name) => {
    const value = env[name];
    return value && value.trim() ? value.trim() : null;
  };
  if (v('ACP_CI') === 'builtin') {
    return {
      type: 'builtin',
      runId: v('ACP_RUN_ID') ?? '',
      runUrl: v('ACP_RUN_URL'),
      branch: stripHeads(v('ACP_BRANCH')),
      sha: v('ACP_SHA'),
      pullRequest: toPullRequest(v('ACP_PULL_REQUEST')),
    };
  }
  if (v('GITHUB_ACTIONS') === 'true') {
    const runId = v('GITHUB_RUN_ID') ?? '';
    const server = (v('GITHUB_SERVER_URL') ?? 'https://github.com').replace(/\/+$/, '');
    const repository = v('GITHUB_REPOSITORY');
    let sha = v('GITHUB_SHA');
    let pullRequest = null;
    const eventPath = v('GITHUB_EVENT_PATH');
    if (eventPath && (v('GITHUB_EVENT_NAME') ?? '').startsWith('pull_request')) {
      const buf = readBounded(eventPath, LIMITS.eventFileBytes);
      const event = buf ? tryParseJson(decodeText(buf)) : undefined;
      if (isRecord(event)) {
        const pull = isRecord(event.pull_request) ? event.pull_request : {};
        const head = isRecord(pull.head) ? pull.head : {};
        if (typeof head.sha === 'string' && head.sha) sha = head.sha;
        pullRequest = toPullRequest(pull.number ?? event.number);
      }
    }
    if (pullRequest === null) {
      const m = /^refs\/pull\/(\d+)\//.exec(v('GITHUB_REF') ?? '');
      if (m) pullRequest = toPullRequest(m[1]);
    }
    return {
      type: 'github-actions',
      runId,
      runUrl: repository && runId ? `${server}/${repository}/actions/runs/${runId}` : null,
      branch: v('GITHUB_HEAD_REF') ?? v('GITHUB_REF_NAME'),
      sha,
      pullRequest,
    };
  }
  if (v('GITLAB_CI') === 'true') {
    return {
      type: 'gitlab-ci',
      runId: v('CI_PIPELINE_ID') ?? '',
      runUrl: v('CI_PIPELINE_URL'),
      branch:
        v('CI_MERGE_REQUEST_SOURCE_BRANCH_NAME') ??
        v('CI_COMMIT_REF_NAME') ??
        v('CI_COMMIT_BRANCH'),
      // Merged-results pipelines build a merge commit: report on the merge request head.
      sha: v('CI_MERGE_REQUEST_SOURCE_BRANCH_SHA') ?? v('CI_COMMIT_SHA'),
      pullRequest: toPullRequest(v('CI_MERGE_REQUEST_IID')),
    };
  }
  if ((v('TF_BUILD') ?? '').toLowerCase() === 'true') {
    const runId = v('BUILD_BUILDID') ?? '';
    const collection = v('SYSTEM_COLLECTIONURI');
    const teamProject = v('SYSTEM_TEAMPROJECT');
    const runUrl =
      collection && teamProject && runId
        ? `${collection.endsWith('/') ? collection : `${collection}/`}${encodeURIComponent(teamProject)}/_build/results?buildId=${encodeURIComponent(runId)}`
        : null;
    return {
      type: 'azure-pipelines',
      runId,
      runUrl,
      branch: stripHeads(v('SYSTEM_PULLREQUEST_SOURCEBRANCH') ?? v('BUILD_SOURCEBRANCH')),
      // Pull request builds check out a merge commit: report on the pull request head.
      sha: v('SYSTEM_PULLREQUEST_SOURCECOMMITID') ?? v('BUILD_SOURCEVERSION'),
      pullRequest: toPullRequest(
        v('SYSTEM_PULLREQUEST_PULLREQUESTNUMBER') ?? v('SYSTEM_PULLREQUEST_PULLREQUESTID'),
      ),
    };
  }
  const bitbucketBuild = v('BITBUCKET_BUILD_NUMBER');
  if (bitbucketBuild) {
    const repository = v('BITBUCKET_REPO_FULL_NAME');
    return {
      type: 'bitbucket-pipelines',
      runId: bitbucketBuild,
      runUrl: repository
        ? `https://bitbucket.org/${repository}/pipelines/results/${bitbucketBuild}`
        : null,
      branch: v('BITBUCKET_BRANCH'),
      sha: v('BITBUCKET_COMMIT'),
      pullRequest: toPullRequest(v('BITBUCKET_PR_ID')),
    };
  }
  if (v('JENKINS_URL')) {
    const gitBranchName = v('GIT_BRANCH');
    return {
      type: 'jenkins',
      runId: v('BUILD_TAG') ?? v('BUILD_NUMBER') ?? '',
      runUrl: v('BUILD_URL'),
      branch:
        v('CHANGE_BRANCH') ??
        v('BRANCH_NAME') ??
        (gitBranchName ? gitBranchName.replace(/^origin\//, '') : null),
      sha: v('GIT_COMMIT'),
      pullRequest: toPullRequest(v('CHANGE_ID')),
    };
  }
  return { type: 'unknown', runId: '', runUrl: null, branch: null, sha: null, pullRequest: null };
}

/**
 * CI context completed with git (full commit SHA, branch) when the environment lacks them.
 * @param {Record<string, string | undefined>} env
 * @param {(args: string[]) => string | null} git
 * @param {() => Date} [now]
 * @returns {CiInfo}
 */
export function resolveCiContext(env, git, now = () => new Date()) {
  const ci = detectCi(env);
  let sha = ci.sha ? ci.sha.trim().toLowerCase() : null;
  if (sha && !FULL_SHA.test(sha) && /^[0-9a-f]{7,63}$/.test(sha)) {
    const expanded = git(['rev-parse', '--verify', '--quiet', `${sha}^{commit}`])
      ?.trim()
      .toLowerCase();
    if (expanded && FULL_SHA.test(expanded)) sha = expanded;
  }
  if (!sha || !FULL_SHA.test(sha)) {
    const head = git(['rev-parse', 'HEAD'])?.trim().toLowerCase();
    sha = head && FULL_SHA.test(head) ? head : null;
  }
  const branch = ci.branch ?? gitBranch(git);
  const runId = ci.runId || `local-${now().toISOString()}`;
  return {
    type: truncate(ci.type, 40),
    runId: truncate(runId, 200),
    runUrl: ci.runUrl ? truncate(ci.runUrl, 1000) : null,
    branch: branch ? truncate(branch, 250) : null,
    sha,
    pullRequest: ci.pullRequest,
  };
}

// ---------------------------------------------------------------------------------------------
// XML: tolerant scanner (no dependency) and light element tree
// ---------------------------------------------------------------------------------------------

/**
 * @typedef {{ type: 'open', name: string, attrs: Record<string, string>, selfClosing: boolean }
 *   | { type: 'close', name: string }
 *   | { type: 'text', text: string }} XmlEvent
 *
 * @typedef {object} XmlElement
 * @property {string} name local name (namespace prefix removed)
 * @property {Record<string, string>} attrs
 * @property {XmlElement[]} children
 * @property {string} text text content of the element itself (children excluded)
 */

const XML_ENTITIES = /** @type {Record<string, string>} */ ({
  lt: '<',
  gt: '>',
  amp: '&',
  quot: '"',
  apos: "'",
});

/**
 * Decodes the predefined and numeric XML entities; unknown entities are kept.
 * @param {string} text
 */
export function decodeXmlEntities(text) {
  if (!text.includes('&')) return text;
  return text.replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|[a-zA-Z]{2,4});/g, (whole, entity) => {
    const e = /** @type {string} */ (entity);
    if (e.startsWith('#')) {
      const code =
        e.startsWith('#x') || e.startsWith('#X')
          ? parseInt(e.slice(2), 16)
          : parseInt(e.slice(1), 10);
      if (Number.isNaN(code) || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return whole;
      return String.fromCodePoint(code);
    }
    return Object.hasOwn(XML_ENTITIES, e) ? (XML_ENTITIES[e] ?? whole) : whole;
  });
}

/** @param {number} c */
function isXmlSpace(c) {
  return c === 32 || c === 9 || c === 10 || c === 13;
}

/** @param {number} c */
function isXmlNameStart(c) {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 58 || c > 127;
}

/**
 * End of a `<!...>` declaration (DOCTYPE with internal subset, quoted strings).
 * @param {string} xml
 * @param {number} from
 */
function skipDeclaration(xml, from) {
  let depth = 0;
  for (let i = from; i < xml.length; i++) {
    const c = xml.charAt(i);
    if (c === '"' || c === "'") {
      const close = xml.indexOf(c, i + 1);
      if (close === -1) return xml.length;
      i = close;
    } else if (c === '[') depth++;
    else if (c === ']') depth = Math.max(0, depth - 1);
    else if (c === '>' && depth === 0) return i + 1;
  }
  return xml.length;
}

/**
 * Tolerant XML scanner: start and end tags, attributes (double, single or no quotes), text
 * with entities and CDATA sections. Comments, processing instructions and declarations are
 * skipped; malformed input never throws. `onEvent` may return false to stop.
 * @param {string} xml
 * @param {(event: XmlEvent) => void | boolean} onEvent
 * @param {number} [maxEvents]
 */
export function scanXml(xml, onEvent, maxEvents = 10_000_000) {
  const n = xml.length;
  let i = 0;
  let events = 0;
  const emit = (/** @type {XmlEvent} */ event) => {
    events++;
    return onEvent(event) !== false && events < maxEvents;
  };
  while (i < n) {
    const lt = xml.indexOf('<', i);
    if (lt === -1) {
      emit({ type: 'text', text: decodeXmlEntities(xml.slice(i)) });
      return;
    }
    if (lt > i && !emit({ type: 'text', text: decodeXmlEntities(xml.slice(i, lt)) })) return;
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      i = end === -1 ? n : end + 3;
      continue;
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9);
      const text = xml.slice(lt + 9, end === -1 ? n : end);
      i = end === -1 ? n : end + 3;
      if (!emit({ type: 'text', text })) return;
      continue;
    }
    if (xml.startsWith('<?', lt)) {
      const end = xml.indexOf('?>', lt + 2);
      i = end === -1 ? n : end + 2;
      continue;
    }
    if (xml.startsWith('<!', lt)) {
      i = skipDeclaration(xml, lt + 2);
      continue;
    }
    if (xml.charCodeAt(lt + 1) === 47) {
      const end = xml.indexOf('>', lt + 2);
      const name = xml.slice(lt + 2, end === -1 ? n : end).trim();
      i = end === -1 ? n : end + 1;
      if (name && !emit({ type: 'close', name })) return;
      continue;
    }
    if (!isXmlNameStart(xml.charCodeAt(lt + 1))) {
      if (!emit({ type: 'text', text: '<' })) return;
      i = lt + 1;
      continue;
    }
    let j = lt + 1;
    while (j < n) {
      const c = xml.charCodeAt(j);
      if (isXmlSpace(c) || c === 47 || c === 62) break;
      j++;
    }
    const name = xml.slice(lt + 1, j);
    const attrs = /** @type {Record<string, string>} */ (Object.create(null));
    let selfClosing = false;
    while (j < n) {
      while (j < n && isXmlSpace(xml.charCodeAt(j))) j++;
      if (j >= n) break;
      const c = xml.charCodeAt(j);
      if (c === 62) {
        j++;
        break;
      }
      if (c === 47) {
        if (xml.charCodeAt(j + 1) === 62) {
          selfClosing = true;
          j += 2;
          break;
        }
        j++;
        continue;
      }
      const start = j;
      while (j < n) {
        const d = xml.charCodeAt(j);
        if (isXmlSpace(d) || d === 47 || d === 62 || d === 61) break;
        j++;
      }
      const attrName = xml.slice(start, j);
      if (!attrName) {
        j++;
        continue;
      }
      while (j < n && isXmlSpace(xml.charCodeAt(j))) j++;
      let value = '';
      if (xml.charCodeAt(j) === 61) {
        j++;
        while (j < n && isXmlSpace(xml.charCodeAt(j))) j++;
        const q = xml.charCodeAt(j);
        if (q === 34 || q === 39) {
          const close = xml.indexOf(q === 34 ? '"' : "'", j + 1);
          value = xml.slice(j + 1, close === -1 ? n : close);
          j = close === -1 ? n : close + 1;
        } else {
          const valueStart = j;
          while (j < n && !isXmlSpace(xml.charCodeAt(j)) && xml.charCodeAt(j) !== 62) j++;
          value = xml.slice(valueStart, j);
        }
      }
      attrs[attrName] = decodeXmlEntities(value);
    }
    i = j;
    if (!emit({ type: 'open', name, attrs, selfClosing })) return;
  }
}

/** @param {string} name */
function localName(name) {
  const colon = name.indexOf(':');
  return colon === -1 ? name : name.slice(colon + 1);
}

/**
 * Element tree of an XML document (the returned node is the document; mismatched end tags are
 * tolerated).
 * @param {string} xml
 * @param {number} [maxDepth]
 * @returns {XmlElement}
 */
export function parseXmlTree(xml, maxDepth = 256) {
  /** @type {XmlElement} */
  const doc = { name: '#document', attrs: {}, children: [], text: '' };
  /** @type {XmlElement[]} */
  const stack = [doc];
  scanXml(xml, (event) => {
    const top = stack[stack.length - 1] ?? doc;
    if (event.type === 'open') {
      /** @type {XmlElement} */
      const element = { name: localName(event.name), attrs: event.attrs, children: [], text: '' };
      top.children.push(element);
      if (!event.selfClosing && stack.length < maxDepth) stack.push(element);
    } else if (event.type === 'close') {
      const name = localName(event.name);
      for (let k = stack.length - 1; k > 0; k--) {
        if (stack[k]?.name === name) {
          stack.length = k;
          break;
        }
      }
    } else if (top !== doc) {
      top.text += event.text;
    }
  });
  return doc;
}

/**
 * @param {XmlElement} element
 * @param {string} name
 */
function childElement(element, name) {
  return element.children.find((c) => c.name === name);
}

/**
 * @param {XmlElement} element
 * @param {string} name
 */
function childElements(element, name) {
  return element.children.filter((c) => c.name === name);
}

/**
 * @param {XmlElement} element
 * @param {string} name
 */
function childText(element, name) {
  return childElement(element, name)?.text.trim() ?? '';
}

/**
 * Every descendant element with this local name (depth-first, bounded).
 * @param {XmlElement} element
 * @param {string} name
 * @returns {XmlElement[]}
 */
function descendants(element, name) {
  /** @type {XmlElement[]} */
  const out = [];
  /** @type {XmlElement[]} */
  const stack = [...element.children].reverse();
  while (stack.length > 0 && out.length < 1_000_000) {
    const el = stack.pop();
    if (!el) break;
    if (el.name === name) out.push(el);
    for (let k = el.children.length - 1; k >= 0; k--) {
      const child = el.children[k];
      if (child) stack.push(child);
    }
  }
  return out;
}

/**
 * Local name of the first element of an XML document ('' when none).
 * @param {string} xml
 */
function xmlRootName(xml) {
  let name = '';
  scanXml(xml, (event) => {
    if (event.type === 'open') {
      name = localName(event.name);
      return false;
    }
    return true;
  });
  return name;
}

// ---------------------------------------------------------------------------------------------
// TOML (minimal, tolerant): pyproject.toml, poetry.lock, uv.lock, Cargo.lock, Pipfile…
// ---------------------------------------------------------------------------------------------

/**
 * @typedef {{ s: string, i: number }} Cursor
 */

/** @param {Cursor} p */
function tomlSkipSpaces(p) {
  while (p.i < p.s.length && (p.s.charAt(p.i) === ' ' || p.s.charAt(p.i) === '\t')) p.i++;
}

/** @param {Cursor} p */
function tomlSkipToEol(p) {
  const nl = p.s.indexOf('\n', p.i);
  p.i = nl === -1 ? p.s.length : nl + 1;
}

/** Spaces, newlines and comments. @param {Cursor} p */
function tomlSkipBlank(p) {
  for (;;) {
    tomlSkipSpaces(p);
    const c = p.s.charAt(p.i);
    if (c === '#') tomlSkipToEol(p);
    else if (c === '\n' || c === '\r') p.i++;
    else return;
  }
}

/**
 * @param {string} raw
 */
function tomlUnescape(raw) {
  return raw.replace(/\\(u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|[btnfr"\\])/g, (whole, esc) => {
    const e = /** @type {string} */ (esc);
    switch (e.charAt(0)) {
      case 'b':
        return '\b';
      case 't':
        return '\t';
      case 'n':
        return '\n';
      case 'f':
        return '\f';
      case 'r':
        return '\r';
      case 'u':
      case 'U': {
        const code = parseInt(e.slice(1), 16);
        return code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)
          ? String.fromCodePoint(code)
          : whole;
      }
      default:
        return e;
    }
  });
}

/**
 * @param {Cursor} p
 * @returns {string}
 */
function tomlString(p) {
  const s = p.s;
  if (s.startsWith('"""', p.i) || s.startsWith("'''", p.i)) {
    const quote = s.slice(p.i, p.i + 3);
    const end = s.indexOf(quote, p.i + 3);
    if (end === -1) throw new Error('unterminated string');
    let raw = s.slice(p.i + 3, end);
    p.i = end + 3;
    while (s.charAt(p.i) === quote.charAt(0)) {
      raw += quote.charAt(0);
      p.i++;
    }
    raw = raw.replace(/^\r?\n/, '');
    return quote === '"""' ? tomlUnescape(raw.replace(/\\\r?\n\s*/g, '')) : raw;
  }
  const quote = s.charAt(p.i);
  let j = p.i + 1;
  while (j < s.length && s.charAt(j) !== quote && s.charAt(j) !== '\n') {
    if (quote === '"' && s.charAt(j) === '\\') j++;
    j++;
  }
  if (s.charAt(j) !== quote) throw new Error('unterminated string');
  const raw = s.slice(p.i + 1, j);
  p.i = j + 1;
  return quote === '"' ? tomlUnescape(raw) : raw;
}

/**
 * @param {Cursor} p
 * @returns {string[]}
 */
function tomlKeyPath(p) {
  /** @type {string[]} */
  const keys = [];
  for (;;) {
    tomlSkipSpaces(p);
    const c = p.s.charAt(p.i);
    if (c === '"' || c === "'") keys.push(tomlString(p));
    else {
      const m = /^[A-Za-z0-9_-]+/.exec(p.s.slice(p.i, p.i + 256));
      if (!m) throw new Error('invalid key');
      keys.push(m[0]);
      p.i += m[0].length;
    }
    tomlSkipSpaces(p);
    if (p.s.charAt(p.i) !== '.') return keys;
    p.i++;
  }
}

/**
 * @param {Cursor} p
 * @param {number} depth
 * @returns {unknown}
 */
function tomlValue(p, depth) {
  if (depth > 32) throw new Error('nesting too deep');
  const s = p.s;
  const c = s.charAt(p.i);
  if (c === '"' || c === "'") return tomlString(p);
  if (c === '[') {
    p.i++;
    /** @type {unknown[]} */
    const items = [];
    for (;;) {
      tomlSkipBlank(p);
      if (s.charAt(p.i) === ']') {
        p.i++;
        return items;
      }
      items.push(tomlValue(p, depth + 1));
      tomlSkipBlank(p);
      if (s.charAt(p.i) === ',') p.i++;
      else if (s.charAt(p.i) !== ']') throw new Error('invalid array');
    }
  }
  if (c === '{') {
    p.i++;
    const table = dict();
    for (;;) {
      tomlSkipBlank(p);
      if (s.charAt(p.i) === '}') {
        p.i++;
        return table;
      }
      const keys = tomlKeyPath(p);
      tomlSkipSpaces(p);
      if (s.charAt(p.i) !== '=') throw new Error('expected =');
      p.i++;
      tomlSkipSpaces(p);
      tomlSet(table, keys, tomlValue(p, depth + 1));
      tomlSkipBlank(p);
      if (s.charAt(p.i) === ',') p.i++;
      else if (s.charAt(p.i) !== '}') throw new Error('invalid inline table');
    }
  }
  const m = /^[^\s,\]}#]+/.exec(s.slice(p.i, p.i + 256));
  if (!m) throw new Error('invalid value');
  p.i += m[0].length;
  const token = m[0];
  if (token === 'true') return true;
  if (token === 'false') return false;
  const num = Number(token.replace(/_/g, ''));
  return /^[+-]?(?:\d[\d_]*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(token) && Number.isFinite(num)
    ? num
    : token;
}

/**
 * Table at `keys` (created when missing; arrays of tables resolve to their last element).
 * @param {Record<string, unknown>} root
 * @param {string[]} keys
 */
function tomlTable(root, keys) {
  let table = root;
  for (const key of keys) {
    let next = table[key];
    if (Array.isArray(next)) next = next[next.length - 1];
    if (!isRecord(next)) {
      next = dict();
      table[key] = next;
    }
    table = /** @type {Record<string, unknown>} */ (next);
  }
  return table;
}

/**
 * @param {Record<string, unknown>} table
 * @param {string[]} keys
 * @param {unknown} value
 */
function tomlSet(table, keys, value) {
  const last = keys[keys.length - 1];
  if (last === undefined) return;
  tomlTable(table, keys.slice(0, -1))[last] = value;
}

/**
 * Minimal TOML reader: tables, arrays of tables, dotted and quoted keys, strings (basic,
 * literal, multi-line), numbers, booleans, arrays and inline tables. Invalid lines are skipped.
 * @param {string} text
 * @returns {Record<string, unknown>}
 */
export function parseToml(text) {
  const root = dict();
  let table = root;
  /** @type {Cursor} */
  const p = { s: text, i: 0 };
  while (p.i < p.s.length) {
    tomlSkipBlank(p);
    if (p.i >= p.s.length) break;
    try {
      if (p.s.charAt(p.i) === '[') {
        const isArray = p.s.charAt(p.i + 1) === '[';
        p.i += isArray ? 2 : 1;
        const keys = tomlKeyPath(p);
        tomlSkipSpaces(p);
        const close = isArray ? ']]' : ']';
        if (!p.s.startsWith(close, p.i)) throw new Error('invalid table header');
        p.i += close.length;
        if (isArray) {
          const parent = tomlTable(root, keys.slice(0, -1));
          const last = keys[keys.length - 1] ?? '';
          const list = Array.isArray(parent[last]) ? /** @type {unknown[]} */ (parent[last]) : [];
          parent[last] = list;
          table = dict();
          list.push(table);
        } else {
          table = tomlTable(root, keys);
        }
      } else {
        const keys = tomlKeyPath(p);
        tomlSkipSpaces(p);
        if (p.s.charAt(p.i) !== '=') throw new Error('expected =');
        p.i++;
        tomlSkipSpaces(p);
        tomlSet(table, keys, tomlValue(p, 0));
      }
      tomlSkipSpaces(p);
      const c = p.s.charAt(p.i);
      if (c === '#') tomlSkipToEol(p);
      else if (c !== '\n' && c !== '\r' && p.i < p.s.length) throw new Error('unexpected content');
    } catch {
      tomlSkipToEol(p);
    }
  }
  return root;
}

// ---------------------------------------------------------------------------------------------
// YAML (lock-file subset): pnpm-lock.yaml, yarn berry, pubspec.lock
// ---------------------------------------------------------------------------------------------

/**
 * @param {string} text quoted or plain scalar
 */
function yamlScalar(text) {
  const t = text.trim();
  if (t.startsWith('"')) {
    const end = t.lastIndexOf('"');
    const inner = end > 0 ? t.slice(1, end) : t.slice(1);
    return inner.replace(/\\(["\\/nt]|u[0-9a-fA-F]{4})/g, (_whole, esc) => {
      const e = /** @type {string} */ (esc);
      if (e === 'n') return '\n';
      if (e === 't') return '\t';
      if (e.startsWith('u')) return String.fromCharCode(parseInt(e.slice(1), 16));
      return e;
    });
  }
  if (t.startsWith("'")) {
    const end = t.lastIndexOf("'");
    return (end > 0 ? t.slice(1, end) : t.slice(1)).replace(/''/g, "'");
  }
  const comment = t.search(/\s#/);
  return (comment === -1 ? t : t.slice(0, comment)).trim();
}

/**
 * Splits `key: rest` (quoted or plain key), or null.
 * @param {string} content
 * @returns {{ key: string, rest: string } | null}
 */
function yamlSplitKey(content) {
  const q = content.charAt(0);
  if (q === '"' || q === "'") {
    let j = 1;
    while (j < content.length) {
      const c = content.charAt(j);
      if (q === '"' && c === '\\') j += 2;
      else if (q === "'" && c === "'" && content.charAt(j + 1) === "'") j += 2;
      else if (c === q) break;
      else j++;
    }
    if (j >= content.length) return null;
    const after = content.slice(j + 1).trimStart();
    if (!after.startsWith(':')) return null;
    const rest = after.slice(1);
    if (rest && !/^\s/.test(rest)) return null;
    return { key: yamlScalar(content.slice(0, j + 1)), rest: rest.trim() };
  }
  let idx = content.indexOf(': ');
  if (idx === -1 && content.endsWith(':')) idx = content.length - 1;
  if (idx <= 0) return null;
  return { key: content.slice(0, idx).trim(), rest: content.slice(idx + 1).trim() };
}

/**
 * Minimal YAML reader for lock files: block mappings by indentation with plain or quoted keys
 * and scalars (all values stay strings). Sequences, block scalars and anchors are skipped;
 * flow collections stay raw strings. Objects have a null prototype.
 * @param {string} text
 * @returns {Record<string, unknown>}
 */
export function parseYamlLite(text) {
  const root = dict();
  /** @type {Array<{ indent: number, node: Record<string, unknown> }>} */
  const stack = [{ indent: -1, node: root }];
  let skipDeeperThan = -1;
  for (const raw of text.split('\n')) {
    const line = stripCr(raw);
    let indent = 0;
    while (indent < line.length && line.charCodeAt(indent) === 32) indent++;
    const content = line.slice(indent);
    if (!content || content.startsWith('#')) continue;
    if (skipDeeperThan >= 0) {
      if (indent > skipDeeperThan) continue;
      skipDeeperThan = -1;
    }
    if (indent === 0 && (content.startsWith('---') || content.startsWith('...'))) continue;
    if (content === '-' || content.startsWith('- ')) {
      skipDeeperThan = indent;
      continue;
    }
    const kv = yamlSplitKey(content);
    if (!kv) continue;
    while (stack.length > 1 && (stack[stack.length - 1]?.indent ?? -1) >= indent) stack.pop();
    const parent = stack[stack.length - 1]?.node ?? root;
    if (kv.rest === '' || /^&\S+$/.test(kv.rest)) {
      const child = dict();
      parent[kv.key] = child;
      stack.push({ indent, node: child });
    } else if (/^[|>][-+0-9]*(?:\s+#.*)?$/.test(kv.rest)) {
      parent[kv.key] = '';
      skipDeeperThan = indent;
    } else {
      parent[kv.key] = yamlScalar(kv.rest);
    }
  }
  return root;
}

// ---------------------------------------------------------------------------------------------
// Secret scanner
// ---------------------------------------------------------------------------------------------

/**
 * @typedef {object} TokenRule
 * @property {string} id
 * @property {RegExp} re global; capture group 1 is the secret value
 *
 * @typedef {{ ruleId: string, line: number, value: string }} SecretMatch
 * @typedef {{ ruleId: string, path: string, line: number | null, secretHash: string }} SecretFinding
 * @typedef {{ hashes: Set<string>, pairs: Array<{ rule: string, path: string }> }} SecretAllowlist
 */

/** Lines containing this marker are never reported. */
export const SECRET_ALLOW_MARKER = 'acp:allow-secret';
/**
 * The marker written in repositories until 8.3 (before the rename to Agentic Company Platform):
 * still honoured, so that the lines it allows stay allowed.
 */
export const LEGACY_SECRET_ALLOW_MARKER = 'asf:allow-secret'; // acp-rename: keep

/**
 * Token formats recognised anywhere in a line (value = group 1). Every pattern is linear-time:
 * literal prefixes, bounded repetitions of single character classes, no nested quantifier,
 * one-character look-arounds (test/secrets.test.ts runs each one on adversarial inputs).
 * @type {TokenRule[]}
 */
export const TOKEN_RULES = [
  // The platform's own tokens (version 8.4): the current prefixes, and those retired by the rename
  // to Agentic Company Platform (refused by the platform, but secrets until revoked).
  {
    id: 'acp-platform-token',
    re: /(?<![A-Za-z0-9_])(acp[pcd]?_[A-Za-z0-9_-]{43})(?![A-Za-z0-9_-])/g,
  },
  {
    id: 'acp-retired-token',
    re: /(?<![A-Za-z0-9_])(asf[pcd]?_[A-Za-z0-9_-]{43})(?![A-Za-z0-9_-])/g, // acp-rename: keep
  },
  { id: 'aws-access-key-id', re: /(?<![A-Za-z0-9])((?:AKIA|ASIA)[A-Z0-9]{16})(?![A-Za-z0-9])/g },
  {
    id: 'github-token',
    re: /(?<![A-Za-z0-9_])((?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{82,255})(?![A-Za-z0-9_])/g,
  },
  {
    id: 'gitlab-token',
    re: /(?<![A-Za-z0-9_-])((?:glpat|gldt|glrt|glptt|gloas)-[A-Za-z0-9_.-]{20,300})(?![A-Za-z0-9_.-])/g,
  },
  {
    id: 'slack-token',
    re: /(?<![A-Za-z0-9_-])(xox[abprs]-(?=[A-Za-z0-9-]{0,250}\d)[A-Za-z0-9-]{10,250})(?![A-Za-z0-9-])/g,
  },
  {
    id: 'slack-webhook',
    re: /(https:\/\/hooks\.slack\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9_/+-]{20,250})/g,
  },
  {
    id: 'stripe-secret-key',
    re: /(?<![A-Za-z0-9_])((?:sk|rk)_live_[A-Za-z0-9]{20,247})(?![A-Za-z0-9])/g,
  },
  { id: 'google-api-key', re: /(?<![A-Za-z0-9_-])(AIza[0-9A-Za-z_-]{35})(?![0-9A-Za-z_-])/g },
  { id: 'azure-storage-key', re: /AccountKey=([A-Za-z0-9+/]{80,100}==)/g },
  { id: 'npm-token', re: /(?<![A-Za-z0-9_])(npm_[A-Za-z0-9]{36})(?![A-Za-z0-9])/g },
  {
    id: 'pypi-token',
    re: /(?<![A-Za-z0-9_-])(pypi-(?:AgEIcHlwaS5vcmc|AgENdGVzdC5weXBpLm9yZw)[A-Za-z0-9_-]{50,1000})(?![A-Za-z0-9_-])/g,
  },
  {
    id: 'sendgrid-key',
    re: /(?<![A-Za-z0-9_-])(SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43})(?![A-Za-z0-9_-])/g,
  },
  { id: 'twilio-api-key', re: /(?<![A-Za-z0-9])(SK[0-9a-f]{32})(?![A-Za-z0-9])/g },
  {
    id: 'anthropic-key',
    re: /(?<![A-Za-z0-9_-])(sk-ant-[A-Za-z0-9_-]{32,250})(?![A-Za-z0-9_-])/g,
  },
  {
    id: 'openai-key',
    re: /(?<![A-Za-z0-9_-])(sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{40,250}|sk-[A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20})(?![A-Za-z0-9_-])/g,
  },
];

/**
 * JSON Web Tokens: reported only when assigned to a secret-looking name or sent as a `Bearer`
 * credential (signed sample tokens are common in documentation and tests).
 */
export const JWT_PATTERN =
  /(?<![A-Za-z0-9_-])(eyJ[A-Za-z0-9_-]{10,4000}\.eyJ[A-Za-z0-9_-]{10,8000}\.[A-Za-z0-9_-]{10,4000})(?![A-Za-z0-9_-])/g;

/** Ids of every secret rule (token formats, JWT, keyword rules and private keys). */
export const SECRET_RULE_IDS = [
  ...TOKEN_RULES.map((r) => r.id),
  'jwt',
  'aws-secret-access-key',
  'private-key',
  'generic-secret',
];

/**
 * SHA-256 of public, well-known development values that are not secrets (Azurite / storage
 * emulator account key).
 */
const WELL_KNOWN_PUBLIC_VALUES = new Set([
  '0011cc25eb4320717494d2703e8cba85743e71b500283c21c8b88147992f9059',
]);

const PRIVATE_KEY_BEGIN = /-{5}BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-{5}/;
const PRIVATE_KEY_END = /-{5}END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-{5}/;

/** Placeholders in documented token formats (`ghp_xxxx…`, AWS `…EXAMPLE` keys). */
const TOKEN_PLACEHOLDER = /example|placeholder|redacted|x{5}|\$\{|\{\{|<[^>]{0,64}>/i;

/**
 * Placeholders and indirections of keyword assignments: `changeme`, `xxx`, `${VAR}`,
 * `<secret>`, `{{ template }}`, `$(command)`, SOPS (`ENC[…]`) and Vault references…
 */
const VALUE_PLACEHOLDER =
  /changeme|change[-_ ]me|example|placeholder|redacted|dummy|sample|your[-_ ]|xxx|\*{3}|\.{3}|<[^>]{0,64}>|\$\{|\{\{|\}\}|%\(|\$\(|#\{|insert[-_ ]|replace[-_ ]?me|todo|fixme|not[-_ ]?a[-_ ]?real|(?:dev|test|e2e|ci|local|demo)[-_]only|^ENC\[|^vault:|^(?:arn|ref\+[a-z]{2,10}):/i;

/** Last words of key names that describe a secret without holding it (`passwordField`…). */
const NON_SECRET_KEY_SUFFIXES = new Set(
  (
    'url uri urls endpoint path file files dir name names type types label hint placeholder ' +
    'field header prefix suffix format pattern regex policy length env var id ids hash count ' +
    'expiry expires expiration ttl timeout enabled required mode kind version provider method ' +
    'location ref description message error title help min max rule rules variable variables ' +
    'scope scopes issuer audience algorithm'
  ).split(' '),
);

/** Words of key names holding a secret (`DB_PASSWORD`, `clientSecret`, `api_token`…). */
const SECRET_KEY_WORDS = new Set(
  (
    'password passwd passphrase pwd pass secret secrets token tokens apikey apitoken accesstoken ' +
    'authtoken clientsecret secretkey privatetoken jwt credential credentials'
  ).split(' '),
);

/** Additional words of key names that hold a token value (`Authorization`, `session`…). */
const TOKEN_KEY_WORDS = new Set('auth authorization bearer session cookie'.split(' '));

/**
 * Words of an identifier (`db.adminPassword` → db, admin, password).
 * @param {string} key
 */
function keyWords(key) {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/**
 * Whether a key name designates a secret value (password, secret, token, API key…); with
 * `forToken`, also the names that carry tokens (`Authorization`, `session`, `auth`).
 * @param {string} key
 * @param {boolean} [forToken]
 */
export function isSecretKeyName(key, forToken = false) {
  const words = keyWords(key);
  const last = words[words.length - 1] ?? '';
  if (NON_SECRET_KEY_SUFFIXES.has(last)) return false;
  if (words.some((w) => SECRET_KEY_WORDS.has(w) || (forToken && TOKEN_KEY_WORDS.has(w)))) {
    return true;
  }
  for (let i = 0; i + 1 < words.length; i++) {
    if (words[i] === 'api' && words[i + 1] === 'key') return true;
  }
  return /password|passwd/.test(key.toLowerCase());
}

/**
 * Whether a literal assigned to a secret key looks like a real secret: 12 to 512 characters,
 * Shannon entropy >= 3.5, no placeholder, environment lookup, sentence, URL or file path.
 * @param {string} value
 */
export function looksLikeSecretValue(value) {
  const length = [...value].length;
  if (length < 12 || length > 512) return false;
  if (/\s/.test(value)) return false;
  if (/^(?:https?:\/\/|\/|\.{1,2}\/|~\/)/.test(value)) return false;
  if (/^(.)\1+$/.test(value)) return false;
  if (/^\$[A-Za-z_]\w*$|^%[A-Za-z_]\w*%$|^\$env:[A-Za-z_]\w*$/i.test(value)) return false;
  // Names rather than values: environment variables (`REGISTRY_TOKEN`), identifiers made of
  // lowercase words (`x-api-token-auth`, `oauth.token.header`).
  if (/^[A-Z][A-Z0-9_]*$/.test(value) || /^[a-z]+(?:[-_.][a-z]+)+$/.test(value)) return false;
  if (VALUE_PLACEHOLDER.test(value)) return false;
  return shannonEntropy(value) >= 3.5;
}

/**
 * @param {string} value
 * @param {number} minEntropy
 */
function looksLikeToken(value, minEntropy) {
  return !TOKEN_PLACEHOLDER.test(value) && shannonEntropy(value) >= minEntropy;
}

/** AWS secret access keys: 40 base64 characters assigned to a name with "aws" and "secret". */
const AWS_SECRET_ASSIGNMENT =
  /(?<![\w$.-])([A-Za-z_][\w.-]{0,80})["']?[ \t]{0,4}(?::=|=>|[:=])[ \t]{0,4}["']?([A-Za-z0-9/+=]{40})(?![A-Za-z0-9/+=])/g;

/** Key and operator before a quoted literal (`password = "`, `"apiKey": '`, `$token = \``). */
const GENERIC_ASSIGNMENT =
  /(?<![\w$.-])([A-Za-z_$][\w$.-]{0,80})["'`]?[ \t]{0,4}(?::=|=>|\?\?=|\|\|=|[:=])[ \t]{0,4}(["'`])/g;

/** Key and operator just before a value (end of the text that precedes it). */
const KEY_BEFORE_VALUE =
  /(?<![\w$.-])([A-Za-z_$][\w$.-]{0,80})["'`]?[ \t]{0,4}(?::=|=>|\?\?=|\|\|=|[:=])[ \t]{0,4}["'`]?$/;

/**
 * Unquoted assignment of a configuration file: `KEY=value`, `export KEY=value`,
 * `ENV KEY=value`, `- KEY=value`, `key: value` (YAML), with an optional ` # comment`. Values
 * starting with a quote or a YAML indicator (`|`, `>`, `&`, `*`, `!`, `{`, `[`) are left out.
 */
const UNQUOTED_ASSIGNMENT =
  /^[ \t]*(?:export[ \t]+|ENV[ \t]+|ARG[ \t]+|-[ \t]+)?([A-Za-z_][\w.-]{0,80})[ \t]*[=:][ \t]*([^\s"'`#|>&*!{[]\S{0,511})(?:[ \t]+#.*|[ \t]*)$/;

/** File names and extensions where unquoted assignments are scanned. */
const CONFIG_EXTENSIONS = new Set('env properties ini cfg conf yaml yml sh bash zsh'.split(' '));

/**
 * Whether a file holds `key = value` configuration with unquoted values (`.env*`, YAML,
 * properties, INI, shell scripts, Dockerfiles, `.npmrc`, `.pypirc`).
 * @param {string} path
 */
export function isConfigFile(path) {
  const base = posix.basename(path).toLowerCase();
  return (
    base === '.env' ||
    base.startsWith('.env.') ||
    base === 'dockerfile' ||
    base.startsWith('dockerfile.') ||
    base.endsWith('.dockerfile') ||
    base === '.npmrc' ||
    base === '.pypirc' ||
    CONFIG_EXTENSIONS.has(extensionOf(base))
  );
}

/**
 * Content of the quoted literal starting at `start` (after the opening quote), or null when
 * it does not close on the line.
 * @param {string} line
 * @param {number} start
 * @param {string} quote
 */
function quotedLiteral(line, start, quote) {
  let value = '';
  for (let i = start; i < line.length && i - start <= 1024; i++) {
    const c = line.charAt(i);
    if (c === '\\') {
      value += line.charAt(i + 1);
      i++;
    } else if (c === quote) {
      return { value, end: i + 1 };
    } else {
      value += c;
    }
  }
  return null;
}

/**
 * Secrets of one line (without private keys, which span several lines).
 * @param {string} line
 * @param {boolean} configLike scan unquoted `key = value` assignments too
 * @returns {Array<{ ruleId: string, value: string }>}
 */
function secretsInLine(line, configLike) {
  /** @type {Array<{ ruleId: string, value: string }>} */
  const found = [];
  for (const rule of TOKEN_RULES) {
    for (const m of line.matchAll(rule.re)) {
      const value = (m[1] ?? m[0]).replace(/\.+$/, '');
      if (looksLikeToken(value, 2)) found.push({ ruleId: rule.id, value });
    }
  }
  const overlaps = (/** @type {string} */ value) =>
    found.some((f) => f.value.includes(value) || value.includes(f.value));
  for (const m of line.matchAll(JWT_PATTERN)) {
    const value = m[1] ?? '';
    const before = line.slice(Math.max(0, m.index - 120), m.index);
    const key = KEY_BEFORE_VALUE.exec(before)?.[1]?.replace(/^\$/, '');
    const credential =
      /\bbearer[ \t]+$/i.test(before) || (key !== undefined && isSecretKeyName(key, true));
    if (credential && !overlaps(value)) found.push({ ruleId: 'jwt', value });
  }
  for (const m of line.matchAll(AWS_SECRET_ASSIGNMENT)) {
    const key = (m[1] ?? '').toLowerCase();
    const value = m[2] ?? '';
    if (
      key.includes('aws') &&
      key.includes('secret') &&
      looksLikeToken(value, 3) &&
      !VALUE_PLACEHOLDER.test(value) &&
      !overlaps(value)
    ) {
      found.push({ ruleId: 'aws-secret-access-key', value });
    }
  }
  /**
   * @param {string} key
   * @param {string} value
   */
  const generic = (key, value) => {
    const isJwt = /^eyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{10,}$/.test(value);
    if (!isJwt && isSecretKeyName(key) && looksLikeSecretValue(value) && !overlaps(value)) {
      found.push({ ruleId: 'generic-secret', value });
    }
  };
  GENERIC_ASSIGNMENT.lastIndex = 0;
  for (let m = GENERIC_ASSIGNMENT.exec(line); m; m = GENERIC_ASSIGNMENT.exec(line)) {
    const literal = quotedLiteral(line, m.index + m[0].length, m[2] ?? '"');
    if (!literal) continue;
    GENERIC_ASSIGNMENT.lastIndex = literal.end;
    generic((m[1] ?? '').replace(/^\$/, ''), literal.value);
  }
  if (configLike) {
    const m = UNQUOTED_ASSIGNMENT.exec(line);
    if (m) generic(m[1] ?? '', m[2] ?? '');
  }
  return found;
}

/**
 * Normalised body of a PEM block: escaped newlines and string concatenation operators
 * (`'…' +`) removed, header lines (`Proc-Type:`…) dropped, base64 characters only.
 * @param {string} block
 */
function pemBody(block) {
  return block
    .replace(/\\r/g, '')
    .replace(/\\n/g, '\n')
    .replace(/[ \t]+\+[ \t]*$/gm, '')
    .replace(/^[ \t]*\+[ \t]+/gm, '')
    .split('\n')
    .filter((l) => !l.includes(':'))
    .join('')
    .replace(/[^A-Za-z0-9+/=]/g, '');
}

/**
 * Body of the private key starting at `lines[start]` (after the BEGIN marker) and the index of
 * its END line; an empty body when there is no END marker within 200 lines.
 * @param {string[]} lines
 * @param {number} start
 * @param {number} column
 */
function privateKeyBlock(lines, start, column) {
  const first = stripCr(lines[start] ?? '').slice(column);
  const sameLine = first.search(PRIVATE_KEY_END);
  if (sameLine >= 0) return { body: pemBody(first.slice(0, sameLine)), endLine: start };
  let collected = first;
  for (let k = start + 1; k < lines.length && k <= start + 200 && collected.length < 64 * KB; k++) {
    const line = stripCr(lines[k] ?? '');
    const end = line.search(PRIVATE_KEY_END);
    if (end >= 0) return { body: pemBody(`${collected}\n${line.slice(0, end)}`), endLine: k };
    collected += `\n${line}`;
  }
  return { body: '', endLine: start };
}

/**
 * Secrets of a text. Values are returned for hashing only: never print nor upload them.
 * @param {string} text
 * @param {string} [path] file path: unquoted assignments are scanned in configuration files
 * @param {boolean} [configLike] scan unquoted assignments whatever the path (redaction)
 * @returns {SecretMatch[]}
 */
export function findSecretsInText(text, path = '', configLike = path !== '' && isConfigFile(path)) {
  const lines = text.split('\n');
  /** @type {SecretMatch[]} */
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = stripCr(lines[i] ?? '');
    if (!line || line.includes(SECRET_ALLOW_MARKER) || line.includes(LEGACY_SECRET_ALLOW_MARKER))
      continue;
    const begin = PRIVATE_KEY_BEGIN.exec(line);
    if (begin) {
      const block = privateKeyBlock(lines, i, begin.index + begin[0].length);
      if (block.body.length >= 64 && looksLikeToken(block.body, 3)) {
        out.push({ ruleId: 'private-key', line: i + 1, value: block.body });
      }
      if (block.endLine > i) {
        i = block.endLine;
        continue;
      }
    }
    for (const f of secretsInLine(line, configLike)) {
      out.push({ ruleId: f.ruleId, line: i + 1, value: f.value });
    }
  }
  return out;
}

/**
 * Every regular expression of the secret scanner, for the linear-time tests.
 * @type {Readonly<Record<string, RegExp>>}
 */
export const SECRET_PATTERNS = Object.freeze({
  ...Object.fromEntries(TOKEN_RULES.map((r) => [r.id, r.re])),
  jwt: JWT_PATTERN,
  awsSecretAssignment: AWS_SECRET_ASSIGNMENT,
  genericAssignment: GENERIC_ASSIGNMENT,
  keyBeforeValue: KEY_BEFORE_VALUE,
  unquotedAssignment: UNQUOTED_ASSIGNMENT,
  privateKeyBegin: PRIVATE_KEY_BEGIN,
  privateKeyEnd: PRIVATE_KEY_END,
  tokenPlaceholder: TOKEN_PLACEHOLDER,
  valuePlaceholder: VALUE_PLACEHOLDER,
});

/**
 * Replaces detected secret values by `[REDACTED]` (failure messages, SARIF messages, docs).
 * @param {string} text
 */
export function redactSecrets(text) {
  if (!text) return text;
  const values = new Set(findSecretsInText(text, '', true).map((m) => m.value));
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const begin = PRIVATE_KEY_BEGIN.exec(line);
    if (!begin) continue;
    const block = privateKeyBlock(lines, i, begin.index + begin[0].length);
    if (block.body.length < 64) continue;
    if (block.endLine === i) {
      const end = line.search(PRIVATE_KEY_END);
      lines[i] =
        `${line.slice(0, begin.index + begin[0].length)}[REDACTED]${end >= 0 ? line.slice(end) : ''}`;
    } else {
      for (let k = i + 1; k < block.endLine; k++) lines[k] = '[REDACTED]';
      i = block.endLine;
    }
  }
  let out = lines.join('\n');
  for (const value of [...values].sort((a, b) => b.length - a.length)) {
    if (value.length >= 8) out = out.split(value).join('[REDACTED]');
  }
  return out;
}

/**
 * `.acp/secrets-allowlist`: one entry per line, `#` comments:
 * - `ruleId:path-glob` allows a rule (a `*` glob of rule ids) in matching files;
 * - `path-glob` alone allows every rule in matching files;
 * - `sha256:<64 hex>` (or the 64 hex digits alone) allows one value wherever it appears.
 * @param {string} text
 * @returns {SecretAllowlist}
 */
export function parseSecretAllowlist(text) {
  /** @type {SecretAllowlist} */
  const allowlist = { hashes: new Set(), pairs: [] };
  for (const raw of text.split('\n')) {
    const line = raw.replace(/(?:^|\s)#.*$/, '').trim();
    if (!line) continue;
    const hash = /^(?:sha256:)?([0-9a-fA-F]{64})$/i.exec(line);
    if (hash) {
      allowlist.hashes.add((hash[1] ?? '').toLowerCase());
      continue;
    }
    const colon = line.indexOf(':');
    if (colon > 0) {
      allowlist.pairs.push({
        rule: line.slice(0, colon).trim(),
        path: line.slice(colon + 1).trim(),
      });
    } else {
      allowlist.pairs.push({ rule: '*', path: line });
    }
  }
  return allowlist;
}

/**
 * Whether a secret finding is allowed: its value is a well-known public development value or is
 * allowlisted by hash, or one of the `rule:path` entries matches its rule and its path (see
 * {@link parseSecretAllowlist}).
 * @param {SecretAllowlist} allowlist
 * @param {SecretFinding} finding
 */
export function isSecretAllowed(allowlist, finding) {
  if (
    WELL_KNOWN_PUBLIC_VALUES.has(finding.secretHash) ||
    allowlist.hashes.has(finding.secretHash)
  ) {
    return true;
  }
  return allowlist.pairs.some(
    (p) => p.path !== '' && matchSegment(p.rule, finding.ruleId) && globMatch(p.path, finding.path),
  );
}

/**
 * Files scanned by `scan secrets` and `scan sast`: tracked files (`git ls-files`) or a walk of
 * the repository, without excluded folders, binary extensions and symbolic links.
 * @param {Context} ctx
 */
export function listScanFiles(ctx) {
  const tracked = ctx.git(['ls-files', '-z']);
  let files = tracked
    ? tracked.split('\0').filter((f) => f !== '')
    : walkFiles(ctx.root, '', pruneExcluded, { warn: ctx.warn });
  files = files.filter(
    (f) =>
      !f.split('/').some((segment) => EXCLUDED_DIRS.has(segment)) &&
      !BINARY_EXTENSIONS.has(extensionOf(f)) &&
      (!tracked || isRepoRegularFile(ctx.root, f)),
  );
  if (files.length > LIMITS.scanFiles) {
    ctx.warn(`only the first ${LIMITS.scanFiles} of ${files.length} files are scanned`);
    files = files.slice(0, LIMITS.scanFiles);
  }
  return { files, source: tracked ? 'git' : 'filesystem' };
}

/**
 * Text of a scanned file (null when unreadable, larger than 2 MB or binary).
 * @param {Context} ctx
 * @param {string} rel
 */
function readScanText(ctx, rel) {
  const buf = readRepoFile(ctx.root, rel, LIMITS.scanFileBytes);
  if (!buf || isBinary(buf)) return null;
  return decodeText(buf);
}

/**
 * Secret scan of the repository; values are hashed (SHA-256) and never kept.
 * @param {Context} ctx
 * @returns {{ findings: SecretFinding[], files: number, allowed: number, source: string }}
 */
export function scanSecrets(ctx) {
  const { files, source } = listScanFiles(ctx);
  const allowText = readRepoText(ctx.root, '.acp/secrets-allowlist', LIMITS.configFileBytes);
  const allowlist = parseSecretAllowlist(allowText ?? '');
  /** @type {SecretFinding[]} */
  const findings = [];
  /** @type {Set<string>} */
  const seen = new Set();
  let scanned = 0;
  let allowed = 0;
  for (const rel of files) {
    const text = readScanText(ctx, rel);
    if (text === null) continue;
    scanned++;
    for (const match of findSecretsInText(text, rel)) {
      /** @type {SecretFinding} */
      const finding = {
        ruleId: match.ruleId,
        path: rel,
        line: match.line,
        secretHash: sha256(match.value),
      };
      if (isSecretAllowed(allowlist, finding)) {
        allowed++;
        continue;
      }
      const key = `${finding.ruleId}\0${rel}\0${match.line}\0${finding.secretHash}`;
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push(finding);
    }
  }
  return { findings, files: scanned, allowed, source };
}

/**
 * Validated secret findings of `reports/secrets.json` (the document written by `acp scan
 * secrets`, or a plain array of findings), or null when the file is absent or invalid.
 * @param {unknown} data
 * @returns {SecretFinding[] | null}
 */
export function readSecretFindings(data) {
  const list = Array.isArray(data)
    ? data
    : isRecord(data) && Array.isArray(data.findings)
      ? data.findings
      : null;
  if (!list) return null;
  /** @type {SecretFinding[]} */
  const out = [];
  for (const item of list) {
    if (!isRecord(item)) continue;
    const ruleId = asString(item.ruleId);
    const path = asString(item.path);
    const hash = asString(item.secretHash).toLowerCase();
    const line = item.line === null ? null : toNonNegativeInt(item.line);
    if (!ruleId || ruleId.length > 100 || !isRelativePath(path) || !/^[0-9a-f]{64}$/.test(hash))
      continue;
    out.push({ ruleId, path, line, secretHash: hash });
  }
  return out;
}

/**
 * Relative POSIX path accepted by the platform (no leading `/`, no `..`, at most 500 chars).
 * @param {string} path
 */
function isRelativePath(path) {
  return (
    path.length >= 1 &&
    path.length <= 500 &&
    !path.startsWith('/') &&
    !path.split('/').includes('..')
  );
}

// ---------------------------------------------------------------------------------------------
// Built-in static analysis (SARIF 2.1.0, tool `acp-sast`)
// ---------------------------------------------------------------------------------------------

/**
 * @typedef {object} SastRule
 * @property {string} id `acp.<lang>.<name>`
 * @property {string} lang js, python, java, csharp, go or generic
 * @property {string} name
 * @property {string} title
 * @property {string} message
 * @property {string} help
 * @property {string} cwe
 * @property {number} securitySeverity CVSS-like score (>= 9 critical, >= 7 high, >= 4 medium)
 * @property {(line: string, lines: string[], index: number, ext: string) => boolean} test
 *
 * @typedef {object} SastResult
 * @property {SastRule} rule
 * @property {string} path
 * @property {number} line
 * @property {number} column
 * @property {string} snippet trimmed source line, secrets redacted
 * @property {string} lineHash
 */

/** Languages of the built-in rules by file extension. */
const SAST_LANGUAGES = /** @type {Record<string, string>} */ ({
  js: 'js',
  mjs: 'js',
  cjs: 'js',
  jsx: 'js',
  ts: 'js',
  tsx: 'js',
  mts: 'js',
  cts: 'js',
  py: 'python',
  java: 'java',
  kt: 'java',
  kts: 'java',
  cs: 'csharp',
  go: 'go',
});

/**
 * Line with the content of its quoted string literals removed (`eval("x")` → `eval("")`), so
 * that rule texts, messages and documentation strings do not match code patterns.
 * @param {string} line
 */
export function blankStrings(line) {
  let out = '';
  for (let i = 0; i < line.length; i++) {
    const c = line.charAt(i);
    out += c;
    if (c !== '"' && c !== "'") continue;
    let j = i + 1;
    while (j < line.length && line.charAt(j) !== c) j += line.charAt(j) === '\\' ? 2 : 1;
    if (j >= line.length) return out + line.slice(i + 1);
    out += c;
    i = j;
  }
  return out;
}

/**
 * Line test from regular expressions: `re` must match, `not` must not (both on the code with
 * string contents removed when `code` is set), `also` must match the original line.
 * @param {RegExp} re
 * @param {{ not?: RegExp, also?: RegExp, code?: boolean }} [extra]
 * @returns {SastRule['test']}
 */
function lineTest(re, extra = {}) {
  return (line) => {
    const code = extra.code ? blankStrings(line) : line;
    return (
      re.test(code) &&
      !(extra.not && extra.not.test(code)) &&
      (!extra.also || extra.also.test(line))
    );
  };
}

/** SQL statements whose values must be parameters (DDL identifiers cannot be). */
const SQL_KEYWORD =
  /\bselect\b[\s\S]{0,2000}?\bfrom\b|\binsert\s+into\b|\bupdate\b[\s\S]{0,2000}?\bset\b|\bdelete\s+from\b|\bmerge\s+into\b/i;
const SECURITY_CONTEXT = /token|secret|passw|nonce|salt|otp\b|api_?key|session|csrf|credential/i;
const PASSWORD_CONTEXT = /passw(?:or)?d|passphrase|pwd|(?:^|[^a-z])pass(?:[^a-z]|$)/i;

/**
 * Whether `re` matches the line at `index` or one of its `radius` neighbours (context words of
 * "near" rules).
 * @param {string[]} lines
 * @param {number} index
 * @param {number} radius
 * @param {RegExp} re
 */
function nearby(lines, index, radius, re) {
  const last = Math.min(lines.length - 1, index + radius);
  for (let k = Math.max(0, index - radius); k <= last; k++) {
    if (re.test(lines[k] ?? '')) return true;
  }
  return false;
}

/**
 * Template literal passed to a query method that interpolates into SQL (may span lines).
 * @type {SastRule['test']}
 */
function jsSqlTemplate(line, lines, index) {
  const m =
    /(?:\.|\b)(?:query|execute|raw|queryRaw|executeRaw|\$queryRawUnsafe|\$executeRawUnsafe|unsafe)\s*\(\s*`/.exec(
      line,
    );
  if (!m) return false;
  let text = line.slice(m.index + m[0].length);
  for (let k = index + 1; !text.includes('`') && k < lines.length && k <= index + 10; k++) {
    text += `\n${lines[k] ?? ''}`;
  }
  const end = text.indexOf('`');
  const literal = end === -1 ? text : text.slice(0, end);
  return literal.includes('${') && SQL_KEYWORD.test(literal);
}

/**
 * Query call whose first argument concatenates a SQL string literal.
 * @param {RegExp} call regex ending just before the argument list `(`
 */
function sqlConcatenation(call) {
  return (/** @type {string} */ line) => {
    const m = call.exec(line);
    if (!m) return false;
    const args = line.slice(m.index + m[0].length);
    return (
      /^\s*\(\s*(?:[\w.]+\s*,\s*)?(?:@?"[^"]*"|'[^']*')\s*\+/.test(args) && SQL_KEYWORD.test(args)
    );
  };
}

/**
 * Built-in SAST rules (line patterns). Precision over recall: each rule targets an unambiguous
 * dangerous construct.
 * @type {SastRule[]}
 */
export const SAST_RULES = [
  // JavaScript / TypeScript
  {
    id: 'acp.js.eval',
    lang: 'js',
    name: 'DynamicCodeEvaluation',
    title: 'Dynamic code evaluation',
    message: 'eval() or new Function() evaluates a string as code: injected data becomes code.',
    help: 'Remove eval/new Function; parse data with JSON.parse and dispatch with a lookup table.',
    cwe: 'CWE-95',
    securitySeverity: 8.1,
    test: lineTest(
      /(?<![\w$.])eval\s*\(|\b(?:window|globalThis|global|self)\.eval\s*\(|\bnew\s+Function\s*\(/,
      {
        code: true,
      },
    ),
  },
  {
    id: 'acp.js.command-injection',
    lang: 'js',
    name: 'ShellCommandInjection',
    title: 'Shell command built from strings',
    message: 'child_process exec() runs a shell command built by concatenation or interpolation.',
    help: 'Use execFile()/spawn() with an argument array (no shell) and validate the inputs.',
    cwe: 'CWE-78',
    securitySeverity: 8.8,
    test: lineTest(
      /(?:\b(?:child_process|childProcess|cp)\.|(?<![\w$.]))exec(?:Sync)?\s*\(\s*(?:`[^`]*\$\{|(?:'[^']*'|"[^"]*"|[\w$.]+)\s*\+)/,
      { code: true },
    ),
  },
  {
    id: 'acp.js.xss-html-injection',
    lang: 'js',
    name: 'HtmlInjection',
    title: 'Raw HTML injection',
    message: 'Raw HTML is written into the page (innerHTML/outerHTML, dangerouslySetInnerHTML).',
    help: 'Render text (textContent, JSX escaping) or sanitise the HTML with a vetted sanitiser.',
    cwe: 'CWE-79',
    securitySeverity: 6.1,
    test: lineTest(
      /\.(?:innerHTML|outerHTML)\s*\+?=(?!=)|\bdangerouslySetInnerHTML\b|\.insertAdjacentHTML\s*\(/,
      {
        not: /\.(?:innerHTML|outerHTML)\s*=\s*(?:''|""|``)\s*;?\s*$/,
        code: true,
      },
    ),
  },
  {
    id: 'acp.js.tls-verification-disabled',
    lang: 'js',
    name: 'TlsVerificationDisabled',
    title: 'TLS certificate verification disabled',
    message: 'TLS certificate verification is disabled: connections can be intercepted.',
    help: 'Keep certificate verification on; trust a private CA with the `ca` option or NODE_EXTRA_CA_CERTS.',
    cwe: 'CWE-295',
    securitySeverity: 7.4,
    test: lineTest(
      /\brejectUnauthorized\s*:\s*false\b|\bNODE_TLS_REJECT_UNAUTHORIZED\b['"]?\s*[:=]\s*['"]?0\b/,
    ),
  },
  {
    id: 'acp.js.insecure-random',
    lang: 'js',
    name: 'InsecureRandomness',
    title: 'Math.random() used for a security value',
    message: 'Math.random() is predictable and must not generate tokens, secrets or passwords.',
    help: 'Use crypto.randomBytes(), crypto.randomUUID() or crypto.getRandomValues().',
    cwe: 'CWE-338',
    securitySeverity: 5.3,
    test: lineTest(/\bMath\.random\s*\(\s*\)/, { also: SECURITY_CONTEXT, code: true }),
  },
  {
    id: 'acp.js.sql-injection',
    lang: 'js',
    name: 'SqlInjection',
    title: 'SQL built from strings',
    message: 'A SQL query is built by concatenation or template interpolation.',
    help: 'Use parameterised queries (placeholders) or a tagged template of the database driver.',
    cwe: 'CWE-89',
    securitySeverity: 6.5,
    test: (line, lines, index, ext) =>
      jsSqlTemplate(line, lines, index, ext) ||
      sqlConcatenation(
        /(?:\.|\b)(?:query|execute|raw|queryRaw|executeRaw|\$queryRawUnsafe|\$executeRawUnsafe)\s*(?=\()/,
      )(line),
  },
  // Python
  {
    id: 'acp.python.eval',
    lang: 'python',
    name: 'DynamicCodeEvaluation',
    title: 'Dynamic code evaluation',
    message: 'eval()/exec() evaluates a string as Python code.',
    help: 'Use ast.literal_eval() for literals, json for data, or an explicit dispatch table.',
    cwe: 'CWE-95',
    securitySeverity: 8.1,
    test: lineTest(/(?<![\w.])(?:eval|exec)\s*\(/, { code: true }),
  },
  {
    id: 'acp.python.command-injection',
    lang: 'python',
    name: 'ShellCommandInjection',
    title: 'Command run through a shell',
    message: 'A command runs through a shell (shell=True, os.system, os.popen).',
    help: 'Call subprocess.run() with an argument list and shell=False; validate the inputs.',
    cwe: 'CWE-78',
    securitySeverity: 8.8,
    test: lineTest(
      /\bsubprocess\.(?:call|run|Popen|check_call|check_output)\s*\(.*\bshell\s*=\s*True\b|\bos\.(?:system|popen)\s*\(|\bsubprocess\.(?:getoutput|getstatusoutput)\s*\(/,
      { code: true },
    ),
  },
  {
    id: 'acp.python.insecure-deserialization',
    lang: 'python',
    name: 'InsecureDeserialization',
    title: 'Unsafe deserialization (pickle)',
    message: 'pickle (or dill/jsonpickle) can execute code while loading untrusted data.',
    help: 'Exchange data as JSON or another data-only format; never unpickle untrusted input.',
    cwe: 'CWE-502',
    securitySeverity: 8.1,
    test: lineTest(
      /\b(?:c?[Pp]ickle|_pickle|dill)\.(?:loads?|Unpickler)\s*\(|\bjsonpickle\.decode\s*\(/,
      {
        code: true,
      },
    ),
  },
  {
    id: 'acp.python.unsafe-yaml-load',
    lang: 'python',
    name: 'UnsafeYamlLoad',
    title: 'yaml.load() without SafeLoader',
    message: 'yaml.load() without SafeLoader can build arbitrary Python objects.',
    help: 'Use yaml.safe_load() or pass Loader=yaml.SafeLoader.',
    cwe: 'CWE-502',
    securitySeverity: 7.5,
    test: (line) => {
      const code = blankStrings(line);
      return (
        /\byaml\.unsafe_load(?:_all)?\s*\(/.test(code) ||
        (/\byaml\.load(?:_all)?\s*\(/.test(code) && !/SafeLoader|BaseLoader/.test(code))
      );
    },
  },
  {
    id: 'acp.python.tls-verification-disabled',
    lang: 'python',
    name: 'TlsVerificationDisabled',
    title: 'TLS certificate verification disabled',
    message: 'TLS certificate verification is disabled (verify=False, CERT_NONE).',
    help: 'Keep verification on; pass the CA bundle path to verify= for private certificates.',
    cwe: 'CWE-295',
    securitySeverity: 7.4,
    test: lineTest(
      /\bverify\s*=\s*False\b|\bssl\._create_unverified_context\s*\(|\bcert_reqs\s*=\s*(?:ssl\.)?CERT_NONE\b/,
      { code: true },
    ),
  },
  {
    id: 'acp.python.weak-password-hash',
    lang: 'python',
    name: 'WeakPasswordHash',
    title: 'MD5/SHA-1 used for passwords',
    message: 'MD5 and SHA-1 are fast, broken hashes: unfit for passwords.',
    help: 'Hash passwords with argon2, bcrypt, scrypt or hashlib.pbkdf2_hmac with a salt.',
    cwe: 'CWE-916',
    securitySeverity: 7.5,
    test: (line, lines, index) =>
      /\bhashlib\.(?:md5|sha1)\s*\(|\bhashlib\.new\s*\(\s*['"](?:md5|sha1)['"]/i.test(line) &&
      nearby(lines, index, 2, PASSWORD_CONTEXT),
  },
  {
    id: 'acp.python.sql-injection',
    lang: 'python',
    name: 'SqlInjection',
    title: 'SQL built from strings',
    message: 'A SQL query passed to execute() is built with +, %, format() or an f-string.',
    help: 'Pass the values as parameters: cursor.execute("... WHERE id = %s", (value,)).',
    cwe: 'CWE-89',
    securitySeverity: 6.5,
    test: (line) => {
      const m = /\.(?:execute|executemany|executescript|raw)\s*\(\s*(?:text\s*\(\s*)?/.exec(line);
      if (!m) return false;
      const args = line.slice(m.index + m[0].length);
      const fString = /^[rRbBuU]?[fF][rR]?["']/.test(args) && /\{[^}]{1,200}\}/.test(args);
      const built = /^(?:"[^"]*"|'[^']*')\s*(?:%\s*[\w(]|\.format\s*\(|\+)/.test(args);
      return (fString || built) && SQL_KEYWORD.test(args);
    },
  },
  // Java / Kotlin
  {
    id: 'acp.java.command-injection',
    lang: 'java',
    name: 'CommandInjection',
    title: 'Runtime.exec() with a dynamic command',
    message: 'Runtime.getRuntime().exec() runs a command built at run time.',
    help: 'Use ProcessBuilder with a fixed program and validated arguments (no shell).',
    cwe: 'CWE-78',
    securitySeverity: 8.8,
    test: lineTest(/\bRuntime\.getRuntime\s*\(\s*\)\s*\.exec\s*\(/, {
      not: /\.exec\s*\(\s*""\s*\)/,
      code: true,
    }),
  },
  {
    id: 'acp.java.insecure-deserialization',
    lang: 'java',
    name: 'InsecureDeserialization',
    title: 'Java native deserialization',
    message: 'ObjectInputStream/XMLDecoder deserialize arbitrary objects (gadget chains).',
    help: 'Exchange data as JSON with explicit types, or set an ObjectInputFilter allowlist.',
    cwe: 'CWE-502',
    securitySeverity: 8.1,
    test: lineTest(/(?<![\w.])(?:new\s+)?(?:ObjectInputStream|XMLDecoder)\s*\(/, { code: true }),
  },
  {
    id: 'acp.java.insecure-random',
    lang: 'java',
    name: 'InsecureRandomness',
    title: 'java.util.Random used for a security value',
    message: 'java.util.Random is predictable and must not generate tokens, keys or passwords.',
    help: 'Use java.security.SecureRandom.',
    cwe: 'CWE-330',
    securitySeverity: 5.3,
    test: (line, lines, index) =>
      /(?<![\w.])(?:new\s+)?(?:java\.util\.)?Random\s*\(/.test(blankStrings(line)) &&
      nearby(lines, index, 2, /token|secret|passw|nonce|salt|otp\b|session|\bkey\b|\biv\b|csrf/i),
  },
  {
    id: 'acp.java.weak-password-hash',
    lang: 'java',
    name: 'WeakPasswordHash',
    title: 'MD5/SHA-1 used for passwords',
    message: 'MessageDigest hashes a password with a fast, broken algorithm (MD5, SHA-1).',
    help: 'Hash passwords with bcrypt, scrypt, argon2 or PBKDF2 (with a salt).',
    cwe: 'CWE-916',
    securitySeverity: 7.5,
    test: (line, lines, index) =>
      /\bMessageDigest\.getInstance\s*\(\s*"(?:MD2|MD4|MD5|SHA|SHA1|SHA-1)"/i.test(line) &&
      nearby(lines, index, 3, PASSWORD_CONTEXT),
  },
  {
    id: 'acp.java.sql-injection',
    lang: 'java',
    name: 'SqlInjection',
    title: 'SQL built from strings',
    message: 'A SQL statement is built by string concatenation or a string template.',
    help: 'Use PreparedStatement placeholders (?) or named parameters.',
    cwe: 'CWE-89',
    securitySeverity: 6.5,
    test: (line, _lines, _index, ext) => {
      const call =
        /\.(?:executeQuery|executeUpdate|executeLargeUpdate|execute|addBatch|prepareStatement|prepareCall|createQuery|createNativeQuery|createSQLQuery|queryForObject|queryForList|queryForMap)\s*(?=\()/;
      if (sqlConcatenation(call)(line)) return true;
      if (ext !== 'kt' && ext !== 'kts') return false;
      const m = call.exec(line);
      return (
        m !== null &&
        /^\(\s*"[^"]*\$(?:\{|[A-Za-z_])/.test(line.slice(m.index + m[0].length)) &&
        SQL_KEYWORD.test(line)
      );
    },
  },
  // C#
  {
    id: 'acp.csharp.insecure-deserialization',
    lang: 'csharp',
    name: 'InsecureDeserialization',
    title: 'BinaryFormatter-style deserialization',
    message: 'BinaryFormatter (and similar formatters) deserialize arbitrary types.',
    help: 'Use System.Text.Json or XmlSerializer with known types; BinaryFormatter is obsolete.',
    cwe: 'CWE-502',
    securitySeverity: 8.1,
    test: lineTest(
      /\bnew\s+(?:BinaryFormatter|SoapFormatter|NetDataContractSerializer|LosFormatter|ObjectStateFormatter)\s*\(|\bBinaryFormatter\s+\w+\s*=\s*new\s*\(\s*\)/,
      { code: true },
    ),
  },
  {
    id: 'acp.csharp.xxe',
    lang: 'csharp',
    name: 'XmlExternalEntities',
    title: 'XML parser with DTD processing enabled',
    message:
      'DTD processing or an XML resolver is enabled (XmlDocument, XmlReaderSettings): external entities can read files or reach internal URLs.',
    help: 'Keep DtdProcessing.Prohibit (or Ignore) and set XmlResolver = null.',
    cwe: 'CWE-611',
    securitySeverity: 7.5,
    test: lineTest(
      /\bDtdProcessing\s*=\s*DtdProcessing\.Parse\b|\bProhibitDtd\s*=\s*false\b|\bXmlResolver\s*=\s*new\s+XmlUrlResolver\s*\(/,
      { code: true },
    ),
  },
  {
    id: 'acp.csharp.command-injection',
    lang: 'csharp',
    name: 'CommandInjection',
    title: 'Process started with a built command line',
    message:
      'Process.Start()/ProcessStartInfo receives a command line built by concatenation or interpolation.',
    help: 'Use ProcessStartInfo.ArgumentList with validated arguments and a fixed program.',
    cwe: 'CWE-78',
    securitySeverity: 8.8,
    test: lineTest(
      /\bProcess\.Start\s*\((?=[^;]{0,400}(?:\$@?"|@\$"|"\s*\+|\+\s*"|[\w)\]]\s*\+\s*[\w(]))|\.(?:Arguments|FileName)\s*=\s*(?:\$@?"[^"]*\{|@\$"[^"]*\{|@?"[^"]*"\s*\+|[\w.]+\s*\+)/,
    ),
  },
  {
    id: 'acp.csharp.sql-injection',
    lang: 'csharp',
    name: 'SqlInjection',
    title: 'SQL built from strings',
    message: 'A SQL command is built by concatenation or string interpolation.',
    help: 'Use SqlParameter / command parameters, or FromSql/FromSqlInterpolated in EF Core.',
    cwe: 'CWE-89',
    securitySeverity: 6.5,
    test: lineTest(
      /\bnew\s+(?:SqlCommand|SqliteCommand|NpgsqlCommand|MySqlCommand|OracleCommand|OleDbCommand|OdbcCommand)\s*\(\s*(?:\$@?"|@\$"|@?"[^"]*"\s*\+|[\w.]+\s*\+)|\.CommandText\s*=\s*(?:\$@?"|@\$"|@?"[^"]*"\s*\+|[\w.]+\s*\+)|\.(?:FromSqlRaw|ExecuteSqlRaw|ExecuteSqlRawAsync|SqlQueryRaw)\s*\(\s*(?:\$@?"|@\$"|@?"[^"]*"\s*\+)/,
    ),
  },
  {
    id: 'acp.csharp.certificate-validation-disabled',
    lang: 'csharp',
    name: 'CertificateValidationDisabled',
    title: 'Server certificate validation disabled',
    message: 'The server certificate validation callback accepts every certificate.',
    help: 'Remove the callback, or validate the certificate chain and thumbprint explicitly.',
    cwe: 'CWE-295',
    securitySeverity: 7.4,
    test: (line) =>
      /\bDangerousAcceptAnyServerCertificateValidator\b/.test(line) ||
      (/ServerCertificate(?:Custom)?ValidationCallback\s*\+?=/.test(line) &&
        /(?:=>|\breturn)\s*\{?\s*true\b/.test(line)),
  },
  // Go
  {
    id: 'acp.go.command-injection',
    lang: 'go',
    name: 'ShellCommandInjection',
    title: 'Command run through a shell',
    message: 'exec.Command runs a shell (sh -c / cmd /c) with a dynamic command line.',
    help: 'Run the program directly with exec.Command(name, args...) and validated arguments.',
    cwe: 'CWE-78',
    securitySeverity: 8.8,
    test: lineTest(
      /\bexec\.Command(?:Context)?\s*\(\s*(?:[\w.]+\s*,\s*)?"(?:sh|bash|zsh|\/bin\/sh|\/bin\/bash|cmd|cmd\.exe|powershell|pwsh)"\s*,\s*"(?:-c|\/c|\/C|-Command)"/,
      { not: /"(?:-c|\/c|\/C|-Command)"\s*,\s*"[^"]*"\s*\)/ },
    ),
  },
  {
    id: 'acp.go.tls-verification-disabled',
    lang: 'go',
    name: 'TlsVerificationDisabled',
    title: 'TLS certificate verification disabled',
    message: 'tls.Config InsecureSkipVerify disables certificate verification.',
    help: 'Remove InsecureSkipVerify; add private CAs to tls.Config.RootCAs.',
    cwe: 'CWE-295',
    securitySeverity: 7.4,
    test: lineTest(/\bInsecureSkipVerify\s*:\s*true\b/),
  },
  {
    id: 'acp.go.sql-injection',
    lang: 'go',
    name: 'SqlInjection',
    title: 'SQL built with fmt.Sprintf or concatenation',
    message: 'A SQL query is built with fmt.Sprintf or string concatenation.',
    help: 'Use query placeholders ($1, ?) and pass the values as arguments.',
    cwe: 'CWE-89',
    securitySeverity: 6.5,
    test: (line) => {
      const call =
        /\.(?:Query|QueryRow|QueryContext|QueryRowContext|Exec|ExecContext|Prepare|PrepareContext|Raw|Get|Select)\s*(?=\()/;
      const m = call.exec(line);
      if (!m) return false;
      const args = line.slice(m.index + m[0].length);
      return /^\(\s*(?:[\w.]+\s*,\s*)?fmt\.Sprintf\s*\(/.test(args) || sqlConcatenation(call)(line);
    },
  },
  // Any text file
  {
    id: 'acp.generic.credentials-in-url',
    lang: 'generic',
    name: 'CredentialsInUrl',
    title: 'Hard-coded credentials in a URL',
    message: 'A URL embeds a user name and password.',
    help: 'Read credentials from the environment or a secret store; rotate the exposed password.',
    cwe: 'CWE-798',
    securitySeverity: 7.5,
    test: (line) => credentialUrls(line).length > 0,
  },
];

/**
 * URLs with an embedded password, without placeholders and local development values.
 * @param {string} line
 */
export function credentialUrls(line) {
  /** @type {string[]} */
  const out = [];
  const re =
    /\b[a-zA-Z][a-zA-Z0-9+.-]{1,20}:\/\/([^\s:@/'"`<>]{0,128}):([^\s:@/'"`<>]{1,256})@([a-zA-Z0-9.-]{1,253}|\[[0-9a-fA-F:]{2,45}\])/g;
  for (const m of line.matchAll(re)) {
    const user = m[1] ?? '';
    const password = m[2] ?? '';
    const host = (m[3] ?? '').toLowerCase();
    if (password === user || password.length < 4) continue;
    if (
      /^(?:pass|password|passwd|pwd|secret|token|changeme|admin|test|guest|root|user|example)$/i.test(
        password,
      )
    )
      continue;
    if (VALUE_PLACEHOLDER.test(password) || /^[$%{]/.test(password) || /^\*+$/.test(password))
      continue;
    if (
      /^(?:localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1\]|host\.docker\.internal)$|(?:^|\.)example\.(?:com|org|net)$|\.(?:example|test|invalid|localhost)$/.test(
        host,
      )
    ) {
      continue;
    }
    out.push(m[0]);
  }
  return out;
}

/** @param {string} path */
function sastLanguage(path) {
  const base = posix.basename(path).toLowerCase();
  if (base.endsWith('.d.ts') || /\.min\.(?:js|mjs|cjs)$/.test(base)) return null;
  return SAST_LANGUAGES[extensionOf(path)] ?? null;
}

/** Test folders, skipped by the built-in static analysis (test code is not shipped). */
const TEST_DIRS = new Set(
  (
    'test tests __tests__ __test__ spec specs testdata test-data testing __mocks__ fixtures ' +
    'e2e cypress playwright'
  ).split(' '),
);

/**
 * Whether a path is test code: a test folder (`test/`, `src/test/java/`, `Shop.Tests/`…) or a
 * test file name (`*.test.ts`, `*.spec.js`, `*_test.go`, `test_*.py`, `*Test.java`, `*Tests.cs`).
 * @param {string} path relative POSIX path
 */
export function isTestPath(path) {
  const parts = path.split('/');
  const base = parts.pop() ?? '';
  if (
    parts.some((p) => TEST_DIRS.has(p.toLowerCase()) || /[.-](?:unit|integration)?tests?$/i.test(p))
  ) {
    return true;
  }
  return (
    /\.(?:test|spec)\.[A-Za-z0-9]+$|_test\.(?:go|py)$|^test_\w*\.py$|^conftest\.py$/i.test(base) ||
    /[a-z0-9]Tests?\.(?:java|kt|cs)$/.test(base)
  );
}

/**
 * Whether a trimmed line is a comment in this language.
 * @param {string} lang
 * @param {string} trimmed
 */
function isCommentLine(lang, trimmed) {
  if (lang === 'python') return trimmed.startsWith('#');
  return trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*');
}

/**
 * Source line as shown in SARIF snippets: trimmed, at most 500 characters, secret values and
 * URL passwords replaced by `[REDACTED]` (the line of a finding may hold a credential).
 * @param {string} line
 */
export function safeSnippet(line) {
  const redacted = redactSecrets(line.trim()).replace(
    /(\b[a-zA-Z][a-zA-Z0-9+.-]{1,20}:\/\/[^\s:@/'"`<>]{0,128}:)[^\s:@/'"`<>]{1,256}@/g,
    '$1[REDACTED]@',
  );
  return truncate(redacted, 500);
}

/**
 * Built-in SAST of one file's text.
 * @param {string} path relative POSIX path
 * @param {string} text
 * @returns {SastResult[]}
 */
export function sastScanText(path, text) {
  const lang = sastLanguage(path);
  const ext = extensionOf(path);
  const rules = SAST_RULES.filter((r) => r.lang === 'generic' || r.lang === lang);
  /** @type {SastResult[]} */
  const results = [];
  const lines = text.split('\n').map(stripCr);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (!line.trim() || line.length > LIMITS.sastLineLength) continue;
    // The former marker (before the 8.4 rename) is still honoured in repositories.
    if (/acp:ignore|asf:ignore|nosemgrep|\bnosec\b/.test(line)) continue; // acp-rename: keep
    const comment = lang !== null && isCommentLine(lang, line.trim());
    for (const rule of rules) {
      if (comment && rule.lang !== 'generic') continue;
      if (!rule.test(line, lines, i, ext)) continue;
      const snippet = safeSnippet(line);
      results.push({
        rule,
        path,
        line: i + 1,
        column: line.length - line.trimStart().length + 1,
        snippet,
        lineHash: sha256(normaliseSnippet(snippet)),
      });
    }
  }
  return results;
}

/**
 * @param {number} score
 * @returns {'error' | 'warning' | 'note'}
 */
function sarifLevel(score) {
  if (score >= 7) return 'error';
  if (score >= 4) return 'warning';
  return 'note';
}

/**
 * SARIF 2.1.0 log of built-in results (tool `acp-sast`): rules with CWE tags and
 * `security-severity`, results with level, location, redacted snippet and fingerprint.
 * @param {SastResult[]} results
 */
export function buildSarif(results) {
  const index = new Map(SAST_RULES.map((rule, i) => [rule.id, i]));
  /** @param {SastRule} rule */
  const tags = (rule) => ['security', rule.cwe, `external/cwe/${rule.cwe.toLowerCase()}`];
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'acp-sast',
            version: TOOL_VERSION,
            rules: SAST_RULES.map((rule) => ({
              id: rule.id,
              name: rule.name,
              shortDescription: { text: rule.title },
              fullDescription: { text: rule.message },
              help: { text: rule.help },
              defaultConfiguration: { level: sarifLevel(rule.securitySeverity) },
              properties: {
                tags: tags(rule),
                'security-severity': rule.securitySeverity.toFixed(1),
                precision: 'medium',
              },
            })),
          },
        },
        columnKind: 'utf16CodeUnits',
        results: results.map((r) => ({
          ruleId: r.rule.id,
          ruleIndex: index.get(r.rule.id) ?? 0,
          level: sarifLevel(r.rule.securitySeverity),
          message: { text: r.rule.message },
          locations: [
            {
              physicalLocation: {
                artifactLocation: {
                  uri: r.path.split('/').map(encodeURIComponent).join('/'),
                  uriBaseId: '%SRCROOT%',
                },
                region: { startLine: r.line, startColumn: r.column, snippet: { text: r.snippet } },
              },
            },
          ],
          partialFingerprints: { 'acpLineHash/v1': r.lineHash },
          properties: {
            'security-severity': r.rule.securitySeverity.toFixed(1),
            tags: tags(r.rule),
          },
        })),
      },
    ],
  };
}

/**
 * Built-in SAST of the repository: the files of the secret scan, test code excluded.
 * @param {Context} ctx
 */
export function scanSast(ctx) {
  const { files } = listScanFiles(ctx);
  /** @type {SastResult[]} */
  const results = [];
  let scanned = 0;
  for (const rel of files) {
    if (isTestPath(rel)) continue;
    const text = readScanText(ctx, rel);
    if (text === null) continue;
    scanned++;
    results.push(...sastScanText(rel, text));
  }
  return { results, files: scanned };
}

// ---------------------------------------------------------------------------------------------
// Dependency inventory
// ---------------------------------------------------------------------------------------------

/**
 * @typedef {object} Dependency ReportedDependency of the pipeline report.
 * @property {string} ecosystem OSV ecosystem: npm, NuGet, Maven, PyPI, Go, crates.io, Packagist, RubyGems, Pub
 * @property {string} name
 * @property {string} version
 * @property {boolean} direct
 * @property {DependencyScope} scope
 * @property {string} manifest
 *
 * @typedef {{ prod: Map<string, Set<string>>, dev: Map<string, Set<string>> }} NpmDeclarations
 */

/**
 * @param {string} ecosystem
 * @param {string} name
 * @param {string} version
 * @param {boolean} direct
 * @param {DependencyScope} scope
 * @param {string} manifest
 * @returns {Dependency}
 */
function dependency(ecosystem, name, version, direct, scope, manifest) {
  return { ecosystem, name, version, direct, scope, manifest };
}

/** Registry version: starts with a digit, at most 100 characters. @param {string} version */
function isPackageVersion(version) {
  return /^\d/.test(version) && version.length <= 100;
}

/**
 * Scopes by reachability: runtime when reachable from a production root, development when
 * reachable only from development roots (unreachable nodes are absent).
 * @param {Map<string, string[]>} edges
 * @param {Iterable<string>} prodRoots
 * @param {Iterable<string>} devRoots
 * @returns {Map<string, DependencyScope>}
 */
export function reachableScopes(edges, prodRoots, devRoots) {
  /** @type {Map<string, DependencyScope>} */
  const scopes = new Map();
  /**
   * @param {Iterable<string>} roots
   * @param {DependencyScope} scope
   */
  const visit = (roots, scope) => {
    const queue = [...roots];
    while (queue.length > 0) {
      const id = queue.pop();
      if (id === undefined || scopes.has(id)) continue;
      scopes.set(id, scope);
      for (const next of edges.get(id) ?? []) if (!scopes.has(next)) queue.push(next);
    }
  };
  visit(prodRoots, 'runtime');
  visit(devRoots, 'development');
  return scopes;
}

/**
 * `name` and `range` of a package specifier (scoped names keep their leading `@`).
 * @param {string} spec
 */
function splitPackageSpec(spec) {
  const at = spec.indexOf('@', spec.startsWith('@') ? 1 : 0);
  return at === -1
    ? { name: spec, range: '' }
    : { name: spec.slice(0, at), range: spec.slice(at + 1) };
}

/** @param {string} text */
function unquote(text) {
  const t = text.trim();
  return t.length >= 2 && (t.startsWith('"') || t.startsWith("'")) && t.endsWith(t.charAt(0))
    ? t.slice(1, -1)
    : t;
}

/**
 * Dependencies declared by package.json manifests (name → ranges).
 * @param {unknown[]} manifests parsed package.json objects
 * @returns {NpmDeclarations}
 */
export function npmDeclarations(manifests) {
  /** @type {NpmDeclarations} */
  const declarations = { prod: new Map(), dev: new Map() };
  /**
   * @param {Map<string, Set<string>>} map
   * @param {unknown} deps
   */
  const add = (map, deps) => {
    if (!isRecord(deps)) return;
    for (const [name, range] of Object.entries(deps)) {
      if (typeof range !== 'string') continue;
      map.set(name, new Set([...(map.get(name) ?? []), range]));
    }
  };
  for (const manifest of manifests) {
    if (!isRecord(manifest)) continue;
    add(declarations.prod, manifest.dependencies);
    add(declarations.prod, manifest.optionalDependencies);
    add(declarations.dev, manifest.devDependencies);
  }
  return declarations;
}

/** @param {string} key */
function isNodeModulesPath(key) {
  return (
    key === 'node_modules' || key.startsWith('node_modules/') || key.includes('/node_modules/')
  );
}

/**
 * npm `package-lock.json` / `npm-shrinkwrap.json`, lockfile v1, v2 and v3.
 * @param {string} text
 * @param {string} manifest
 * @param {NpmDeclarations | null} [declarations] package.json dependencies (lockfile v1)
 * @returns {Dependency[]}
 */
export function parseNpmLock(text, manifest, declarations = null) {
  const data = /** @type {unknown} */ (JSON.parse(text));
  if (!isRecord(data)) return [];
  /** @type {Dependency[]} */
  const out = [];
  if (isRecord(data.packages)) {
    const packages = data.packages;
    /** @type {Map<string, Set<string>>} */
    const declared = new Map();
    for (const [key, value] of Object.entries(packages)) {
      if (!isRecord(value) || isNodeModulesPath(key)) continue;
      /** @type {Set<string>} */
      const names = new Set();
      for (const field of [
        'dependencies',
        'devDependencies',
        'optionalDependencies',
        'peerDependencies',
      ]) {
        const deps = value[field];
        if (isRecord(deps)) for (const name of Object.keys(deps)) names.add(name);
      }
      declared.set(key, names);
    }
    for (const [key, value] of Object.entries(packages)) {
      if (!isRecord(value) || !isNodeModulesPath(key) || value.link === true) continue;
      const idx = key.lastIndexOf('node_modules/');
      const keyName = key.slice(idx + 'node_modules/'.length);
      const name = asString(value.name) || keyName;
      const version = asString(value.version);
      if (!name || !isPackageVersion(version)) continue;
      const parent = key.slice(0, idx).replace(/\/$/, '');
      // Workspace dependencies are hoisted to the root node_modules: declared by any workspace.
      const direct =
        parent === ''
          ? [...declared.values()].some((names) => names.has(keyName))
          : !isNodeModulesPath(parent) && (declared.get(parent)?.has(keyName) ?? false);
      out.push(
        dependency(
          'npm',
          name,
          version,
          direct,
          value.dev === true ? 'development' : 'runtime',
          manifest,
        ),
      );
    }
    return out;
  }
  if (!isRecord(data.dependencies)) return out;
  /** @type {Set<string>} */
  const required = new Set();
  /**
   * @param {Record<string, unknown>} deps
   * @param {number} depth
   */
  const collect = (deps, depth) => {
    for (const value of Object.values(deps)) {
      if (!isRecord(value)) continue;
      if (isRecord(value.requires))
        for (const name of Object.keys(value.requires)) required.add(name);
      if (isRecord(value.dependencies) && depth < 64) collect(value.dependencies, depth + 1);
    }
  };
  collect(data.dependencies, 0);
  /**
   * @param {Record<string, unknown>} deps
   * @param {number} depth
   */
  const walk = (deps, depth) => {
    for (const [keyName, value] of Object.entries(deps)) {
      if (!isRecord(value)) continue;
      let name = keyName;
      let version = asString(value.version);
      if (version.startsWith('npm:')) {
        const alias = splitPackageSpec(version.slice(4));
        name = alias.name;
        version = alias.range;
      }
      if (isPackageVersion(version)) {
        const direct =
          depth === 0 &&
          (declarations
            ? declarations.prod.has(keyName) || declarations.dev.has(keyName)
            : !required.has(keyName));
        out.push(
          dependency(
            'npm',
            name,
            version,
            direct,
            value.dev === true ? 'development' : 'runtime',
            manifest,
          ),
        );
      }
      if (isRecord(value.dependencies) && depth < 64) walk(value.dependencies, depth + 1);
    }
  };
  walk(data.dependencies, 0);
  return out;
}

/**
 * Dependencies of npm-like lock entries with scopes and direct flags from package.json roots.
 * @param {Array<{ name: string, version: string, deps: string[] }>} entries
 * @param {Map<string, number>} byDescriptor descriptor → entry index
 * @param {NpmDeclarations | null} declarations
 * @param {(name: string, range: string) => string} descriptor
 * @param {string} manifest
 */
function npmGraphDependencies(entries, byDescriptor, declarations, descriptor, manifest) {
  /** @type {Map<string, string[]>} */
  const edges = new Map();
  entries.forEach((entry, i) => {
    /** @type {string[]} */
    const targets = [];
    for (const d of entry.deps) {
      const index = byDescriptor.get(d);
      if (index !== undefined) targets.push(String(index));
    }
    edges.set(String(i), targets);
  });
  /** @param {Map<string, Set<string>>} map */
  const roots = (map) => {
    /** @type {string[]} */
    const ids = [];
    for (const [name, ranges] of map) {
      for (const range of ranges) {
        const index = byDescriptor.get(descriptor(name, range));
        if (index !== undefined) ids.push(String(index));
      }
    }
    return ids;
  };
  const prodRoots = declarations ? roots(declarations.prod) : [];
  const devRoots = declarations ? roots(declarations.dev) : [];
  const scopes = reachableScopes(edges, prodRoots, devRoots);
  const direct = new Set([...prodRoots, ...devRoots]);
  /** @type {Dependency[]} */
  const out = [];
  entries.forEach((entry, i) => {
    if (!entry.name || !isPackageVersion(entry.version)) return;
    const id = String(i);
    out.push(
      dependency(
        'npm',
        entry.name,
        entry.version,
        direct.has(id),
        scopes.get(id) ?? 'unknown',
        manifest,
      ),
    );
  });
  return out;
}

/**
 * Yarn classic `yarn.lock` (v1).
 * @param {string} text
 * @param {string} manifest
 * @param {NpmDeclarations | null} [declarations]
 */
export function parseYarnClassic(text, manifest, declarations = null) {
  /** @type {Array<{ name: string, version: string, deps: string[] }>} */
  const entries = [];
  /** @type {Map<string, number>} */
  const byDescriptor = new Map();
  /** @type {{ name: string, version: string, deps: string[] } | null} */
  let current = null;
  let section = '';
  for (const raw of text.split('\n')) {
    const line = stripCr(raw);
    const content = line.trim();
    if (!content || content.startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;
    if (indent === 0) {
      current = null;
      section = '';
      if (!content.endsWith(':')) continue;
      const specs = content
        .slice(0, -1)
        .split(',')
        .map((s) => unquote(s))
        .filter(Boolean);
      const first = specs[0];
      if (!first) continue;
      const spec = splitPackageSpec(first);
      const name = spec.range.startsWith('npm:')
        ? splitPackageSpec(spec.range.slice(4)).name
        : spec.name;
      current = { name, version: '', deps: [] };
      for (const s of specs) byDescriptor.set(s, entries.length);
      entries.push(current);
      continue;
    }
    if (!current) continue;
    if (indent <= 2) {
      section = content.endsWith(':') ? content.slice(0, -1) : '';
      const m = /^version:?\s+"?([^"\s]+)"?$/.exec(content);
      if (m) current.version = m[1] ?? '';
      continue;
    }
    if (section === 'dependencies' || section === 'optionalDependencies') {
      const m = /^("[^"]+"|[^\s"]+):?\s+"?([^"]*)"?$/.exec(content);
      if (m) current.deps.push(`${unquote(m[1] ?? '')}@${m[2] ?? ''}`);
    }
  }
  return npmGraphDependencies(entries, byDescriptor, declarations, (n, r) => `${n}@${r}`, manifest);
}

/**
 * @param {string} name
 * @param {string} range
 */
function berryDescriptor(name, range) {
  return /^[a-z]+:/i.test(range) ? `${name}@${range}` : `${name}@npm:${range}`;
}

/**
 * Yarn berry (v2+) `yarn.lock`.
 * @param {string} text
 * @param {string} manifest
 * @param {NpmDeclarations | null} [declarations]
 */
export function parseYarnBerry(text, manifest, declarations = null) {
  const doc = parseYamlLite(text);
  /** @type {Array<{ name: string, version: string, deps: string[] }>} */
  const entries = [];
  /** @type {Map<string, number>} */
  const byDescriptor = new Map();
  for (const [key, value] of Object.entries(doc)) {
    if (key === '__metadata' || !isRecord(value)) continue;
    const resolution = splitPackageSpec(asString(value.resolution));
    for (const d of key.split(',')) if (d.trim()) byDescriptor.set(d.trim(), entries.length);
    /** @type {string[]} */
    const deps = [];
    for (const field of ['dependencies', 'optionalDependencies']) {
      const map = value[field];
      if (isRecord(map))
        for (const [n, r] of Object.entries(map)) deps.push(berryDescriptor(n, asString(r)));
    }
    const registry = resolution.range.startsWith('npm:');
    entries.push({
      name: registry ? resolution.name : '',
      version: registry ? resolution.range.slice(4) : '',
      deps,
    });
  }
  return npmGraphDependencies(entries, byDescriptor, declarations, berryDescriptor, manifest);
}

/**
 * `name@version` of a pnpm package key (`/name/1.0.0_peer` v5, `/name@1.0.0(peer)` v6,
 * `name@1.0.0(peer)` v9).
 * @param {string} key
 * @param {boolean} v5
 */
function parsePnpmKey(key, v5) {
  let k = key.startsWith('/') ? key.slice(1) : key;
  if (v5) {
    const slash = k.lastIndexOf('/');
    if (slash <= 0) return null;
    const version = k.slice(slash + 1).split('_')[0] ?? '';
    return { name: k.slice(0, slash), version };
  }
  const paren = k.indexOf('(');
  if (paren !== -1) k = k.slice(0, paren);
  const spec = splitPackageSpec(k);
  return spec.name && spec.range ? { name: spec.name, version: spec.range } : null;
}

/**
 * Package id of a pnpm dependency reference (`4.17.21`, `1.0.0(peer)`, `1.0.0_peer`,
 * `/alias@1.0.0`, `alias@1.0.0`), or null for links.
 * @param {string} name
 * @param {string} version
 * @param {boolean} v5
 */
function pnpmDependencyId(name, version, v5) {
  if (!version || /^(?:link|file|workspace|portal):/.test(version)) return null;
  if (version.startsWith('/') || (!/^\d/.test(version) && version.includes('@'))) {
    const parsed = parsePnpmKey(version, v5 && version.startsWith('/'));
    return parsed ? `${parsed.name}@${parsed.version}` : null;
  }
  let v = version.split('(')[0] ?? '';
  if (v5) v = v.split('_')[0] ?? '';
  return `${name}@${v}`;
}

/**
 * pnpm `pnpm-lock.yaml` (lockfile v5, v6 and v9).
 * @param {string} text
 * @param {string} manifest
 */
export function parsePnpmLock(text, manifest) {
  const doc = parseYamlLite(text);
  const lockVersion = parseFloat(asString(doc.lockfileVersion)) || 0;
  const v5 = lockVersion > 0 && lockVersion < 6;
  const packages = isRecord(doc.packages) ? doc.packages : {};
  const importers = isRecord(doc.importers) ? Object.values(doc.importers).filter(isRecord) : [doc];
  /** @type {string[]} */
  const prodRoots = [];
  /** @type {string[]} */
  const devRoots = [];
  for (const importer of importers) {
    for (const [field, list] of /** @type {Array<[string, string[]]>} */ ([
      ['dependencies', prodRoots],
      ['optionalDependencies', prodRoots],
      ['devDependencies', devRoots],
    ])) {
      const deps = importer[field];
      if (!isRecord(deps)) continue;
      for (const [name, info] of Object.entries(deps)) {
        const id = pnpmDependencyId(
          name,
          isRecord(info) ? asString(info.version) : asString(info),
          v5,
        );
        if (id) list.push(id);
      }
    }
  }
  /** @type {Map<string, DependencyScope> | null} */
  let scopes = null;
  if (isRecord(doc.snapshots) || lockVersion >= 9) {
    /** @type {Map<string, string[]>} */
    const edges = new Map();
    for (const [key, value] of Object.entries(isRecord(doc.snapshots) ? doc.snapshots : packages)) {
      const parsed = parsePnpmKey(key, false);
      if (!parsed) continue;
      const id = `${parsed.name}@${parsed.version}`;
      const targets = edges.get(id) ?? [];
      for (const field of ['dependencies', 'optionalDependencies']) {
        const deps = isRecord(value) ? value[field] : null;
        if (!isRecord(deps)) continue;
        for (const [n, ref] of Object.entries(deps)) {
          const target = pnpmDependencyId(n, asString(ref), false);
          if (target) targets.push(target);
        }
      }
      edges.set(id, targets);
    }
    scopes = reachableScopes(edges, prodRoots, devRoots);
  }
  const direct = new Set([...prodRoots, ...devRoots]);
  /** @type {Dependency[]} */
  const out = [];
  for (const [key, value] of Object.entries(packages)) {
    const parsed = parsePnpmKey(key, v5);
    if (!parsed || !isPackageVersion(parsed.version)) continue;
    const id = `${parsed.name}@${parsed.version}`;
    /** @type {DependencyScope} */
    let scope = 'runtime';
    if (scopes) scope = scopes.get(id) ?? 'unknown';
    else if (isRecord(value) && asString(value.dev) === 'true') scope = 'development';
    out.push(dependency('npm', parsed.name, parsed.version, direct.has(id), scope, manifest));
  }
  return out;
}

/**
 * NuGet `packages.lock.json` (Direct and Transitive packages of every target framework).
 * @param {string} text
 * @param {string} manifest
 * @param {boolean} [development] test project
 */
export function parseNugetLock(text, manifest, development = false) {
  const data = /** @type {unknown} */ (JSON.parse(text));
  /** @type {Dependency[]} */
  const out = [];
  const frameworks = isRecord(data) && isRecord(data.dependencies) ? data.dependencies : {};
  for (const packages of Object.values(frameworks)) {
    if (!isRecord(packages)) continue;
    for (const [name, info] of Object.entries(packages)) {
      if (!isRecord(info)) continue;
      const type = asString(info.type);
      const version = asString(info.resolved);
      if (type === 'Project' || !isPackageVersion(version)) continue;
      out.push(
        dependency(
          'NuGet',
          name,
          version,
          type === 'Direct',
          development ? 'development' : 'runtime',
          manifest,
        ),
      );
    }
  }
  return out;
}

/**
 * NuGet version of a reference: exact version or inclusive lower bound of a range.
 * @param {string} value
 */
export function nugetVersion(value) {
  const v = value.trim();
  if (v.includes('*') || v.startsWith('(')) return null;
  const m = /^\[?\s*(\d[^,\s\])]*)\s*(?:\]|,[^\]]*[\])]?)?$/.exec(v);
  return m?.[1] ?? null;
}

/**
 * @param {string} value
 * @param {Map<string, string>} props lowercase name → value
 */
function msbuildExpand(value, props) {
  let v = value;
  for (let k = 0; k < 5 && v.includes('$('); k++) {
    v = v.replace(
      /\$\(([A-Za-z_][\w.-]*)\)/g,
      (whole, name) => props.get(String(name).toLowerCase()) ?? whole,
    );
  }
  return v;
}

/**
 * PropertyGroup values of an MSBuild document.
 * @param {XmlElement} tree
 * @param {Map<string, string>} into
 */
function msbuildProperties(tree, into) {
  for (const group of descendants(tree, 'PropertyGroup')) {
    for (const property of group.children) {
      if (property.text.trim()) into.set(property.name.toLowerCase(), property.text.trim());
    }
  }
  return into;
}

/**
 * Central package management (`Directory.Packages.props`): versions and global references.
 * @param {string} text
 */
export function parseCentralPackages(text) {
  const tree = parseXmlTree(text);
  const props = msbuildProperties(tree, new Map());
  /** @type {Map<string, string>} */
  const versions = new Map();
  for (const item of descendants(tree, 'PackageVersion')) {
    const name = (item.attrs.Include ?? '').trim();
    const version = msbuildExpand(item.attrs.Version ?? childText(item, 'Version'), props);
    if (name && version) versions.set(name.toLowerCase(), version);
  }
  /** @type {Array<{ name: string, version: string }>} */
  const globals = [];
  for (const item of descendants(tree, 'GlobalPackageReference')) {
    const name = (item.attrs.Include ?? '').trim();
    const version = nugetVersion(
      msbuildExpand(item.attrs.Version ?? childText(item, 'Version'), props),
    );
    if (name && version) globals.push({ name, version });
  }
  return { versions, globals, props };
}

/**
 * NuGet references of an SDK-style project (`*.csproj`): `<PackageReference Include Version>`,
 * versions from central package management when absent.
 * @param {string} text
 * @param {string} manifest
 * @param {Map<string, string>} [central] lowercase package name → version
 * @param {Map<string, string>} [inheritedProps]
 */
export function parseCsproj(text, manifest, central = new Map(), inheritedProps = new Map()) {
  const tree = parseXmlTree(text);
  const props = msbuildProperties(tree, new Map(inheritedProps));
  const references = descendants(tree, 'PackageReference');
  const isTest =
    props.get('istestproject') === 'true' ||
    references.some((r) => (r.attrs.Include ?? '').toLowerCase() === 'microsoft.net.test.sdk') ||
    /(?:^|[./-])(?:unit|integration)?tests?\.(?:cs|fs|vb)proj$/i.test(posix.basename(manifest));
  /** @type {Dependency[]} */
  const out = [];
  for (const reference of references) {
    const name = (reference.attrs.Include ?? '').trim();
    if (!name || name.includes('$(')) continue;
    const raw =
      reference.attrs.VersionOverride ??
      reference.attrs.Version ??
      (childText(reference, 'VersionOverride') || childText(reference, 'Version')) ??
      '';
    const version = nugetVersion(
      msbuildExpand(raw || (central.get(name.toLowerCase()) ?? ''), props),
    );
    if (!version) continue;
    const privateAssets = (
      reference.attrs.PrivateAssets ?? childText(reference, 'PrivateAssets')
    ).toLowerCase();
    const scope = isTest || privateAssets.includes('all') ? 'development' : 'runtime';
    out.push(dependency('NuGet', name, version, true, scope, manifest));
  }
  return out;
}

/**
 * NuGet `packages.config` (.NET Framework projects).
 * @param {string} text
 * @param {string} manifest
 */
export function parsePackagesConfig(text, manifest) {
  /** @type {Dependency[]} */
  const out = [];
  for (const item of descendants(parseXmlTree(text), 'package')) {
    const name = (item.attrs.id ?? '').trim();
    const version = (item.attrs.version ?? '').trim();
    if (!name || !isPackageVersion(version)) continue;
    const dev = (item.attrs.developmentDependency ?? '').toLowerCase() === 'true';
    out.push(dependency('NuGet', name, version, true, dev ? 'development' : 'runtime', manifest));
  }
  return out;
}

/**
 * Maven `pom.xml` direct dependencies (`${property}` and `${project.version}` resolved,
 * versions from `<dependencyManagement>` when absent; unresolved versions are skipped).
 * @param {string} text
 * @param {string} manifest
 */
export function parsePom(text, manifest) {
  const project = childElement(parseXmlTree(text), 'project');
  if (!project) return [];
  const parent = childElement(project, 'parent');
  /** @type {Map<string, string>} */
  const props = new Map();
  for (const p of childElement(project, 'properties')?.children ?? [])
    props.set(p.name, p.text.trim());
  const parentVersion = parent ? childText(parent, 'version') : '';
  const projectVersion = childText(project, 'version') || parentVersion;
  const projectGroup =
    childText(project, 'groupId') || (parent ? childText(parent, 'groupId') : '');
  const builtins = new Map([
    ['project.version', projectVersion],
    ['pom.version', projectVersion],
    ['version', projectVersion],
    ['project.groupId', projectGroup],
    ['pom.groupId', projectGroup],
    ['project.parent.version', parentVersion],
    ['project.artifactId', childText(project, 'artifactId')],
  ]);
  /** @param {string} value */
  const expand = (value) => {
    let v = value;
    for (let k = 0; k < 6 && v.includes('${'); k++) {
      v = v.replace(
        /\$\{([^}]{1,200})\}/g,
        (whole, name) => builtins.get(String(name)) ?? props.get(String(name)) ?? whole,
      );
    }
    return v.includes('${') ? '' : v;
  };
  /** @type {Map<string, string>} */
  const managed = new Map();
  const management = childElement(project, 'dependencyManagement');
  const managedList = management ? childElement(management, 'dependencies') : undefined;
  for (const d of managedList ? childElements(managedList, 'dependency') : []) {
    managed.set(
      `${expand(childText(d, 'groupId'))}:${expand(childText(d, 'artifactId'))}`,
      childText(d, 'version'),
    );
  }
  /** @type {Dependency[]} */
  const out = [];
  const list = childElement(project, 'dependencies');
  for (const d of list ? childElements(list, 'dependency') : []) {
    const group = expand(childText(d, 'groupId'));
    const artifact = expand(childText(d, 'artifactId'));
    const version = expand(childText(d, 'version') || managed.get(`${group}:${artifact}`) || '');
    if (!group || !artifact || !isPackageVersion(version) || /[[\](),]/.test(version)) continue;
    if (group === projectGroup && version === projectVersion) continue;
    const scope = childText(d, 'scope').toLowerCase();
    out.push(
      dependency(
        'Maven',
        `${group}:${artifact}`,
        version,
        true,
        scope === 'test' || scope === 'provided' ? 'development' : 'runtime',
        manifest,
      ),
    );
  }
  return out;
}

/**
 * Gradle lock state: `gradle.lockfile` (`group:artifact:version=configurations`), the
 * buildscript lockfile and legacy per-configuration lockfiles.
 * @param {string} text
 * @param {string} manifest
 * @param {string} [buildScript] text of build.gradle(.kts), to tell direct dependencies
 */
export function parseGradleLockfile(text, manifest, buildScript = '') {
  const buildscript = /(?:^|\/)buildscript-gradle\.lockfile$/.test(manifest);
  const legacyConfiguration = /\/dependency-locks\/([^/]+)\.lockfile$/.exec(manifest)?.[1];
  /** @type {Dependency[]} */
  const out = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^([^:=\s]+):([^:=\s]+):([^:=\s]+)(?:=(.*))?$/.exec(line);
    if (!m) continue;
    const group = m[1] ?? '';
    const artifact = m[2] ?? '';
    const version = m[3] ?? '';
    if (!isPackageVersion(version)) continue;
    const configurations = (m[4] ?? legacyConfiguration ?? '')
      .split(',')
      .map((c) => c.trim())
      .filter(Boolean);
    const dev =
      buildscript ||
      (configurations.length > 0 &&
        configurations.every(
          (c) => /test/i.test(c) || /^(?:annotationProcessor|kapt|ksp)/i.test(c),
        ));
    const direct = buildScript.includes(`${group}:${artifact}`);
    out.push(
      dependency(
        'Maven',
        `${group}:${artifact}`,
        version,
        direct,
        dev ? 'development' : 'runtime',
        manifest,
      ),
    );
  }
  return out;
}

/**
 * PEP 503 normalised Python package name.
 * @param {string} name
 */
export function normalisePythonName(name) {
  return name
    .trim()
    .toLowerCase()
    .replace(/[-_.]+/g, '-');
}

const PYTHON_DEV_WORDS = new Set(
  'dev develop development test tests testing lint linting docs doc ci typing qa'.split(' '),
);

/** @param {string} path */
function isDevRequirementsFile(path) {
  const base = (path.split('/').pop() ?? '').toLowerCase().replace(/\.(?:txt|in)$/, '');
  return base.split(/[^a-z0-9]+/).some((w) => PYTHON_DEV_WORDS.has(w));
}

/**
 * Whether a path is a pip requirements file (`requirements*.txt`, `*-requirements.txt`,
 * `requirements/*.txt`).
 * @param {string} path
 */
export function isRequirementsFile(path) {
  const parts = path.split('/');
  const base = (parts[parts.length - 1] ?? '').toLowerCase();
  if (!base.endsWith('.txt')) return false;
  return (
    base.startsWith('requirements') ||
    /[-_.]requirements\.txt$/.test(base) ||
    (parts[parts.length - 2] ?? '').toLowerCase() === 'requirements'
  );
}

/**
 * pip requirements: pinned `name==version` lines (other specifiers ignored) and `-r` includes
 * inside the repository. Development scope for dev/test/lint/docs files.
 * @param {string} rel
 * @param {(rel: string) => string | null} read
 * @param {Set<string>} [visited]
 * @param {DependencyScope | null} [inherited]
 * @param {number} [depth]
 * @returns {Dependency[]}
 */
export function parseRequirements(rel, read, visited = new Set(), inherited = null, depth = 0) {
  if (visited.has(rel) || depth > 10) return [];
  visited.add(rel);
  const text = read(rel);
  if (text === null) return [];
  /** @type {DependencyScope} */
  const scope = isDevRequirementsFile(rel) ? 'development' : (inherited ?? 'runtime');
  /** @type {Dependency[]} */
  const out = [];
  for (const raw of text.replace(/\\\r?\n/g, ' ').split('\n')) {
    const line = raw.replace(/(?:^|\s)#.*$/, '').trim();
    if (!line) continue;
    const include = /^(?:-r|--requirement)(?:\s+|=)(\S+)/.exec(line);
    if (include) {
      const target = posix.normalize(posix.join(posix.dirname(rel), include[1] ?? ''));
      if (!target.startsWith('..') && !posix.isAbsolute(target)) {
        out.push(...parseRequirements(target, read, visited, scope, depth + 1));
      }
      continue;
    }
    if (line.startsWith('-')) continue;
    const m =
      /^([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[[^\]]*\])?\s*===?\s*([A-Za-z0-9][A-Za-z0-9.+!_-]*)\s*(?:$|[;\s])/.exec(
        line,
      );
    if (m)
      out.push(dependency('PyPI', normalisePythonName(m[1] ?? ''), m[2] ?? '', true, scope, rel));
  }
  return out;
}

/**
 * @param {Set<string>} set
 * @param {unknown} requirement PEP 508 requirement string
 */
function addRequirementName(set, requirement) {
  const m = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(asString(requirement));
  if (m) set.add(normalisePythonName(m[1] ?? ''));
}

/**
 * Direct Python dependencies declared by a pyproject.toml (PEP 621, PEP 735, Poetry, uv).
 * @param {string | null} text
 */
export function pyprojectRoots(text) {
  if (text === null) return null;
  const doc = parseToml(text);
  /** @type {Set<string>} */
  const prod = new Set();
  /** @type {Set<string>} */
  const dev = new Set();
  const project = isRecord(doc.project) ? doc.project : {};
  for (const r of asArray(project.dependencies)) addRequirementName(prod, r);
  const optional = project['optional-dependencies'];
  if (isRecord(optional))
    for (const list of Object.values(optional))
      for (const r of asArray(list)) addRequirementName(prod, r);
  const groups = doc['dependency-groups'];
  if (isRecord(groups))
    for (const list of Object.values(groups))
      for (const r of asArray(list)) addRequirementName(dev, r);
  const tool = isRecord(doc.tool) ? doc.tool : {};
  const poetry = isRecord(tool.poetry) ? tool.poetry : {};
  /**
   * @param {unknown} table
   * @param {Set<string>} into
   */
  const addKeys = (table, into) => {
    if (!isRecord(table)) return;
    for (const name of Object.keys(table))
      if (name.toLowerCase() !== 'python') into.add(normalisePythonName(name));
  };
  addKeys(poetry.dependencies, prod);
  addKeys(poetry['dev-dependencies'], dev);
  if (isRecord(poetry.group)) {
    for (const [group, definition] of Object.entries(poetry.group)) {
      if (isRecord(definition)) addKeys(definition.dependencies, group === 'main' ? prod : dev);
    }
  }
  const uv = isRecord(tool.uv) ? tool.uv : {};
  for (const r of asArray(uv['dev-dependencies'])) addRequirementName(dev, r);
  return { prod, dev };
}

/**
 * Poetry `poetry.lock` (categories or groups; reachability from pyproject.toml otherwise).
 * @param {string} text
 * @param {string} manifest
 * @param {string | null} [pyproject]
 */
export function parsePoetryLock(text, manifest, pyproject = null) {
  const packages = asArray(parseToml(text).package).filter(isRecord);
  const roots = pyprojectRoots(pyproject);
  /** @type {Map<string, string[]>} */
  const edges = new Map();
  for (const p of packages) {
    const name = normalisePythonName(asString(p.name));
    const deps = isRecord(p.dependencies)
      ? Object.keys(p.dependencies).map(normalisePythonName)
      : [];
    edges.set(name, [...(edges.get(name) ?? []), ...deps]);
  }
  const reach = roots ? reachableScopes(edges, roots.prod, roots.dev) : new Map();
  /** @type {Dependency[]} */
  const out = [];
  for (const p of packages) {
    const name = normalisePythonName(asString(p.name));
    const version = asString(p.version);
    const sourceType = isRecord(p.source) ? asString(p.source.type) : '';
    if (!name || !isPackageVersion(version) || ['directory', 'file', 'git'].includes(sourceType))
      continue;
    const category = asString(p.category);
    const groups = asArray(p.groups).map(asString);
    /** @type {DependencyScope} */
    let scope = reach.get(name) ?? 'unknown';
    if (category) scope = category === 'main' ? 'runtime' : 'development';
    else if (groups.length > 0) scope = groups.includes('main') ? 'runtime' : 'development';
    const direct = roots ? roots.prod.has(name) || roots.dev.has(name) : false;
    out.push(dependency('PyPI', name, version, direct, scope, manifest));
  }
  return out;
}

/**
 * Pipenv `Pipfile.lock` (default → runtime, develop → development).
 * @param {string} text
 * @param {string} manifest
 * @param {string | null} [pipfile]
 */
export function parsePipfileLock(text, manifest, pipfile = null) {
  const data = /** @type {unknown} */ (JSON.parse(text));
  /** @type {Set<string> | null} */
  let declared = null;
  if (pipfile !== null) {
    const doc = parseToml(pipfile);
    declared = new Set();
    for (const section of ['packages', 'dev-packages']) {
      const table = doc[section];
      if (isRecord(table))
        for (const name of Object.keys(table)) declared.add(normalisePythonName(name));
    }
  }
  /** @type {Dependency[]} */
  const out = [];
  for (const [section, scope] of /** @type {Array<[string, DependencyScope]>} */ ([
    ['default', 'runtime'],
    ['develop', 'development'],
  ])) {
    const deps = isRecord(data) ? data[section] : null;
    if (!isRecord(deps)) continue;
    for (const [raw, info] of Object.entries(deps)) {
      if (!isRecord(info)) continue;
      const version = asString(info.version).replace(/^===?/, '');
      if (!isPackageVersion(version)) continue;
      const name = normalisePythonName(raw);
      out.push(
        dependency('PyPI', name, version, declared ? declared.has(name) : false, scope, manifest),
      );
    }
  }
  return out;
}

/**
 * uv `uv.lock` (local packages give the direct dependencies; reachability gives the scopes).
 * @param {string} text
 * @param {string} manifest
 */
export function parseUvLock(text, manifest) {
  const packages = asArray(parseToml(text).package).filter(isRecord);
  /** @param {Record<string, unknown>} p */
  const isLocal = (p) => {
    const source = isRecord(p.source) ? p.source : {};
    return (
      ['editable', 'virtual', 'directory', 'path'].some((k) => k in source) ||
      source.workspace === true
    );
  };
  /** @param {unknown} list */
  const names = (list) =>
    asArray(list)
      .map((d) => (isRecord(d) ? normalisePythonName(asString(d.name)) : ''))
      .filter(Boolean);
  /** @type {Map<string, string[]>} */
  const edges = new Map();
  /** @type {Set<string>} */
  const prod = new Set();
  /** @type {Set<string>} */
  const dev = new Set();
  for (const p of packages) {
    const deps = names(p.dependencies);
    const optional = p['optional-dependencies'];
    if (isRecord(optional)) for (const list of Object.values(optional)) deps.push(...names(list));
    if (isLocal(p)) {
      for (const d of deps) prod.add(d);
      const groups = p['dev-dependencies'];
      if (isRecord(groups))
        for (const list of Object.values(groups)) for (const d of names(list)) dev.add(d);
      continue;
    }
    const name = normalisePythonName(asString(p.name));
    edges.set(name, [...(edges.get(name) ?? []), ...deps]);
  }
  const reach = reachableScopes(edges, prod, dev);
  /** @type {Dependency[]} */
  const out = [];
  for (const p of packages) {
    if (isLocal(p)) continue;
    const name = normalisePythonName(asString(p.name));
    const version = asString(p.version);
    if (!name || !isPackageVersion(version)) continue;
    out.push(
      dependency(
        'PyPI',
        name,
        version,
        prod.has(name) || dev.has(name),
        reach.get(name) ?? 'unknown',
        manifest,
      ),
    );
  }
  return out;
}

/**
 * Go `go.mod`: require directives (`// indirect` → indirect) with replace directives applied
 * (local replacements skipped). Versions without the leading `v`, as OSV expects.
 * @param {string} text
 * @param {string} manifest
 */
export function parseGoMod(text, manifest) {
  /** @type {Array<{ path: string, version: string, indirect: boolean }>} */
  const requires = [];
  /** @type {Map<string, { path: string, version: string } | null>} */
  const replaces = new Map();
  /**
   * @param {string} kind
   * @param {string} body
   * @param {string} comment
   */
  const handle = (kind, body, comment) => {
    const tokens = body.split(/\s+/).filter(Boolean).map(unquote);
    if (kind === 'require' && tokens.length >= 2) {
      requires.push({
        path: tokens[0] ?? '',
        version: tokens[1] ?? '',
        indirect: /\bindirect\b/.test(comment),
      });
    } else if (kind === 'replace') {
      const arrow = tokens.indexOf('=>');
      if (arrow <= 0) return;
      const target = tokens[arrow + 1] ?? '';
      const version = tokens[arrow + 2];
      replaces.set(
        tokens[0] ?? '',
        /^(?:\.{1,2}\/|\/)/.test(target) || !version ? null : { path: target, version },
      );
    }
  };
  let block = '';
  for (const raw of text.split('\n')) {
    const commentAt = raw.indexOf('//');
    const comment = commentAt === -1 ? '' : raw.slice(commentAt + 2);
    const line = (commentAt === -1 ? raw : raw.slice(0, commentAt)).trim();
    if (!line) continue;
    if (block) {
      if (line === ')') block = '';
      else handle(block, line, comment);
      continue;
    }
    const open = /^([a-z]+)\s*\($/.exec(line);
    if (open) {
      block = open[1] ?? '';
      continue;
    }
    const single = /^(require|replace)\s+(.+)$/.exec(line);
    if (single) handle(single[1] ?? '', single[2] ?? '', comment);
  }
  /** @type {Dependency[]} */
  const out = [];
  for (const r of requires) {
    const replacement = replaces.get(r.path);
    if (replacement === null) continue;
    const path = replacement ? replacement.path : r.path;
    const version = (replacement ? replacement.version : r.version).replace(/^v(?=\d)/, '');
    if (path && isPackageVersion(version))
      out.push(dependency('Go', path, version, !r.indirect, 'unknown', manifest));
  }
  return out;
}

/**
 * Names declared in a Cargo.toml: runtime (`[dependencies]`, target dependencies) and
 * development (`[dev-dependencies]`, `[build-dependencies]`); renamed packages resolved.
 * @param {Record<string, unknown>} doc
 * @param {Set<string>} prod
 * @param {Set<string>} dev
 */
function cargoDeclarations(doc, prod, dev) {
  /**
   * @param {unknown} table
   * @param {Set<string>} into
   */
  const add = (table, into) => {
    if (!isRecord(table)) return;
    for (const [key, value] of Object.entries(table)) {
      into.add(isRecord(value) && typeof value.package === 'string' ? value.package : key);
    }
  };
  /** @param {Record<string, unknown>} section */
  const addSection = (section) => {
    add(section.dependencies, prod);
    add(section['dev-dependencies'], dev);
    add(section['build-dependencies'], dev);
  };
  addSection(doc);
  if (isRecord(doc.target))
    for (const t of Object.values(doc.target)) if (isRecord(t)) addSection(t);
}

/**
 * Rust `Cargo.lock` (crates.io packages; local crates give the direct dependencies).
 * @param {string} text
 * @param {string} manifest
 * @param {string[]} [cargoTomls] Cargo.toml texts of the workspace (development scopes)
 */
export function parseCargoLock(text, manifest, cargoTomls = []) {
  const packages = asArray(parseToml(text).package).filter(isRecord);
  /** @type {Set<string>} */
  const prodNames = new Set();
  /** @type {Set<string>} */
  const devNames = new Set();
  for (const toml of cargoTomls) cargoDeclarations(parseToml(toml), prodNames, devNames);
  /** @param {Record<string, unknown>} p */
  const idOf = (p) => `${asString(p.name)} ${asString(p.version)}`;
  /** @type {Map<string, string[]>} */
  const byName = new Map();
  for (const p of packages)
    byName.set(asString(p.name), [...(byName.get(asString(p.name)) ?? []), idOf(p)]);
  /** @param {string} spec `name`, `name version` or `name version (source)` */
  const resolveSpec = (spec) => {
    const [name = '', version] = spec.split(' ');
    if (version) return `${name} ${version}`;
    const ids = byName.get(name) ?? [];
    return ids.length === 1 ? (ids[0] ?? null) : null;
  };
  /** @type {Map<string, string[]>} */
  const edges = new Map();
  /** @type {Set<string>} */
  const prod = new Set();
  /** @type {Set<string>} */
  const dev = new Set();
  for (const p of packages) {
    /** @type {string[]} */
    const deps = [];
    for (const spec of asArray(p.dependencies)) {
      const id = resolveSpec(asString(spec));
      if (id) deps.push(id);
    }
    if (!asString(p.source)) {
      for (const id of deps) {
        const name = id.split(' ')[0] ?? '';
        (devNames.has(name) && !prodNames.has(name) ? dev : prod).add(id);
      }
      continue;
    }
    edges.set(idOf(p), deps);
  }
  const reach = reachableScopes(edges, prod, dev);
  /** @type {Dependency[]} */
  const out = [];
  for (const p of packages) {
    const source = asString(p.source);
    if (
      !/^(?:registry|sparse)\+https:\/\/(?:github\.com\/rust-lang\/crates\.io-index|index\.crates\.io\/)/.test(
        source,
      )
    )
      continue;
    const name = asString(p.name);
    const version = asString(p.version);
    if (!name || !isPackageVersion(version)) continue;
    const id = idOf(p);
    out.push(
      dependency(
        'crates.io',
        name,
        version,
        prod.has(id) || dev.has(id),
        reach.get(id) ?? 'unknown',
        manifest,
      ),
    );
  }
  return out;
}

/**
 * PHP Composer `composer.lock` (packages → runtime, packages-dev → development).
 * @param {string} text
 * @param {string} manifest
 * @param {string | null} [composerJson]
 */
export function parseComposerLock(text, manifest, composerJson = null) {
  const data = /** @type {unknown} */ (JSON.parse(text));
  /** @type {Set<string>} */
  const declared = new Set();
  if (composerJson !== null) {
    try {
      const json = /** @type {unknown} */ (JSON.parse(composerJson));
      for (const field of ['require', 'require-dev']) {
        const table = isRecord(json) ? json[field] : null;
        if (isRecord(table))
          for (const name of Object.keys(table)) declared.add(name.toLowerCase());
      }
    } catch {
      // composer.json unreadable: no direct flags
    }
  }
  /** @type {Dependency[]} */
  const out = [];
  for (const [section, scope] of /** @type {Array<[string, DependencyScope]>} */ ([
    ['packages', 'runtime'],
    ['packages-dev', 'development'],
  ])) {
    for (const p of asArray(isRecord(data) ? data[section] : null)) {
      if (!isRecord(p)) continue;
      const name = asString(p.name);
      const version = asString(p.version).replace(/^v(?=\d)/, '');
      if (!name || !isPackageVersion(version)) continue;
      out.push(
        dependency('Packagist', name, version, declared.has(name.toLowerCase()), scope, manifest),
      );
    }
  }
  return out;
}

/**
 * Gems of the development/test groups of a Gemfile, and the others.
 * @param {string} text
 */
function gemfileGroups(text) {
  /** @type {Set<string>} */
  const dev = new Set();
  /** @type {Set<string>} */
  const prod = new Set();
  /** @type {Array<boolean | null>} */
  const stack = [];
  /** @param {string} list */
  const groupNames = (list) =>
    (list.match(/:\w+|["'][\w-]+["']/g) ?? []).map((s) => s.replace(/[:'"]/g, ''));
  /** @param {string[]} names */
  const isDevGroups = (names) =>
    names.length > 0 && names.every((n) => n === 'development' || n === 'test');
  for (const raw of text.split('\n')) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;
    const group = /^group\s+(.+?)\s+do\b/.exec(line);
    if (group) {
      stack.push(isDevGroups(groupNames(group[1] ?? '')));
      continue;
    }
    if (/\bdo(?:\s*\|[^|]*\|)?$/.test(line)) {
      stack.push(null);
      continue;
    }
    if (line === 'end') {
      stack.pop();
      continue;
    }
    const gem = /^gem\s+["']([^"']+)["'](.*)$/.exec(line);
    if (!gem) continue;
    const inline = /\bgroups?:\s*(\[[^\]]*\]|:\w+)/.exec(gem[2] ?? '');
    const isDev = inline ? isDevGroups(groupNames(inline[1] ?? '')) : stack.some((f) => f === true);
    (isDev ? dev : prod).add(gem[1] ?? '');
  }
  return { dev, prod };
}

/**
 * Bundler `Gemfile.lock` (GEM specs; DEPENDENCIES are direct; Gemfile groups give scopes).
 * @param {string} text
 * @param {string} manifest
 * @param {string | null} [gemfile]
 */
export function parseGemfileLock(text, manifest, gemfile = null) {
  /** @type {Map<string, { versions: Set<string>, deps: string[] }>} */
  const specs = new Map();
  /** @type {Set<string>} */
  const direct = new Set();
  let section = '';
  let inSpecs = false;
  /** @type {{ versions: Set<string>, deps: string[] } | null} */
  let current = null;
  for (const raw of text.split('\n')) {
    const line = stripCr(raw);
    if (!line.trim()) continue;
    if (!line.startsWith(' ')) {
      section = line.trim();
      inSpecs = false;
      current = null;
      continue;
    }
    const indent = line.length - line.trimStart().length;
    const content = line.trim();
    if (section === 'GEM') {
      if (indent === 2) {
        inSpecs = content === 'specs:';
        current = null;
      } else if (inSpecs && indent === 4) {
        const m = /^([^\s(]+)\s+\(([^)]+)\)$/.exec(content);
        current = null;
        if (!m) continue;
        const name = m[1] ?? '';
        current = specs.get(name) ?? { versions: new Set(), deps: [] };
        current.versions.add((m[2] ?? '').split('-')[0] ?? '');
        specs.set(name, current);
      } else if (inSpecs && indent >= 6 && current) {
        const m = /^([^\s(]+)/.exec(content);
        if (m) current.deps.push(m[1] ?? '');
      }
    } else if (section === 'DEPENDENCIES' && indent === 2) {
      const m = /^([^\s(!]+)(!)?/.exec(content);
      if (m && !m[2]) direct.add(m[1] ?? '');
    }
  }
  /** @type {Map<string, string[]>} */
  const edges = new Map([...specs].map(([name, spec]) => [name, spec.deps]));
  /** @type {Map<string, DependencyScope>} */
  let reach = new Map();
  if (gemfile !== null) {
    const groups = gemfileGroups(gemfile);
    const devRoots = [...direct].filter((n) => groups.dev.has(n) && !groups.prod.has(n));
    reach = reachableScopes(
      edges,
      [...direct].filter((n) => !devRoots.includes(n)),
      devRoots,
    );
  }
  /** @type {Dependency[]} */
  const out = [];
  for (const [name, spec] of specs) {
    for (const version of spec.versions) {
      if (!isPackageVersion(version)) continue;
      out.push(
        dependency(
          'RubyGems',
          name,
          version,
          direct.has(name),
          reach.get(name) ?? 'unknown',
          manifest,
        ),
      );
    }
  }
  return out;
}

/**
 * Dart / Flutter `pubspec.lock` (hosted packages).
 * @param {string} text
 * @param {string} manifest
 */
export function parsePubspecLock(text, manifest) {
  const doc = parseYamlLite(text);
  const packages = isRecord(doc.packages) ? doc.packages : {};
  /** @type {Dependency[]} */
  const out = [];
  for (const [name, info] of Object.entries(packages)) {
    if (!isRecord(info)) continue;
    const version = asString(info.version);
    const kind = asString(info.dependency);
    if (asString(info.source) !== 'hosted' || !isPackageVersion(version)) continue;
    const direct = kind.startsWith('direct');
    /** @type {DependencyScope} */
    const scope = kind === 'direct dev' ? 'development' : direct ? 'runtime' : 'unknown';
    out.push(dependency('Pub', name, version, direct, scope, manifest));
  }
  return out;
}

/** @param {DependencyScope} a @param {DependencyScope} b @returns {DependencyScope} */
function mergeScope(a, b) {
  if (a === 'runtime' || b === 'runtime') return 'runtime';
  if (a === 'unknown' || b === 'unknown') return 'unknown';
  return 'development';
}

/**
 * De-duplicates by (ecosystem, name, version): direct and runtime win when any occurrence is.
 * @param {Dependency[]} deps
 * @returns {Dependency[]}
 */
export function mergeDependencies(deps) {
  /** @type {Map<string, Dependency>} */
  const map = new Map();
  for (const d of deps) {
    if (
      !d.name ||
      d.name.length > 300 ||
      !d.version ||
      d.version.length > 100 ||
      !isRelativePath(d.manifest)
    )
      continue;
    const key = `${d.ecosystem}\0${d.name}\0${d.version}`;
    const previous = map.get(key);
    if (!previous) {
      map.set(key, { ...d });
      continue;
    }
    if (d.direct && !previous.direct) {
      previous.direct = true;
      previous.manifest = d.manifest;
    }
    previous.scope = mergeScope(previous.scope, d.scope);
  }
  return [...map.values()].sort(
    (a, b) =>
      a.ecosystem.localeCompare(b.ecosystem) ||
      a.name.localeCompare(b.name) ||
      a.version.localeCompare(b.version),
  );
}

/**
 * Dependency inventory of the repository: lock files and manifests of every supported
 * ecosystem found by a bounded walk (excluded folders skipped).
 * @param {Context} ctx
 * @returns {{ dependencies: Dependency[], manifests: string[], truncated: boolean }}
 */
export function scanDependencies(ctx) {
  const files = walkFiles(ctx.root, '', pruneExcluded, { warn: ctx.warn });
  const fileSet = new Set(files);
  /** @type {Dependency[]} */
  const all = [];
  /** @type {string[]} */
  const manifests = [];
  /** @param {string} rel */
  const read = (rel) => readRepoText(ctx.root, rel, LIMITS.manifestBytes);
  /**
   * @param {string} rel
   * @param {string} name
   */
  const sibling = (rel, name) => {
    const dir = posix.dirname(rel);
    const path = dir === '.' ? name : `${dir}/${name}`;
    return fileSet.has(path) ? readRepoText(ctx.root, path, LIMITS.configFileBytes) : null;
  };
  /**
   * @param {string} rel
   * @param {(text: string) => Dependency[]} parse
   */
  const run = (rel, parse) => {
    const text = read(rel);
    if (text === null) {
      ctx.warn(`skipped ${rel}: unreadable or larger than ${LIMITS.manifestBytes / MB} MB`);
      return;
    }
    try {
      all.push(...parse(text));
      manifests.push(rel);
    } catch (err) {
      ctx.warn(`could not parse ${rel}: ${errorMessage(err)}`);
    }
  };
  /** @param {string} dir */
  const filesUnder = (dir) => (dir === '.' ? files : files.filter((f) => f.startsWith(`${dir}/`)));
  /** @param {string} rel package.json files of the lock file's tree (workspaces) */
  const npmRoots = (rel) =>
    npmDeclarations(
      filesUnder(posix.dirname(rel))
        .filter((f) => posix.basename(f) === 'package.json')
        .slice(0, 500)
        .map((f) => readRepoJson(ctx.root, f, LIMITS.configFileBytes)),
    );
  /** @param {string} rel nearest Directory.Packages.props of a project */
  const centralFor = (rel) => {
    let dir = posix.dirname(rel);
    for (;;) {
      const path = dir === '.' ? 'Directory.Packages.props' : `${dir}/Directory.Packages.props`;
      if (fileSet.has(path)) {
        const text = readRepoText(ctx.root, path, LIMITS.configFileBytes);
        return text ? parseCentralPackages(text) : null;
      }
      if (dir === '.') return null;
      dir = posix.dirname(dir);
    }
  };
  const lockedDirs = new Set(
    files.filter((f) => posix.basename(f) === 'packages.lock.json').map((f) => posix.dirname(f)),
  );
  /** @type {Set<string>} */
  const centralDone = new Set();
  for (const rel of files) {
    const base = posix.basename(rel);
    const lower = base.toLowerCase();
    if (base === 'package-lock.json' || base === 'npm-shrinkwrap.json') {
      run(rel, (t) => {
        const pkg = sibling(rel, 'package.json');
        const json = pkg ? tryParseJson(pkg) : undefined;
        return parseNpmLock(t, rel, isRecord(json) ? npmDeclarations([json]) : null);
      });
    } else if (base === 'yarn.lock') {
      run(rel, (t) =>
        /^__metadata:/m.test(t)
          ? parseYarnBerry(t, rel, npmRoots(rel))
          : parseYarnClassic(t, rel, npmRoots(rel)),
      );
    } else if (base === 'pnpm-lock.yaml') {
      run(rel, (t) => parsePnpmLock(t, rel));
    } else if (base === 'packages.lock.json') {
      const dir = posix.dirname(rel);
      const project =
        files.find((f) => posix.dirname(f) === dir && /\.(?:cs|fs|vb)proj$/i.test(f)) ?? '';
      const projectText = project
        ? (readRepoText(ctx.root, project, LIMITS.configFileBytes) ?? '')
        : '';
      const isTest =
        /<IsTestProject>\s*true\s*</i.test(projectText) ||
        /Include="Microsoft\.NET\.Test\.Sdk"/i.test(projectText) ||
        /(?:^|[./-])(?:unit|integration)?tests?\.(?:cs|fs|vb)proj$/i.test(posix.basename(project));
      run(rel, (t) => parseNugetLock(t, rel, isTest));
    } else if (/\.(?:cs|fs|vb)proj$/i.test(base) && !lockedDirs.has(posix.dirname(rel))) {
      const central = centralFor(rel);
      run(rel, (t) => parseCsproj(t, rel, central?.versions, central?.props));
    } else if (base === 'Directory.Packages.props' && !centralDone.has(rel)) {
      centralDone.add(rel);
      run(rel, (t) =>
        parseCentralPackages(t).globals.map((g) =>
          dependency('NuGet', g.name, g.version, true, 'development', rel),
        ),
      );
    } else if (lower === 'packages.config') {
      run(rel, (t) => parsePackagesConfig(t, rel));
    } else if (base === 'pom.xml') {
      run(rel, (t) => parsePom(t, rel));
    } else if (
      base === 'gradle.lockfile' ||
      base === 'buildscript-gradle.lockfile' ||
      /\/dependency-locks\/[^/]+\.lockfile$/.test(rel)
    ) {
      const buildScript = sibling(rel, 'build.gradle') ?? sibling(rel, 'build.gradle.kts') ?? '';
      run(rel, (t) => parseGradleLockfile(t, rel, buildScript));
    } else if (isRequirementsFile(rel)) {
      run(rel, () => parseRequirements(rel, read));
    } else if (base === 'poetry.lock') {
      run(rel, (t) => parsePoetryLock(t, rel, sibling(rel, 'pyproject.toml')));
    } else if (base === 'Pipfile.lock') {
      run(rel, (t) => parsePipfileLock(t, rel, sibling(rel, 'Pipfile')));
    } else if (base === 'uv.lock') {
      run(rel, (t) => parseUvLock(t, rel));
    } else if (base === 'go.mod') {
      run(rel, (t) => parseGoMod(t, rel));
    } else if (base === 'Cargo.lock') {
      const tomls = filesUnder(posix.dirname(rel))
        .filter((f) => posix.basename(f) === 'Cargo.toml')
        .slice(0, 200)
        .map((f) => readRepoText(ctx.root, f, LIMITS.configFileBytes) ?? '');
      run(rel, (t) => parseCargoLock(t, rel, tomls));
    } else if (base === 'composer.lock') {
      run(rel, (t) => parseComposerLock(t, rel, sibling(rel, 'composer.json')));
    } else if (base === 'Gemfile.lock' || base === 'gems.locked') {
      run(rel, (t) =>
        parseGemfileLock(t, rel, sibling(rel, base === 'gems.locked' ? 'gems.rb' : 'Gemfile')),
      );
    } else if (base === 'pubspec.lock') {
      run(rel, (t) => parsePubspecLock(t, rel));
    }
  }
  let dependencies = mergeDependencies(all);
  const truncated = dependencies.length > LIMITS.dependencies;
  if (truncated) {
    ctx.warn(
      `only ${LIMITS.dependencies} of ${dependencies.length} dependencies are reported (direct and runtime first)`,
    );
    // Keep the most relevant ones: direct before transitive, runtime before the others.
    const rank = (/** @type {Dependency} */ d) =>
      (d.direct ? 0 : 2) + (d.scope === 'runtime' ? 0 : 1);
    const kept = new Set(
      [...dependencies].sort((a, b) => rank(a) - rank(b)).slice(0, LIMITS.dependencies),
    );
    dependencies = dependencies.filter((d) => kept.has(d));
  }
  return { dependencies, manifests, truncated };
}

// ---------------------------------------------------------------------------------------------
// Test results: JUnit XML, TRX, `go test -json`
// ---------------------------------------------------------------------------------------------

/**
 * @typedef {{ suite: string, name: string, message: string }} TestFailure
 * @typedef {'passed' | 'failed' | 'skipped' | 'error'} TestCaseStatus
 * @typedef {{ suite: string, name: string, status: TestCaseStatus, durationMs: number | null, message: string | null }} TestCase
 *
 * @typedef {object} TestSummary
 * @property {number} total
 * @property {number} passed
 * @property {number} failed `error` cases included
 * @property {number} skipped
 * @property {number | null} durationMs
 * @property {TestFailure[]} failures
 * @property {TestCase[]} cases every test case (at most LIMITS.testCases)
 */

/**
 * @param {string} suite
 * @param {string} name
 * @param {string} message
 * @returns {TestFailure}
 */
function testFailure(suite, name, message) {
  return {
    suite: truncate(stripControl(suite).trim(), 300),
    name: truncate(stripControl(name).trim(), 300),
    message: truncate(
      redactSecrets(stripControl(message.slice(0, 20_000)).trim()),
      LIMITS.failureMessage,
    ),
  };
}

/**
 * One test case: bounded names, duration in milliseconds, redacted message (failures only).
 * @param {string} suite
 * @param {string} name
 * @param {TestCaseStatus} status
 * @param {number | null} seconds
 * @param {string} message
 * @returns {TestCase}
 */
function testCase(suite, name, status, seconds, message) {
  const text =
    status === 'passed'
      ? ''
      : truncate(
          redactSecrets(stripControl(message.slice(0, 20_000)).trim()),
          LIMITS.failureMessage,
        );
  return {
    suite: truncate(stripControl(suite).trim(), 300),
    name: truncate(stripControl(name).trim(), 300) || '(unnamed test)',
    status,
    durationMs:
      seconds === null || !Number.isFinite(seconds) || seconds < 0
        ? null
        : Math.min(2_147_483_647, Math.round(seconds * 1000)),
    message: text || null,
  };
}

/**
 * At most LIMITS.testCases cases, failed and errored ones first (the order is kept otherwise).
 * @param {TestCase[]} cases
 * @returns {TestCase[]}
 */
export function capTestCases(cases) {
  if (cases.length <= LIMITS.testCases) return cases;
  const failing = (/** @type {TestCase} */ c) => c.status === 'failed' || c.status === 'error';
  return [...cases.filter(failing), ...cases.filter((c) => !failing(c))].slice(0, LIMITS.testCases);
}

/**
 * Collects the cases of one report file: at most LIMITS.testCases failed or errored cases and as
 * many others (memory bound; `capTestCases` keeps the failing ones first).
 */
function caseCollector() {
  /** @type {TestCase[]} */
  const cases = [];
  let failing = 0;
  let others = 0;
  return {
    cases,
    /** @param {TestCase} c */
    add(c) {
      const failed = c.status === 'failed' || c.status === 'error';
      if (failed ? failing >= LIMITS.testCases : others >= LIMITS.testCases) return;
      cases.push(c);
      if (failed) failing++;
      else others++;
    },
  };
}

/**
 * @param {number} total
 * @param {number} failed
 * @param {number} skipped
 * @param {number | null} durationSeconds
 * @param {TestFailure[]} failures
 * @param {TestCase[]} [cases]
 * @returns {TestSummary}
 */
function testSummary(total, failed, skipped, durationSeconds, failures, cases = []) {
  const t = Math.max(0, Math.round(total));
  const f = Math.min(t, Math.max(0, Math.round(failed)));
  const s = Math.min(t - f, Math.max(0, Math.round(skipped)));
  return {
    total: t,
    passed: t - f - s,
    failed: f,
    skipped: s,
    durationMs:
      durationSeconds === null || durationSeconds < 0 ? null : Math.round(durationSeconds * 1000),
    failures: failures.slice(0, LIMITS.testFailures),
    cases: capTestCases(cases),
  };
}

/**
 * JUnit XML (`<testsuites>`, nested `<testsuite>`, `<testcase>` with `<failure>`, `<error>`,
 * `<skipped>`). Test cases are counted; the aggregate attributes are used when a report has
 * no test case.
 * @param {string} xml
 * @returns {TestSummary}
 */
export function parseJUnit(xml) {
  /** @type {string[]} */
  const suites = [];
  /** @type {Array<Record<string, string>>} */
  const topSuites = [];
  /** @type {Record<string, string> | null} */
  let rootAttrs = null;
  let total = 0;
  let failed = 0;
  let skipped = 0;
  let caseSeconds = 0;
  let hasCaseTime = false;
  /** @type {TestFailure[]} */
  const failures = [];
  const collected = caseCollector();
  /** @type {{ name: string, classname: string, suite: string, status: 'passed' | 'failed' | 'skipped', error: boolean, seconds: number | null, message: string } | null} */
  let current = null;
  let capture = false;
  const finish = () => {
    if (!current) return;
    total++;
    const suite = current.classname || current.suite;
    if (current.status === 'failed') {
      failed++;
      if (failures.length < LIMITS.testFailures) {
        failures.push(testFailure(suite, current.name, current.message));
      }
    } else if (current.status === 'skipped') skipped++;
    const status = current.status === 'failed' && current.error ? 'error' : current.status;
    collected.add(testCase(suite, current.name, status, current.seconds, current.message));
    current = null;
  };
  scanXml(xml, (event) => {
    if (event.type === 'open') {
      const name = localName(event.name);
      if (name === 'testsuites' && rootAttrs === null && suites.length === 0)
        rootAttrs = event.attrs;
      else if (name === 'testsuite') {
        if (suites.length === 0) topSuites.push(event.attrs);
        if (!event.selfClosing) suites.push(event.attrs.name ?? event.attrs.package ?? '');
      } else if (name === 'testcase') {
        finish();
        const seconds = toNumber(event.attrs.time);
        if (seconds !== null) {
          caseSeconds += seconds;
          hasCaseTime = true;
        }
        current = {
          name: event.attrs.name ?? '',
          classname: event.attrs.classname ?? event.attrs.class ?? '',
          suite: suites[suites.length - 1] ?? '',
          status: 'passed',
          error: false,
          seconds,
          message: '',
        };
        if (event.selfClosing) finish();
      } else if (current && (name === 'failure' || name === 'error')) {
        if (current.status !== 'failed') current.error = name === 'error';
        current.status = 'failed';
        const attrMessage = event.attrs.message ?? '';
        if (attrMessage && current.message.length < 4000) current.message += `${attrMessage}\n`;
        capture = !event.selfClosing;
      } else if (current && name === 'skipped' && current.status !== 'failed') {
        current.status = 'skipped';
      }
    } else if (event.type === 'close') {
      const name = localName(event.name);
      if (name === 'testcase') finish();
      else if (name === 'testsuite') suites.pop();
      else if (name === 'failure' || name === 'error') capture = false;
    } else if (capture && current && current.message.length < 4000) {
      current.message += event.text;
    }
  });
  finish();
  /** @param {Record<string, string> | null} attrs @param {string} key */
  const attr = (attrs, key) => (attrs ? toNumber(attrs[key]) : null);
  /** @type {number | null} */
  let seconds = attr(rootAttrs, 'time');
  if (seconds === null && topSuites.some((s) => toNumber(s.time) !== null)) {
    seconds = topSuites.reduce((sum, s) => sum + (toNumber(s.time) ?? 0), 0);
  }
  if (seconds === null && hasCaseTime) seconds = caseSeconds;
  if (total === 0) {
    /** @param {string} key */
    const aggregate = (key) =>
      attr(rootAttrs, key) ?? topSuites.reduce((sum, s) => sum + (toNumber(s[key]) ?? 0), 0);
    const skippedCount = aggregate('skipped') || aggregate('disabled');
    return testSummary(
      aggregate('tests'),
      aggregate('failures') + aggregate('errors'),
      skippedCount,
      seconds,
      [],
    );
  }
  return testSummary(total, failed, skipped, seconds, failures, collected.cases);
}

/**
 * `hh:mm:ss.fffffff` duration of TRX files, in seconds.
 * @param {string | undefined} text
 */
function parseTrxDuration(text) {
  const m = /^(\d+):(\d{2}):(\d{2}(?:\.\d+)?)$/.exec((text ?? '').trim());
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : null;
}

/**
 * Visual Studio TRX (`<UnitTestResult outcome>`, `<Counters>` when no result is listed).
 * @param {string} xml
 * @returns {TestSummary}
 */
export function parseTrx(xml) {
  /** @type {Map<string, string>} */
  const classNames = new Map();
  /** @type {Array<{ testId: string, name: string, message: string }>} */
  const failedResults = [];
  /** @type {Array<{ testId: string, name: string, status: TestCaseStatus, seconds: number | null, result: { message: string } | null }>} */
  const results = [];
  /** @type {Record<string, string> | null} */
  let counters = null;
  /** @type {Record<string, string> | null} */
  let times = null;
  let total = 0;
  let failed = 0;
  let skipped = 0;
  let resultSeconds = 0;
  let resultDepth = 0;
  /** @type {string | null} */
  let unitTestId = null;
  /** @type {{ testId: string, name: string, message: string } | null} */
  let current = null;
  let capture = '';
  scanXml(xml, (event) => {
    if (event.type === 'open') {
      const name = localName(event.name);
      if (name === 'UnitTestResult') {
        const nested = resultDepth > 0;
        if (!event.selfClosing) resultDepth++;
        if (nested) return;
        total++;
        const duration = parseTrxDuration(event.attrs.duration);
        resultSeconds += duration ?? 0;
        const outcome = (event.attrs.outcome ?? '').toLowerCase();
        /** @type {TestCaseStatus} */
        let status = 'passed';
        if (['failed', 'error', 'timeout', 'aborted'].includes(outcome)) {
          failed++;
          status = outcome === 'failed' ? 'failed' : 'error';
          current = {
            testId: event.attrs.testId ?? '',
            name: event.attrs.testName ?? '',
            message: '',
          };
          failedResults.push(current);
        } else if (!['passed', 'passedbutrunaborted', 'completed'].includes(outcome)) {
          skipped++;
          status = 'skipped';
        }
        const failing = status === 'failed' || status === 'error';
        if (results.length < (failing ? LIMITS.testCases * 2 : LIMITS.testCases)) {
          results.push({
            testId: event.attrs.testId ?? '',
            name: event.attrs.testName ?? '',
            status,
            seconds: duration,
            result: failing ? current : null,
          });
        }
        if (event.selfClosing) current = null;
      } else if (current && (name === 'Message' || name === 'StackTrace')) {
        capture = name;
        if (name === 'StackTrace' && current.message.length < 4000) current.message += '\n';
      } else if (name === 'UnitTest') {
        unitTestId = event.attrs.id ?? null;
      } else if (name === 'TestMethod' && unitTestId) {
        classNames.set(unitTestId, event.attrs.className ?? '');
      } else if (name === 'Counters') {
        counters = event.attrs;
      } else if (name === 'Times') {
        times = event.attrs;
      }
    } else if (event.type === 'close') {
      const name = localName(event.name);
      if (name === 'UnitTestResult') {
        resultDepth = Math.max(0, resultDepth - 1);
        if (resultDepth === 0) current = null;
      } else if (name === 'Message' || name === 'StackTrace') capture = '';
      else if (name === 'UnitTest') unitTestId = null;
    } else if (capture && current && current.message.length < 4000) {
      current.message += event.text;
    }
  });
  const timeAttrs = /** @type {Record<string, string> | null} */ (times);
  let seconds = null;
  if (timeAttrs) {
    const start = Date.parse(timeAttrs.start ?? '');
    const finish = Date.parse(timeAttrs.finish ?? '');
    if (Number.isFinite(start) && Number.isFinite(finish) && finish >= start)
      seconds = (finish - start) / 1000;
  }
  if (seconds === null && total > 0) seconds = resultSeconds;
  if (total === 0 && counters) {
    /** @type {Record<string, string>} */
    const c = counters;
    const n = (/** @type {string} */ key) => toNumber(c[key]) ?? 0;
    const failedCount = n('failed') + n('error') + n('timeout') + n('aborted');
    return testSummary(
      n('total'),
      failedCount,
      n('total') - n('passed') - failedCount,
      seconds,
      [],
    );
  }
  const failures = failedResults.map((r) =>
    testFailure(classNames.get(r.testId) ?? '', r.name, r.message),
  );
  const cases = results.map((r) =>
    testCase(classNames.get(r.testId) ?? '', r.name, r.status, r.seconds, r.result?.message ?? ''),
  );
  return testSummary(total, failed, skipped, seconds, failures, cases);
}

/**
 * `go test -json` output: test-level pass/fail/skip events (sub-tests included); a failed
 * package without failed test (build error) counts as one failure.
 * @param {string} text
 * @returns {TestSummary | null} null when the text holds no test event
 */
export function parseGoTestJson(text) {
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let seconds = 0;
  let hasElapsed = false;
  let events = 0;
  /** @type {Map<string, string>} */
  const output = new Map();
  /** @type {Set<string>} */
  const packagesWithFailures = new Set();
  /** @type {TestFailure[]} */
  const failures = [];
  const collected = caseCollector();
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line.startsWith('{')) continue;
    /** @type {unknown} */
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(event) || typeof event.Action !== 'string') continue;
    events++;
    const action = event.Action;
    const pkg = asString(event.Package) || asString(event.ImportPath);
    const test = asString(event.Test);
    const key = `${pkg}\0${test}`;
    if (action === 'output') {
      const previous = output.get(key) ?? '';
      output.set(key, (previous + asString(event.Output)).slice(-4000));
      continue;
    }
    if (test) {
      if (action === 'pass') passed++;
      else if (action === 'skip') skipped++;
      else if (action === 'fail') {
        failed++;
        packagesWithFailures.add(pkg);
        if (failures.length < LIMITS.testFailures)
          failures.push(testFailure(pkg, test, output.get(key) ?? ''));
      }
      if (action === 'pass' || action === 'skip' || action === 'fail') {
        const status = action === 'pass' ? 'passed' : action === 'skip' ? 'skipped' : 'failed';
        collected.add(testCase(pkg, test, status, toNumber(event.Elapsed), output.get(key) ?? ''));
      }
      if (action !== 'run' && action !== 'pause' && action !== 'cont') output.delete(key);
      continue;
    }
    if (action === 'pass' || action === 'fail') {
      const elapsed = toNumber(event.Elapsed);
      if (elapsed !== null) {
        seconds += elapsed;
        hasElapsed = true;
      }
    }
    if ((action === 'fail' || action === 'build-fail') && !packagesWithFailures.has(pkg)) {
      packagesWithFailures.add(pkg);
      failed++;
      if (failures.length < LIMITS.testFailures) {
        failures.push(testFailure(pkg, '(package)', output.get(key) ?? 'package failed'));
      }
      collected.add(testCase(pkg, '(package)', 'error', null, output.get(key) ?? 'package failed'));
    }
  }
  if (events === 0) return null;
  return testSummary(
    passed + failed + skipped,
    failed,
    skipped,
    hasElapsed ? seconds : null,
    failures,
    collected.cases,
  );
}

/**
 * Test summary of one report file, by content (JUnit, TRX, go test JSON), or null.
 * @param {string} text
 */
export function parseTestReport(text) {
  const head = text.trimStart();
  if (head.startsWith('<')) {
    const root = xmlRootName(text);
    if (root === 'testsuites' || root === 'testsuite') return parseJUnit(text);
    if (root === 'TestRun') return parseTrx(text);
    return null;
  }
  return head.startsWith('{') ? parseGoTestJson(text) : null;
}

/**
 * Sum of test summaries (null when there is none).
 * @param {TestSummary[]} summaries
 * @returns {TestSummary | null}
 */
export function combineTestSummaries(summaries) {
  if (summaries.length === 0) return null;
  const durations = summaries.map((s) => s.durationMs).filter((d) => d !== null);
  return {
    total: summaries.reduce((n, s) => n + s.total, 0),
    passed: summaries.reduce((n, s) => n + s.passed, 0),
    failed: summaries.reduce((n, s) => n + s.failed, 0),
    skipped: summaries.reduce((n, s) => n + s.skipped, 0),
    durationMs: durations.length > 0 ? durations.reduce((n, d) => n + d, 0) : null,
    failures: summaries.flatMap((s) => s.failures).slice(0, LIMITS.testFailures),
    cases: capTestCases(summaries.flatMap((s) => s.cases)),
  };
}

/**
 * Test cases within LIMITS.testCasesBytes of JSON: messages shortened first, then the passed and
 * skipped cases dropped (failed ones are kept first).
 * @param {TestCase[]} cases
 * @param {(message: string) => void} warn
 * @returns {TestCase[]}
 */
export function fitTestCases(cases, warn) {
  const size = (/** @type {TestCase[]} */ list) => Buffer.byteLength(JSON.stringify(list));
  if (size(cases) <= LIMITS.testCasesBytes) return cases;
  const short = cases.map((c) =>
    c.message && c.message.length > 300 ? { ...c, message: truncate(c.message, 300) } : c,
  );
  if (size(short) <= LIMITS.testCasesBytes) {
    warn('test case messages shortened to keep the report within the platform limits');
    return short;
  }
  /** @type {TestCase[]} */
  const kept = [];
  let bytes = 2;
  const failing = short.filter((c) => c.status === 'failed' || c.status === 'error');
  const others = short.filter((c) => c.status !== 'failed' && c.status !== 'error');
  for (const c of [...failing, ...others]) {
    const cost = Buffer.byteLength(JSON.stringify(c)) + 1;
    if (bytes + cost > LIMITS.testCasesBytes) break;
    kept.push(c);
    bytes += cost;
  }
  warn(`only ${kept.length} of ${cases.length} test cases are detailed (size limit)`);
  return kept;
}

/**
 * Test results of the run: files matching `commands.testReports`, or the `--junit` values
 * (globs, files, or directories meaning every report below them). The format of each file is
 * detected by content; other files are ignored.
 * @param {Context} ctx
 * @param {string[] | null} [explicit] `--junit` values
 */
export function collectTests(ctx, explicit = null) {
  /** @type {string[]} */
  let files;
  if (explicit && explicit.length > 0) {
    const values = explicit.map((value) => {
      const abs = resolve(ctx.root, value);
      const isDir =
        !hasWildcard(value) && isInside(ctx.root, abs) && isRepoDirectory(ctx.root, abs);
      return isDir ? `${relative(ctx.root, abs).split(sep).join('/') || '.'}/**/*` : value;
    });
    files = resolveFileArguments(ctx, values, 'test report');
  } else {
    files = globFiles(ctx.root, ctx.project.commands.testReports, ctx.warn);
  }
  /** @type {TestSummary[]} */
  const summaries = [];
  for (const rel of files) {
    const buf = readUserFile(ctx.root, rel, LIMITS.reportFileBytes);
    if (!buf) {
      ctx.warn(
        `skipped test report ${rel}: unreadable or larger than ${LIMITS.reportFileBytes / MB} MB`,
      );
      continue;
    }
    if (isBinary(buf)) continue;
    const summary = parseTestReport(decodeText(buf));
    if (summary) summaries.push(summary);
  }
  const tests = combineTestSummaries(summaries);
  if (
    tests &&
    tests.failures.length >= LIMITS.testFailures &&
    tests.failed > tests.failures.length
  ) {
    ctx.warn(`only the first ${LIMITS.testFailures} of ${tests.failed} test failures are detailed`);
  }
  if (tests && tests.cases.length < tests.total && tests.cases.length >= LIMITS.testCases) {
    ctx.warn(`only ${tests.cases.length} of ${tests.total} test cases are detailed`);
  }
  return { tests, files: summaries.length };
}

// ---------------------------------------------------------------------------------------------
// Coverage: lcov, Cobertura, JaCoCo
// ---------------------------------------------------------------------------------------------

/**
 * @typedef {{ linesFound: number, linesHit: number, branchesFound: number, branchesHit: number }} CoverageCounts
 * @typedef {{ lines: number | null, branches: number | null }} Coverage
 */

/**
 * lcov tracefile totals (LF/LH, BRF/BRH; DA/BRDA lines when a record has no totals).
 * @param {string} text
 * @returns {CoverageCounts}
 */
export function parseLcov(text) {
  const counts = { linesFound: 0, linesHit: 0, branchesFound: 0, branchesHit: 0 };
  let record = { lf: -1, lh: -1, brf: -1, brh: -1, da: 0, daHit: 0, brda: 0, brdaHit: 0 };
  const flush = () => {
    counts.linesFound += record.lf >= 0 ? record.lf : record.da;
    counts.linesHit += record.lh >= 0 ? record.lh : record.daHit;
    counts.branchesFound += record.brf >= 0 ? record.brf : record.brda;
    counts.branchesHit += record.brh >= 0 ? record.brh : record.brdaHit;
    record = { lf: -1, lh: -1, brf: -1, brh: -1, da: 0, daHit: 0, brda: 0, brdaHit: 0 };
  };
  let open = false;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    const colon = line.indexOf(':');
    const tag = colon === -1 ? line : line.slice(0, colon);
    const value = colon === -1 ? '' : line.slice(colon + 1);
    if (tag === 'SF') open = true;
    else if (tag === 'end_of_record') {
      flush();
      open = false;
    } else if (tag === 'LF') record.lf = toNonNegativeInt(value) ?? 0;
    else if (tag === 'LH') record.lh = toNonNegativeInt(value) ?? 0;
    else if (tag === 'BRF') record.brf = toNonNegativeInt(value) ?? 0;
    else if (tag === 'BRH') record.brh = toNonNegativeInt(value) ?? 0;
    else if (tag === 'DA') {
      record.da++;
      if ((toNumber(value.split(',')[1]) ?? 0) > 0) record.daHit++;
    } else if (tag === 'BRDA') {
      record.brda++;
      const taken = value.split(',')[3] ?? '-';
      if (taken !== '-' && (toNumber(taken) ?? 0) > 0) record.brdaHit++;
    }
  }
  if (open) flush();
  return counts;
}

/**
 * Root totals of a Cobertura report: counts when present, rates otherwise.
 * @param {string} xml
 * @returns {{ counts: CoverageCounts | null, rates: Coverage } | null}
 */
export function parseCobertura(xml) {
  /** @type {Record<string, string> | null} */
  let attrs = null;
  scanXml(xml, (event) => {
    if (event.type !== 'open') return true;
    if (localName(event.name) === 'coverage') attrs = event.attrs;
    return false;
  });
  if (!attrs) return null;
  /** @type {Record<string, string>} */
  const a = attrs;
  const rate = (/** @type {string} */ key) => {
    const v = toNumber(a[key]);
    return v === null ? null : round2(v * 100);
  };
  const linesValid = toNumber(a['lines-valid']);
  const linesCovered = toNumber(a['lines-covered']);
  const branchesValid = toNumber(a['branches-valid']);
  const branchesCovered = toNumber(a['branches-covered']);
  const counts =
    linesValid !== null && linesCovered !== null
      ? {
          linesFound: linesValid,
          linesHit: linesCovered,
          branchesFound: branchesValid ?? 0,
          branchesHit: branchesCovered ?? 0,
        }
      : null;
  const branches = branchesValid === 0 ? null : rate('branch-rate');
  return { counts, rates: { lines: rate('line-rate'), branches } };
}

/**
 * Report-level LINE and BRANCH counters of a JaCoCo XML report.
 * @param {string} xml
 * @returns {CoverageCounts | null}
 */
export function parseJacoco(xml) {
  let depth = 0;
  let isReport = false;
  /** @type {CoverageCounts | null} */
  let counts = null;
  scanXml(xml, (event) => {
    if (event.type === 'open') {
      const name = localName(event.name);
      if (depth === 0 && name === 'report') isReport = true;
      if (isReport && depth === 1 && name === 'counter') {
        const missed = toNumber(event.attrs.missed) ?? 0;
        const covered = toNumber(event.attrs.covered) ?? 0;
        counts ??= { linesFound: 0, linesHit: 0, branchesFound: 0, branchesHit: 0 };
        if (event.attrs.type === 'LINE') {
          counts.linesFound = missed + covered;
          counts.linesHit = covered;
        } else if (event.attrs.type === 'BRANCH') {
          counts.branchesFound = missed + covered;
          counts.branchesHit = covered;
        }
      }
      if (!event.selfClosing) depth++;
    } else if (event.type === 'close') {
      depth = Math.max(0, depth - 1);
    }
    return true;
  });
  return isReport ? counts : null;
}

/**
 * Percentage clamped to [0, 100] with 2 decimals (malformed reports cannot exceed the range).
 * @param {number} value
 */
function percent(value) {
  return round2(Math.min(100, Math.max(0, value)));
}

/**
 * Percentages of summed counts.
 * @param {CoverageCounts[]} list
 * @returns {Coverage}
 */
function coverageFromCounts(list) {
  const sum = (/** @type {keyof CoverageCounts} */ key) => list.reduce((n, c) => n + c[key], 0);
  const lf = sum('linesFound');
  const bf = sum('branchesFound');
  return {
    lines: lf > 0 ? percent((sum('linesHit') / lf) * 100) : null,
    branches: bf > 0 ? percent((sum('branchesHit') / bf) * 100) : null,
  };
}

/**
 * Coverage reported to the platform: null when neither lines nor branches are known.
 * @param {Coverage | null} coverage
 * @returns {Coverage | null}
 */
function reportedCoverage(coverage) {
  if (!coverage || (coverage.lines === null && coverage.branches === null)) return null;
  return {
    lines: coverage.lines === null ? null : percent(coverage.lines),
    branches: coverage.branches === null ? null : percent(coverage.branches),
  };
}

/**
 * Coverage of one report, format detected by content: lcov tracefile, Cobertura (`<coverage>`
 * root, `line-rate`/`branch-rate`) or JaCoCo (`<report>` root, report-level counters).
 * @param {string} text
 * @returns {{ coverage: Coverage | null, format: 'lcov' | 'cobertura' | 'jacoco' } | null}
 */
export function parseCoverageReport(text) {
  if (text.trimStart().startsWith('<')) {
    const root = xmlRootName(text);
    if (root === 'coverage') {
      const cobertura = parseCobertura(text);
      return cobertura
        ? { coverage: reportedCoverage(cobertura.rates), format: 'cobertura' }
        : null;
    }
    const jacoco = root === 'report' ? parseJacoco(text) : null;
    return jacoco
      ? { coverage: reportedCoverage(coverageFromCounts([jacoco])), format: 'jacoco' }
      : null;
  }
  if (/^(?:TN|SF):/m.test(text)) {
    return { coverage: reportedCoverage(coverageFromCounts([parseLcov(text)])), format: 'lcov' };
  }
  return null;
}

/** Usual locations of coverage reports, by format (auto-detection). */
export const COVERAGE_GLOBS = Object.freeze({
  lcov: ['coverage/lcov.info', 'reports/**/lcov.info', '**/coverage/lcov.info'],
  cobertura: [
    '**/coverage.cobertura.xml',
    'reports/**/cobertura*.xml',
    'coverage/cobertura-coverage.xml',
    '**/coverage/cobertura-coverage.xml',
    'coverage.xml',
    'reports/**/coverage.xml',
  ],
  jacoco: [
    '**/target/site/jacoco/jacoco.xml',
    '**/build/reports/jacoco/test/jacocoTestReport.xml',
    'reports/**/jacoco*.xml',
  ],
});

/**
 * Coverage of the run: the `--coverage` file, else the first format found in the usual
 * locations among lcov, Cobertura and JaCoCo (every file of that format is summed).
 * @param {Context} ctx
 * @param {string | null} [explicit] `--coverage` file (relative to the root, or absolute)
 * @returns {{ coverage: Coverage | null, format: string | null, files: number }}
 */
export function collectCoverage(ctx, explicit = null) {
  if (explicit) {
    const buf = readUserFile(ctx.root, explicit, LIMITS.reportFileBytes);
    const parsed = buf && !isBinary(buf) ? parseCoverageReport(decodeText(buf)) : null;
    if (!parsed) {
      ctx.warn(
        `coverage file ${explicit} skipped: missing, too large or not lcov, Cobertura or JaCoCo`,
      );
      return { coverage: null, format: null, files: 0 };
    }
    return { coverage: parsed.coverage, format: parsed.format, files: 1 };
  }
  /** @param {string[]} globs */
  const texts = (globs) =>
    globFiles(ctx.root, globs, ctx.warn)
      .map((rel) => readRepoText(ctx.root, rel, LIMITS.reportFileBytes))
      .filter((t) => t !== null);
  const lcov = texts(COVERAGE_GLOBS.lcov);
  if (lcov.length > 0) {
    const coverage = reportedCoverage(coverageFromCounts(lcov.map(parseLcov)));
    return { coverage, format: 'lcov', files: lcov.length };
  }
  const cobertura = texts(COVERAGE_GLOBS.cobertura)
    .map(parseCobertura)
    .filter((c) => c !== null);
  if (cobertura.length > 0) {
    const counts = cobertura.map((c) => c.counts);
    const allCounts = counts.every((c) => c !== null);
    const coverage =
      allCounts && cobertura.length > 1
        ? coverageFromCounts(/** @type {CoverageCounts[]} */ (counts))
        : (cobertura[0]?.rates ?? null);
    return { coverage: reportedCoverage(coverage), format: 'cobertura', files: cobertura.length };
  }
  const jacoco = texts(COVERAGE_GLOBS.jacoco)
    .map(parseJacoco)
    .filter((c) => c !== null);
  if (jacoco.length > 0) {
    const coverage = reportedCoverage(coverageFromCounts(jacoco));
    return { coverage, format: 'jacoco', files: jacoco.length };
  }
  return { coverage: null, format: null, files: 0 };
}

// ---------------------------------------------------------------------------------------------
// SARIF ingestion (Semgrep, Trivy, CodeQL, acp-sast…)
// ---------------------------------------------------------------------------------------------

/**
 * @typedef {object} SastFinding ReportedSastFinding of the pipeline report.
 * @property {string} tool
 * @property {string} ruleId
 * @property {Severity} severity
 * @property {string} message
 * @property {string} path
 * @property {number | null} line
 * @property {string | null} snippetHash
 * @property {string[]} cwe
 */

/**
 * Severity from a SARIF `security-severity` score, else from the level.
 * @param {unknown} securitySeverity
 * @param {unknown} level
 * @returns {Severity}
 */
export function sarifSeverity(securitySeverity, level) {
  const score = toNumber(securitySeverity);
  if (score !== null && score > 0) {
    if (score >= 9) return 'critical';
    if (score >= 7) return 'high';
    if (score >= 4) return 'medium';
    return 'low';
  }
  switch (asString(level)) {
    case 'error':
      return 'high';
    case 'note':
      return 'low';
    case 'none':
      return 'info';
    default:
      return 'medium';
  }
}

/**
 * CWE identifiers (`CWE-89`) from SARIF tags (`CWE-89: …`, `external/cwe/cwe-89`).
 * @param {unknown[]} tags
 */
export function cweFromTags(tags) {
  /** @type {Set<string>} */
  const out = new Set();
  for (const tag of tags) {
    const m = /(?:^|\/|\b)cwe[-_/]?0*(\d{1,6})\b/i.exec(asString(tag));
    if (m) out.add(`CWE-${m[1]}`);
  }
  return [...out].slice(0, 10);
}

/**
 * Repository-relative POSIX path of a SARIF artifact URI (file:// and workspace prefixes
 * removed; absolute paths of another checkout location mapped by their longest existing
 * suffix), or null.
 * @param {string} uri
 * @param {string} rootReal
 * @param {string | null} [baseUri] resolved `uriBaseId`
 * @param {Record<string, string | undefined>} [env]
 */
export function normaliseSarifPath(uri, rootReal, baseUri = null, env = {}) {
  /** @param {string} value */
  const decode = (value) => {
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  };
  /** @param {string} value */
  const stripScheme = (value) =>
    value.startsWith('file://')
      ? decode(value.slice(7))
      : value.startsWith('file:')
        ? decode(value.slice(5))
        : decode(value);
  let path = stripScheme(uri).replace(/\\/g, '/');
  if (baseUri && !path.startsWith('/') && !/^[A-Za-z]:\//.test(path)) {
    const base = stripScheme(baseUri).replace(/\\/g, '/');
    path = `${base.replace(/\/+$/, '')}/${path}`;
  }
  path = path.replace(/^\/([A-Za-z]:\/)/, '$1');
  const root = rootReal.replace(/\\/g, '/').replace(/\/+$/, '');
  const prefixes = [
    root,
    ...[
      'GITHUB_WORKSPACE',
      'CI_PROJECT_DIR',
      'BUILD_SOURCESDIRECTORY',
      'BITBUCKET_CLONE_DIR',
      'WORKSPACE',
      'ACP_WORKSPACE',
    ]
      .map((name) => (env[name] ?? '').replace(/\\/g, '/').replace(/\/+$/, ''))
      .filter((p) => p.length > 1),
  ];
  const absolute = path.startsWith('/') || /^[A-Za-z]:\//.test(path);
  if (absolute) {
    const prefix = prefixes.find((p) => path === p || path.startsWith(`${p}/`));
    if (prefix) path = path.slice(prefix.length + 1);
    else {
      const parts = path
        .replace(/^[A-Za-z]:/, '')
        .split('/')
        .filter(Boolean);
      let mapped = null;
      for (let k = 1; k < parts.length && k <= 30; k++) {
        const candidate = parts.slice(k).join('/');
        if (existsNoFollow(resolve(rootReal, candidate))) {
          mapped = candidate;
          break;
        }
      }
      path = mapped ?? parts.join('/');
    }
  }
  const normalised = posix.normalize(path.replace(/^\.\//, ''));
  const segments = normalised.split('/').filter((s) => s !== '' && s !== '.');
  while (segments[0] === '..') segments.shift();
  const result = segments.join('/');
  return result && isRelativePath(result) ? result : null;
}

/**
 * Source line of a repository file (cached), for snippet hashes.
 * @param {string} rootReal
 * @param {Map<string, string[] | null>} cache
 * @param {string} path
 * @param {number} line
 */
function sourceLine(rootReal, cache, path, line) {
  if (!cache.has(path)) {
    const buf = readRepoFile(rootReal, path, LIMITS.scanFileBytes);
    cache.set(path, buf && !isBinary(buf) ? decodeText(buf).split('\n') : null);
  }
  const lines = cache.get(path);
  const text = lines ? lines[line - 1] : undefined;
  return text === undefined ? null : stripCr(text);
}

/**
 * Findings of a SARIF log.
 * @param {unknown} sarif
 * @param {string} rootReal
 * @param {{ env?: Record<string, string | undefined>, cache?: Map<string, string[] | null> }} [options]
 * @returns {SastFinding[]}
 */
export function parseSarif(sarif, rootReal, options = {}) {
  const cache = options.cache ?? new Map();
  /** @type {SastFinding[]} */
  const out = [];
  if (!isRecord(sarif)) return out;
  for (const run of asArray(sarif.runs)) {
    if (!isRecord(run)) continue;
    const tool = isRecord(run.tool) ? run.tool : {};
    const driver = isRecord(tool.driver) ? tool.driver : {};
    const toolName = truncate(asString(driver.name) || 'sarif', 60);
    const driverRules = asArray(driver.rules).filter(isRecord);
    /** @type {Map<string, Record<string, unknown>>} */
    const rulesById = new Map();
    for (const component of [driver, ...asArray(tool.extensions).filter(isRecord)]) {
      for (const rule of asArray(component.rules)) {
        if (isRecord(rule) && typeof rule.id === 'string' && !rulesById.has(rule.id))
          rulesById.set(rule.id, rule);
      }
    }
    /** @type {Record<string, unknown>} */
    const baseIds = isRecord(run.originalUriBaseIds) ? run.originalUriBaseIds : {};
    for (const result of asArray(run.results)) {
      if (!isRecord(result)) continue;
      const kind = asString(result.kind);
      if (
        kind === 'pass' ||
        kind === 'notApplicable' ||
        asString(result.baselineState) === 'absent'
      )
        continue;
      const suppressions = asArray(result.suppressions).filter(isRecord);
      if (suppressions.some((s) => !['rejected', 'underReview'].includes(asString(s.status))))
        continue;
      const resultRule = isRecord(result.rule) ? result.rule : {};
      const ruleId = asString(result.ruleId) || asString(resultRule.id);
      const ruleIndex = toNonNegativeInt(result.ruleIndex ?? resultRule.index);
      const rule =
        rulesById.get(ruleId) ?? (ruleIndex !== null ? driverRules[ruleIndex] : undefined) ?? {};
      const ruleProps = isRecord(rule.properties) ? rule.properties : {};
      const resultProps = isRecord(result.properties) ? result.properties : {};
      const defaults = isRecord(rule.defaultConfiguration) ? rule.defaultConfiguration : {};
      const severity = sarifSeverity(
        resultProps['security-severity'] ?? ruleProps['security-severity'],
        result.level ?? defaults.level ?? 'warning',
      );
      const message = isRecord(result.message) ? result.message : {};
      const shortDescription = isRecord(rule.shortDescription) ? rule.shortDescription : {};
      const text =
        asString(message.text) ||
        asString(message.markdown) ||
        asString(shortDescription.text) ||
        ruleId ||
        'finding';
      const location = asArray(result.locations).find(isRecord) ?? {};
      const physical = isRecord(location.physicalLocation) ? location.physicalLocation : {};
      const artifact = isRecord(physical.artifactLocation) ? physical.artifactLocation : {};
      const baseId = asString(artifact.uriBaseId);
      const base =
        baseId && isRecord(baseIds[baseId])
          ? asString(/** @type {Record<string, unknown>} */ (baseIds[baseId]).uri)
          : '';
      const path = normaliseSarifPath(
        asString(artifact.uri),
        rootReal,
        base || null,
        options.env ?? {},
      );
      if (!path) continue;
      const region = isRecord(physical.region) ? physical.region : {};
      const startLine = toNonNegativeInt(region.startLine);
      const snippet = isRecord(region.snippet) ? asString(region.snippet.text) : '';
      let snippetHash = null;
      if (snippet.trim()) snippetHash = sha256(normaliseSnippet(snippet));
      else if (startLine !== null && startLine > 0) {
        const source = sourceLine(rootReal, cache, path, startLine);
        if (source !== null && source.trim()) snippetHash = sha256(normaliseSnippet(source));
      }
      if (!snippetHash) {
        const fingerprints = isRecord(result.partialFingerprints) ? result.partialFingerprints : {};
        const lineHash = asString(fingerprints['acpLineHash/v1'] ?? fingerprints['lineHash/v1']);
        snippetHash = /^[0-9a-f]{64}$/.test(lineHash) ? lineHash : null;
      }
      out.push({
        tool: toolName,
        ruleId: truncate(ruleId || asString(rule.id) || 'unknown', 200),
        severity,
        message: truncate(redactSecrets(stripControl(text)), LIMITS.sastMessage),
        path,
        line: startLine,
        snippetHash,
        cwe: cweFromTags([
          ...asArray(ruleProps.tags),
          ...asArray(resultProps.tags),
          ...asArray(ruleProps.cwe),
        ]),
      });
    }
  }
  return out;
}

/**
 * Highest severities first, then path and line; at most `max` findings.
 * @param {SastFinding[]} findings
 * @param {number} [max]
 */
export function sortSastFindings(findings, max = LIMITS.sastFindings) {
  const rank = (/** @type {Severity} */ s) => SEVERITIES.indexOf(s);
  return [...findings]
    .sort(
      (a, b) =>
        rank(a.severity) - rank(b.severity) ||
        a.path.localeCompare(b.path) ||
        (a.line ?? 0) - (b.line ?? 0),
    )
    .slice(0, max);
}

// ---------------------------------------------------------------------------------------------
// Documentation, skills and artifacts
// ---------------------------------------------------------------------------------------------

/**
 * @typedef {{ path: string, title: string, markdown: string }} ReportedDoc
 * @typedef {{ ecosystem: string, name: string, version: string, url: string | null, sha256: string | null }} ReportedArtifact
 */

/**
 * Title of a Markdown document: front matter `title:`, first `# ` heading, else the file name.
 * @param {string} markdown
 * @param {string} path
 */
export function markdownTitle(markdown, path) {
  const lines = markdown.split('\n').map(stripCr);
  let i = 0;
  if (lines[0]?.trim() === '---') {
    for (i = 1; i < lines.length && i < 100; i++) {
      const line = lines[i] ?? '';
      if (line.trim() === '---') {
        i++;
        break;
      }
      const m = /^title:\s*(.+)$/.exec(line);
      if (m) {
        const title = unquote(m[1] ?? '').trim();
        if (title) return truncate(title, 200);
      }
    }
  }
  let fence = false;
  for (; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (/^\s*(?:```|~~~)/.test(line)) fence = !fence;
    if (fence) continue;
    const m = /^#[ \t]+(.+?)[ \t#]*$/.exec(line);
    if (m && m[1]?.trim()) return truncate(m[1].trim(), 200);
  }
  return truncate(posix.basename(path), 200);
}

/**
 * Documentation published from develop and main (project `docs` globs; at most 200 files of
 * 200 KB, 5 MB in total; secrets redacted).
 * @param {Context} ctx
 * @returns {ReportedDoc[]}
 */
export function collectDocs(ctx) {
  /** @type {ReportedDoc[]} */
  const docs = [];
  let total = 0;
  for (const rel of globFiles(ctx.root, ctx.project.docs, ctx.warn)) {
    if (docs.length >= LIMITS.docs) {
      ctx.warn(`only the first ${LIMITS.docs} documentation files are published`);
      break;
    }
    if (!isRelativePath(rel)) continue;
    const buf = readRepoFile(ctx.root, rel, LIMITS.docBytes);
    if (!buf) {
      ctx.warn(`documentation ${rel} skipped: larger than ${LIMITS.docBytes / 1000} KB`);
      continue;
    }
    if (isBinary(buf)) continue;
    if (total + buf.length > LIMITS.docsTotalBytes) {
      ctx.warn(
        `documentation limited to ${LIMITS.docsTotalBytes / MB} MB: ${rel} and the next files skipped`,
      );
      break;
    }
    const markdown = redactSecrets(decodeText(buf));
    if (markdown.length > LIMITS.docBytes) {
      ctx.warn(`documentation ${rel} skipped: larger than ${LIMITS.docBytes / 1000} KB`);
      continue;
    }
    total += buf.length;
    docs.push({ path: rel, title: markdownTitle(markdown, rel), markdown });
  }
  return docs;
}

/**
 * Copy of a JSON value with secret values redacted in every string.
 * @param {unknown} value
 * @param {number} [depth]
 * @returns {unknown}
 */
function redactJson(value, depth = 0) {
  if (typeof value === 'string') return redactSecrets(value);
  if (depth > 32) return value;
  if (Array.isArray(value)) return value.map((v) => redactJson(v, depth + 1));
  if (isRecord(value)) {
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactJson(v, depth + 1);
    return out;
  }
  return value;
}

/**
 * Why a value is not a SkillImportItem (`acp-skill/1`), or null when it has the expected shape.
 * The main constraints of the platform schema are checked here so that one invalid skill file
 * cannot make the platform reject the whole report; the platform validates the rest.
 * @param {unknown} value
 * @returns {string | null}
 */
export function skillProblem(value) {
  if (!isRecord(value)) return 'not a JSON object';
  if (!SKILL_FORMATS.includes(asString(value.format))) return `format must be ${SKILL_FORMATS[0]}`;
  if (typeof value.slug !== 'string' || value.slug.trim().length > 64) {
    return 'slug must be a string of at most 64 characters';
  }
  if (
    value.confidentiality !== undefined &&
    !CONFIDENTIALITY_LEVELS.includes(asString(value.confidentiality))
  ) {
    return `confidentiality must be one of ${CONFIDENTIALITY_LEVELS.join(', ')}`;
  }
  if (value.aiAssisted !== undefined && typeof value.aiAssisted !== 'boolean') {
    return 'aiAssisted must be a boolean';
  }
  if (
    value.aiProvenance !== undefined &&
    (!Array.isArray(value.aiProvenance) || value.aiProvenance.length > 50)
  ) {
    return 'aiProvenance must be an array of at most 50 entries';
  }
  const content = value.content;
  if (!isRecord(content)) return 'content must be an object';
  const name = typeof content.name === 'string' ? content.name.trim() : '';
  if (name.length < 3 || name.length > 120) return 'content.name must have 3 to 120 characters';
  if (!SKILL_KINDS.includes(asString(content.kind))) {
    return `content.kind must be one of ${SKILL_KINDS.join(', ')}`;
  }
  return null;
}

/**
 * Skills written in the repository (`.acp/skills/*.json`, at most 50).
 * @param {Context} ctx
 * @returns {Record<string, unknown>[]}
 */
export function collectSkills(ctx) {
  const dir = '.acp/skills';
  const abs = resolve(ctx.root, dir);
  if (realInside(ctx.root, abs) !== abs) return [];
  /** @type {string[]} */
  let names;
  try {
    names = readdirSync(abs, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.json'))
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
  /** @type {Record<string, unknown>[]} */
  const skills = [];
  for (const name of names) {
    if (skills.length >= LIMITS.skills) {
      ctx.warn(`only the first ${LIMITS.skills} skills are published`);
      break;
    }
    const rel = `${dir}/${name}`;
    const text = readRepoText(ctx.root, rel, LIMITS.skillBytes);
    if (text === null) {
      ctx.warn(`skill ${rel} skipped: unreadable or larger than ${LIMITS.skillBytes / MB} MB`);
      continue;
    }
    /** @type {unknown} */
    let data;
    try {
      data = JSON.parse(text);
    } catch (err) {
      ctx.warn(`skill ${rel} skipped: invalid JSON (${errorMessage(err)})`);
      continue;
    }
    const problem = skillProblem(data);
    if (problem !== null) {
      ctx.warn(`skill ${rel} skipped: not a valid acp-skill/1 item (${problem})`);
      continue;
    }
    skills.push(/** @type {Record<string, unknown>} */ (redactJson(data)));
  }
  return skills;
}

/**
 * Published artifacts declared in `reports/artifacts.json` by the publication steps: an array
 * (or `{ "artifacts": [...] }`) of `{ ecosystem, name, version, url?, sha256? }`; invalid
 * entries are skipped with a warning, at most 100 are kept.
 * @param {unknown} data
 * @param {(message: string) => void} warn
 * @returns {ReportedArtifact[]}
 */
export function readArtifacts(data, warn) {
  if (data === undefined) return [];
  const list = Array.isArray(data)
    ? data
    : isRecord(data) && Array.isArray(data.artifacts)
      ? data.artifacts
      : null;
  if (!list) {
    warn('artifacts.json must contain an array of artifacts: ignored');
    return [];
  }
  if (list.length > LIMITS.artifacts) {
    warn(`only the first ${LIMITS.artifacts} of ${list.length} artifacts are reported`);
  }
  /** @type {ReportedArtifact[]} */
  const out = [];
  for (const [index, item] of list.entries()) {
    if (out.length >= LIMITS.artifacts) break;
    const entry = isRecord(item) ? item : {};
    const ecosystem = asString(entry.ecosystem);
    const name = asString(entry.name);
    const version = asString(entry.version);
    const url = typeof entry.url === 'string' && entry.url ? entry.url : null;
    const hash =
      typeof entry.sha256 === 'string' && entry.sha256 ? entry.sha256.toLowerCase() : null;
    let problem = '';
    if (!ARTIFACT_ECOSYSTEMS.includes(ecosystem)) {
      problem = `ecosystem must be one of ${ARTIFACT_ECOSYSTEMS.join(', ')}`;
    } else if (!name || name.length > 300) problem = 'name must have 1 to 300 characters';
    else if (!version || version.length > 100) problem = 'version must have 1 to 100 characters';
    else if (url !== null && url.length > 1000) problem = 'url is longer than 1000 characters';
    else if (url !== null && /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i.test(url)) {
      problem = 'url must not contain credentials';
    } else if (hash !== null && !/^[0-9a-f]{64}$/.test(hash))
      problem = 'sha256 must be 64 hex digits';
    if (problem) {
      // The entry itself is not printed: it may hold a URL with credentials.
      warn(`artifact #${index + 1} of artifacts.json ignored: ${problem}`);
      continue;
    }
    out.push({ ecosystem, name, version, url, sha256: hash });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Pipeline report (acp-pipeline-report/1)
// ---------------------------------------------------------------------------------------------

/**
 * @typedef {'success' | 'failure'} BuildStatus
 *
 * @typedef {object} PipelineReport `acp-pipeline-report/1` (PipelineReportSchema)
 * @property {string} format
 * @property {string} project
 * @property {{ type: string, runId: string, runUrl: string | null }} ci
 * @property {{ branch: string, sha: string, pullRequest: number | null }} git
 * @property {BuildStatus} status
 * @property {TestSummary | null} tests
 * @property {Coverage | null} coverage
 * @property {SastFinding[]} sast
 * @property {SecretFinding[]} secrets
 * @property {Dependency[]} dependencies
 * @property {ReportedArtifact[]} artifacts
 * @property {ReportedDoc[]} docs
 * @property {Record<string, unknown>[]} skills
 * @property {string | null} version
 * @property {string} tool
 *
 * @typedef {object} ReportOptions
 * @property {BuildStatus | null} [status] `--status` (default: reports/build-status, else success)
 * @property {string[] | null} [sarif] `--sarif` globs (default: the SARIF files of reports/)
 * @property {string[] | null} [junit] `--junit` globs (default: `commands.testReports`)
 * @property {string | null} [coverage] `--coverage` file (default: auto-detection)
 * @property {boolean} [secrets] false with `--no-secrets`
 * @property {boolean} [sast] false with `--no-sast` (no built-in static analysis)
 */

/**
 * Path of a file of the reports directory, relative to the repository root.
 * @param {Context} ctx
 * @param {string} name
 */
export function reportPath(ctx, name) {
  return `${ctx.reportsDir}/${name}`;
}

/** Words accepted in `reports/build-status` (first word, case-insensitive). */
const BUILD_STATUS_WORDS = /** @type {Record<string, BuildStatus>} */ ({
  success: 'success',
  succeeded: 'success',
  successful: 'success',
  passed: 'success',
  ok: 'success',
  failure: 'failure',
  failed: 'failure',
  fail: 'failure',
  error: 'failure',
  errored: 'failure',
  cancelled: 'failure',
  canceled: 'failure',
});

/**
 * Status written by the build job in `reports/build-status`: `success` or `failure` (a few
 * synonyms are accepted). Anything else, an empty file included, counts as a failure.
 * @param {string} text
 * @param {(message: string) => void} warn
 * @returns {BuildStatus}
 */
export function parseBuildStatus(text, warn) {
  const word = (text.trim().split(/\s+/)[0] ?? '').toLowerCase();
  const status = Object.hasOwn(BUILD_STATUS_WORDS, word) ? BUILD_STATUS_WORDS[word] : undefined;
  if (status) return status;
  warn(
    `unexpected build status ${JSON.stringify(truncate(stripControl(word), 40))}: reported as failure`,
  );
  return 'failure';
}

/**
 * Status of the build and test steps: `--status`, else `reports/build-status`, else success.
 * @param {Context} ctx
 * @param {BuildStatus | null | undefined} explicit
 * @returns {{ status: BuildStatus, source: string }}
 */
export function resolveBuildStatus(ctx, explicit) {
  if (explicit) return { status: explicit, source: '--status' };
  const path = reportPath(ctx, 'build-status');
  const text = readRepoText(ctx.root, path, 4 * KB);
  if (text === null) return { status: 'success', source: 'default' };
  return { status: parseBuildStatus(text, ctx.warn), source: path };
}

/**
 * Files named by command-line arguments: values with `*` or `?` are globs relative to the root,
 * other values are file paths (relative to the root, or absolute).
 * @param {Context} ctx
 * @param {string[]} values
 * @param {string} what kind of file, for the warning when nothing matches
 * @returns {string[]} repository-relative POSIX paths, absolute paths for files outside it
 */
function resolveFileArguments(ctx, values, what) {
  const files = new Set(globFiles(ctx.root, values.filter(hasWildcard), ctx.warn));
  for (const value of values.filter((v) => !hasWildcard(v))) {
    const abs = resolve(ctx.root, value);
    files.add(isInside(ctx.root, abs) ? relative(ctx.root, abs).split(sep).join('/') : abs);
  }
  if (files.size === 0) ctx.warn(`no ${what} file matches ${values.join(' ')}`);
  return [...files].sort();
}

/**
 * Removes duplicate SAST findings (same tool, rule, location and snippet), e.g. when the
 * SARIF file of `acp scan sast` is read and the built-in scan runs again.
 * @param {SastFinding[]} findings
 */
function dedupeSastFindings(findings) {
  /** @type {Map<string, SastFinding>} */
  const unique = new Map();
  for (const f of findings) {
    const key = [f.tool, f.ruleId, f.path, f.line ?? '', f.snippetHash ?? ''].join('\0');
    if (!unique.has(key)) unique.set(key, f);
  }
  return [...unique.values()];
}

/**
 * SAST findings of the run: every SARIF file of the reports directory (or the `--sarif` globs)
 * plus the built-in scan (unless disabled); duplicates removed, most severe first, at most 2000.
 * @param {Context} ctx
 * @param {{ sarif?: string[] | null, sast?: boolean }} [options]
 * @returns {{ sast: SastFinding[], files: number, builtin: number | null }}
 */
export function collectSast(ctx, options = {}) {
  const explicit = options.sarif && options.sarif.length > 0 ? options.sarif : null;
  const files = explicit
    ? resolveFileArguments(ctx, explicit, 'SARIF')
    : globFiles(
        ctx.root,
        [reportPath(ctx, '**/*.sarif'), reportPath(ctx, '**/*.sarif.json')],
        ctx.warn,
      );
  /** @type {SastFinding[]} */
  const findings = [];
  /** @type {Map<string, string[] | null>} */
  const cache = new Map();
  let read = 0;
  for (const file of files) {
    const buf = readUserFile(ctx.root, file, LIMITS.reportFileBytes);
    if (!buf) {
      ctx.warn(
        `SARIF file ${file} skipped: missing, larger than 64 MB or a link leaving the repository`,
      );
      continue;
    }
    const data = tryParseJson(decodeText(buf));
    if (!isRecord(data)) {
      ctx.warn(`SARIF file ${file} skipped: invalid JSON`);
      continue;
    }
    findings.push(...parseSarif(data, ctx.root, { env: ctx.env, cache }));
    read++;
  }
  /** @type {number | null} */
  let builtin = null;
  if (options.sast !== false) {
    const { results } = scanSast(ctx);
    builtin = results.length;
    findings.push(...parseSarif(buildSarif(results), ctx.root, { env: ctx.env, cache }));
  }
  const unique = dedupeSastFindings(findings);
  if (unique.length > LIMITS.sastFindings) {
    ctx.warn(
      `only the ${LIMITS.sastFindings} most severe of ${unique.length} SAST findings are reported`,
    );
  }
  return { sast: sortSastFindings(unique), files: read, builtin };
}

/**
 * Secrets of the run: `reports/secrets.json` (written by `acp scan secrets`) when present, else
 * a scan of the repository unless disabled; at most 500 findings.
 * @param {Context} ctx
 * @param {boolean} [enabled] false with `--no-secrets`
 * @returns {{ secrets: SecretFinding[], source: string }}
 */
export function collectSecrets(ctx, enabled = true) {
  const path = reportPath(ctx, 'secrets.json');
  const data = readRepoJson(ctx.root, path, LIMITS.reportFileBytes);
  const stored = readSecretFindings(data);
  if (data !== undefined && stored === null)
    ctx.warn(`${path} ignored: not a list of secret findings`);
  /** @type {SecretFinding[]} */
  let findings;
  let source;
  if (stored) {
    findings = stored;
    source = path;
  } else if (!enabled) {
    return { secrets: [], source: 'disabled' };
  } else {
    findings = scanSecrets(ctx).findings;
    source = 'scan';
  }
  if (findings.length > LIMITS.secrets) {
    ctx.warn(`only the first ${LIMITS.secrets} of ${findings.length} secret findings are reported`);
  }
  return { secrets: findings.slice(0, LIMITS.secrets), source };
}

/**
 * Version of the run: `reports/version.txt` (written by `acp version`), else `ACP_VERSION`,
 * else computed like `acp version`.
 * @param {Context} ctx
 * @param {string} branch
 */
function reportVersion(ctx, branch) {
  const fromFile = readRepoText(ctx.root, reportPath(ctx, 'version.txt'), 4 * KB);
  const version =
    (fromFile ?? '').split('\n')[0]?.trim() ||
    (ctx.env.ACP_VERSION ?? '').trim() ||
    resolveVersion(ctx, { branch }).version;
  return stripControl(version).slice(0, 100);
}

/**
 * Builds the pipeline report of the run (nothing is uploaded here).
 * @param {Context} ctx
 * @param {ReportOptions} [options]
 * @returns {PipelineReport}
 */
export function buildReport(ctx, options = {}) {
  const ci = resolveCiContext(ctx.env, ctx.git, ctx.now);
  if (!ci.sha) {
    throw new AcpError(
      'cannot determine the commit SHA: run inside a git checkout or set the CI variables (ACP_SHA for the built-in runner)',
      { exitCode: 2 },
    );
  }
  if (!ci.branch) ctx.warn('cannot determine the branch: reported as "unknown"');
  const branch = ci.branch ?? 'unknown';
  const project = ctx.project.project || (ctx.env.ACP_PROJECT ?? '').trim();
  if (!project) ctx.warn('no project key: set "project" in .acp/project.json (or ACP_PROJECT)');
  else if (project.length > 10) ctx.warn(`project key "${project}" longer than 10 characters`);
  const { status } = resolveBuildStatus(ctx, options.status);
  const { tests } = collectTests(ctx, options.junit ?? null);
  if (status === 'success' && tests && tests.failed > 0) {
    ctx.warn(`${tests.failed} test(s) failed but the build status is success`);
  }
  const { coverage } = collectCoverage(ctx, options.coverage ?? null);
  const { sast } = collectSast(ctx, options);
  const { secrets } = collectSecrets(ctx, options.secrets !== false);
  const { dependencies } = scanDependencies(ctx);
  const artifacts = readArtifacts(
    readRepoJson(ctx.root, reportPath(ctx, 'artifacts.json'), LIMITS.configFileBytes),
    ctx.warn,
  );
  const publishing = branch === ctx.project.gitflow.develop || branch === ctx.project.gitflow.main;
  return {
    format: FORMAT_PIPELINE_REPORT,
    project: project.slice(0, 10),
    ci: { type: ci.type, runId: ci.runId, runUrl: ci.runUrl },
    git: { branch, sha: ci.sha, pullRequest: ci.pullRequest },
    status,
    tests: tests ? { ...tests, cases: fitTestCases(tests.cases, ctx.warn) } : null,
    coverage,
    sast,
    secrets,
    dependencies,
    artifacts,
    docs: publishing ? collectDocs(ctx) : [],
    skills: publishing ? collectSkills(ctx) : [],
    version: reportVersion(ctx, branch),
    tool: TOOL_VERSION,
  };
}

/**
 * Findings by severity.
 * @param {Array<{ severity: Severity }>} findings
 * @returns {Record<Severity, number>}
 */
function countBySeverity(findings) {
  /** @type {Record<Severity, number>} */
  const counts = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const f of findings) counts[f.severity]++;
  return counts;
}

/** @param {Record<string, number>} counts */
function formatCounts(counts) {
  return SEVERITIES.map((s) => `${s} ${counts[s] ?? 0}`).join(', ');
}

/**
 * Human-readable summary of a report (stdout).
 * @param {Context} ctx
 * @param {PipelineReport} report
 * @param {string} file where the report was written
 */
function printReportSummary(ctx, report, file) {
  const out = ctx.io.out;
  const run = `${report.ci.type}${report.ci.runId ? ` run ${report.ci.runId}` : ''}`;
  const pr = report.git.pullRequest ? `, pull request #${report.git.pullRequest}` : '';
  out(
    `Pipeline report ${report.project || '(no project key)'}: ${report.git.branch} @ ${report.git.sha.slice(0, 12)} (${run}${pr})`,
  );
  out(`  status:       ${report.status}`);
  const t = report.tests;
  out(
    t
      ? `  tests:        ${t.total} total, ${t.passed} passed, ${t.failed} failed, ${t.skipped} skipped`
      : '  tests:        no test report found',
  );
  const c = report.coverage;
  if (c) out(`  coverage:     lines ${c.lines ?? '-'}%, branches ${c.branches ?? '-'}%`);
  out(
    `  sast:         ${report.sast.length} finding(s) (${formatCounts(countBySeverity(report.sast))})`,
  );
  out(`  secrets:      ${report.secrets.length} potential secret(s)`);
  out(`  dependencies: ${report.dependencies.length}`);
  if (report.artifacts.length > 0) out(`  artifacts:    ${report.artifacts.length}`);
  if (report.docs.length > 0 || report.skills.length > 0) {
    out(`  published:    ${report.docs.length} doc(s), ${report.skills.length} skill(s)`);
  }
  out(`  version:      ${report.version ?? '-'}`);
  out(`Report written to ${file}`);
}

// ---------------------------------------------------------------------------------------------
// Platform API: report upload and security gate
// ---------------------------------------------------------------------------------------------

/**
 * @typedef {{ status: number, text: string, json: unknown }} HttpResult
 *
 * @typedef {object} HttpRequest
 * @property {'GET' | 'POST'} method
 * @property {string} token pipeline token (Authorization: Bearer)
 * @property {string} [body] JSON body
 * @property {number} timeoutMs per attempt
 * @property {number} retries additional attempts after a network error or an HTTP 5xx answer
 */

/**
 * `ACP_REPORT_MODE`: `file`, `upload` or null when unset.
 * @param {Record<string, string | undefined>} env
 * @returns {'file' | 'upload' | null}
 */
export function reportMode(env) {
  const value = (env.ACP_REPORT_MODE ?? '').trim().toLowerCase();
  if (!value) return null;
  if (value === 'file' || value === 'upload') return value;
  throw new AcpError(
    `ACP_REPORT_MODE must be "file" or "upload" (got ${JSON.stringify(truncate(stripControl(value), 20))})`,
    { exitCode: 2 },
  );
}

/**
 * Base URL of the platform (`ACP_URL`, else `platformUrl` of the project file) without trailing
 * slash, or null when none is configured. Credentials in the URL are refused (they would be
 * printed or sent elsewhere); the URL itself never appears in error messages.
 * @param {Context} ctx
 */
export function platformBaseUrl(ctx) {
  const raw = (ctx.env.ACP_URL ?? '').trim() || ctx.project.platformUrl;
  if (!raw) return null;
  /** @type {URL} */
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new AcpError('the platform URL (ACP_URL or platformUrl) is not a valid URL', {
      exitCode: 2,
    });
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new AcpError('the platform URL must use https (or http)', { exitCode: 2 });
  }
  if (url.username || url.password) {
    throw new AcpError('the platform URL must not contain credentials', { exitCode: 2 });
  }
  url.search = '';
  url.hash = '';
  return url.href.replace(/\/+$/, '');
}

/**
 * Text of a value with every occurrence of `secret` replaced by `[REDACTED]` (secrets shorter
 * than 4 characters are not searched).
 * @param {string} text
 * @param {string} secret
 */
export function redactValue(text, secret) {
  return secret.length >= 4 && text.includes(secret) ? text.split(secret).join('[REDACTED]') : text;
}

/**
 * Cause of a fetch failure without the request (timeouts, DNS and connection errors).
 * @param {unknown} err
 * @param {number} timeoutMs
 */
function describeFetchError(err, timeoutMs) {
  if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
    return `no answer within ${Math.round(timeoutMs / 100) / 10} s`;
  }
  // fetch() rejects with "fetch failed": the cause holds the system error code (ECONNREFUSED,
  // ENOTFOUND, CERT_HAS_EXPIRED…) or a short reason ("unexpected redirect").
  const cause = err instanceof Error && isRecord(err.cause) ? err.cause : {};
  const reason = asString(cause.code) || asString(cause.message) || errorMessage(err);
  return truncate(stripControl(reason), 300);
}

/**
 * Body of a response, at most `max` bytes (the rest is dropped).
 * @param {Response} response
 * @param {number} max
 */
async function readBody(response, max) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  /** @type {Uint8Array[]} */
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
    if (size >= max) {
      await reader.cancel().catch(() => undefined);
      break;
    }
  }
  return Buffer.concat(chunks).subarray(0, max).toString('utf8');
}

/**
 * HTTP request to the platform with the pipeline token. Network errors (timeouts included)
 * and HTTP 5xx answers are retried `retries` times after `ctx.retryDelayMs`. The token is
 * never logged; errors only name the origin of the URL.
 * @param {Context} ctx
 * @param {string} url
 * @param {HttpRequest} request
 * @returns {Promise<HttpResult>}
 */
export async function httpRequest(ctx, url, request) {
  const origin = new URL(url).origin;
  for (let attempt = 0; ; attempt++) {
    const last = attempt >= request.retries;
    /** @type {Response} */
    let response;
    try {
      response = await ctx.fetch(url, {
        method: request.method,
        headers: {
          authorization: `Bearer ${request.token}`,
          accept: 'application/json',
          'user-agent': TOOL_NAME,
          ...(request.body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: request.body,
        redirect: 'error',
        signal: AbortSignal.timeout(request.timeoutMs),
      });
    } catch (err) {
      const reason = `cannot reach ${origin}: ${describeFetchError(err, request.timeoutMs)}`;
      if (last) throw new AcpError(reason);
      ctx.warn(`${reason}; retrying in ${ctx.retryDelayMs / 1000} s`);
      await ctx.sleep(ctx.retryDelayMs);
      continue;
    }
    const text = await readBody(response, LIMITS.responseBytes).catch(() => '');
    if (response.status >= 500 && !last) {
      ctx.warn(
        `${origin} answered HTTP ${response.status}; retrying in ${ctx.retryDelayMs / 1000} s`,
      );
      await ctx.sleep(ctx.retryDelayMs);
      continue;
    }
    return { status: response.status, text, json: tryParseJson(text) ?? null };
  }
}

/**
 * Short description of an unsuccessful platform answer (`message`, `error` or validation
 * `issues` of the body; never the request).
 * @param {HttpResult} result
 */
export function describeHttpFailure(result) {
  const json = isRecord(result.json) ? result.json : {};
  const issues = asArray(json.issues)
    .filter(isRecord)
    .slice(0, 5)
    .map((i) => {
      const path = asArray(i.path).map(asString).join('.');
      return `${path ? `${path}: ` : ''}${asString(i.message)}`;
    });
  const detail = truncate(
    stripControl(
      [asString(json.message) || asString(json.error), ...issues].filter(Boolean).join('; ') ||
        result.text.slice(0, 300),
    )
      .replace(/\s+/g, ' ')
      .trim(),
    500,
  );
  const suffix = detail ? `: ${detail}` : '';
  switch (result.status) {
    case 401:
      return 'HTTP 401: ACP_TOKEN is missing, invalid or expired (pipeline token of the project)';
    case 403:
      return `HTTP 403: the token is not allowed for this project${suffix}`;
    case 404:
      return `HTTP 404: unknown platform endpoint (check ACP_URL)${suffix}`;
    case 413:
      return 'HTTP 413: the report is too large for the platform';
    default:
      return `HTTP ${result.status}${suffix}`;
  }
}

/**
 * Whether a value looks like a PipelineReportResponse (`gate`, `gateUrl`, `url`).
 * @param {unknown} value
 * @returns {value is Record<string, unknown> & { gate: Record<string, unknown>, gateUrl: string }}
 */
export function isReportResponse(value) {
  return (
    isRecord(value) &&
    isRecord(value.gate) &&
    typeof value.gate.status === 'string' &&
    typeof value.gateUrl === 'string'
  );
}

/**
 * Posts a report to `${ACP_URL || platformUrl}/api/v1/pipeline/reports` (60 s timeout, one
 * retry on network errors and 5xx) and saves the answer to `reports/acp-report-response.json`.
 * @param {Context} ctx
 * @param {string} body JSON report
 * @param {string} token
 * @returns {Promise<{ ok: true, response: Record<string, unknown> } | { ok: false, error: string, exitCode: number }>}
 */
export async function uploadReport(ctx, body, token) {
  /** @type {string | null} */
  let base;
  try {
    base = platformBaseUrl(ctx);
  } catch (err) {
    return { ok: false, error: errorMessage(err), exitCode: 2 };
  }
  if (!base) {
    return {
      ok: false,
      error: 'no platform URL: set ACP_URL or "platformUrl" in .acp/project.json',
      exitCode: 2,
    };
  }
  /** @type {HttpResult} */
  let result;
  try {
    result = await httpRequest(ctx, `${base}/api/v1/pipeline/reports`, {
      method: 'POST',
      token,
      body,
      timeoutMs: ctx.httpTimeoutMs,
      retries: 1,
    });
  } catch (err) {
    return { ok: false, error: errorMessage(err), exitCode: 1 };
  }
  if (result.status < 200 || result.status >= 300) {
    return { ok: false, error: describeHttpFailure(result), exitCode: 1 };
  }
  if (!isReportResponse(result.json)) {
    return {
      ok: false,
      error: `unexpected answer of the platform (HTTP ${result.status}, no gate)`,
      exitCode: 1,
    };
  }
  writeOutput(
    ctx,
    reportPath(ctx, 'acp-report-response.json'),
    `${redactValue(JSON.stringify(result.json, null, 2), token)}\n`,
  );
  return { ok: true, response: result.json };
}

/**
 * Prints a gate (report or gate response of the platform): status, reasons, finding counts,
 * tickets created or updated, link to the run.
 * @param {Context} ctx
 * @param {Record<string, unknown>} response
 */
function printGateResponse(ctx, response) {
  const out = ctx.io.out;
  const gate = isRecord(response.gate) ? response.gate : {};
  out(
    `Security gate: ${truncate(stripControl(asString(gate.status)), 20).toUpperCase() || 'UNKNOWN'}`,
  );
  for (const reason of asArray(gate.reasons).slice(0, 50)) {
    out(`  - ${truncate(stripControl(asString(reason)), 500)}`);
  }
  if (isRecord(response.findings)) {
    const findings = response.findings;
    const counts = Object.fromEntries(SEVERITIES.map((s) => [s, toNumber(findings[s]) ?? 0]));
    const fresh = toNumber(response.newFindings);
    out(`Findings: ${formatCounts(counts)}${fresh !== null ? ` (${fresh} new)` : ''}`);
  }
  const tickets = asArray(response.tickets).filter(isRecord);
  if (tickets.length > 0) {
    out('Tickets:');
    for (const t of tickets.slice(0, 100)) {
      const url = typeof t.url === 'string' && t.url ? ` ${stripControl(t.url)}` : '';
      out(
        `  ${stripControl(asString(t.key))} (${t.created === true ? 'created' : 'updated'})${url}`,
      );
    }
  }
  if (typeof response.url === 'string' && response.url)
    out(`Details: ${stripControl(response.url)}`);
}

/**
 * Upload decision of `acp report`.
 * @param {Context} ctx
 * @param {boolean} dryRun
 * @returns {{ upload: true } | { upload: false, reason: string, failure: boolean }}
 */
function uploadDecision(ctx, dryRun) {
  const mode = reportMode(ctx.env);
  if (dryRun) return { upload: false, reason: '--dry-run', failure: false };
  if (mode === 'file') return { upload: false, reason: 'ACP_REPORT_MODE=file', failure: false };
  if ((ctx.env.ACP_TOKEN ?? '').trim()) return { upload: true };
  // Explicit upload mode without token: the job expected an upload.
  return mode === 'upload'
    ? { upload: false, reason: 'ACP_REPORT_MODE=upload but ACP_TOKEN is not set', failure: true }
    : { upload: false, reason: 'ACP_TOKEN is not set', failure: false };
}

/**
 * `acp report`: builds the report, writes it, then uploads it unless in file mode. An upload
 * failure is a warning (exit 0) unless `failOnError`.
 * @param {Context} ctx
 * @param {ReportOptions & { out?: string | null, dryRun?: boolean, failOnError?: boolean, json?: boolean }} options
 * @returns {Promise<number>} exit code
 */
export async function runReport(ctx, options) {
  const decision = uploadDecision(ctx, options.dryRun === true);
  const report = buildReport(ctx, options);
  const token = (ctx.env.ACP_TOKEN ?? '').trim();
  const out = options.out ?? reportPath(ctx, 'acp-report.json');
  // Defence in depth: the token never leaves the job inside the report (test logs, docs…).
  writeOutput(ctx, out, `${redactValue(JSON.stringify(report, null, 2), token)}\n`);
  if (!options.json) printReportSummary(ctx, report, out);
  /** @type {Record<string, unknown>} */
  const summary = {
    report: out,
    status: report.status,
    tests: report.tests && { total: report.tests.total, failed: report.tests.failed },
    sast: countBySeverity(report.sast),
    secrets: report.secrets.length,
    dependencies: report.dependencies.length,
    version: report.version,
    uploaded: false,
  };
  /** @param {number} code */
  const finish = (code) => {
    if (options.json) ctx.io.out(JSON.stringify(summary));
    return code;
  };
  /**
   * @param {string} message
   * @param {number} exitCode exit code with --fail-on-error
   */
  const fail = (message, exitCode) => {
    summary.error = message;
    if (options.failOnError) {
      ctx.io.err(`acp: ${message}`);
      return finish(exitCode);
    }
    ctx.warn(`${message} (report kept in ${out}; --fail-on-error makes this fatal)`);
    return finish(0);
  };
  if (!decision.upload) {
    summary.mode = decision.reason;
    if (decision.failure) return fail(`report not uploaded: ${decision.reason}`, 1);
    if (!options.json) ctx.io.out(`Not uploaded (${decision.reason}).`);
    return finish(0);
  }
  const result = await uploadReport(ctx, redactValue(JSON.stringify(report), token), token);
  if (!result.ok) return fail(`report upload failed: ${result.error}`, result.exitCode);
  summary.uploaded = true;
  summary.gate = result.response.gate;
  summary.url = result.response.url ?? null;
  if (!options.json) {
    ctx.io.out(`Report uploaded (${reportPath(ctx, 'acp-report-response.json')}).`);
    printGateResponse(ctx, result.response);
  }
  return finish(0);
}

/**
 * Build status recorded by `acp report` (`reports/acp-report.json`), else
 * `reports/build-status`, else null.
 * @param {Context} ctx
 * @returns {BuildStatus | null}
 */
export function reportedBuildStatus(ctx) {
  const report = readRepoJson(ctx.root, reportPath(ctx, 'acp-report.json'), LIMITS.reportFileBytes);
  if (isRecord(report) && (report.status === 'success' || report.status === 'failure')) {
    return report.status;
  }
  const text = readRepoText(ctx.root, reportPath(ctx, 'build-status'), 4 * KB);
  return text === null ? null : parseBuildStatus(text, ctx.warn);
}

/**
 * URL of the gate to poll, or null (with the reason) when it cannot be polled safely: the
 * token is only sent to the origin of the configured platform.
 * @param {Context} ctx
 * @param {string} gateUrl
 * @returns {{ url: string } | { url: null, reason: string }}
 */
function gatePollingUrl(ctx, gateUrl) {
  if (!(ctx.env.ACP_TOKEN ?? '').trim()) return { url: null, reason: 'ACP_TOKEN is not set' };
  const base = platformBaseUrl(ctx);
  if (!base) return { url: null, reason: 'no platform URL (ACP_URL or platformUrl)' };
  /** @type {URL} */
  let url;
  try {
    url = new URL(gateUrl, `${base}/`);
  } catch {
    return { url: null, reason: 'invalid gateUrl in the platform response' };
  }
  if (url.origin !== new URL(base).origin) {
    return {
      url: null,
      reason: `the gate URL is not on the platform origin ${new URL(base).origin}`,
    };
  }
  return { url: url.href };
}

/**
 * @typedef {object} GateOptions
 * @property {boolean} wait poll while the gate is pending
 * @property {number} timeoutSeconds
 * @property {number} intervalSeconds
 * @property {boolean} [json]
 *
 * @typedef {'passed' | 'failed' | 'pending' | 'timeout' | 'error'} GateOutcome
 */

/**
 * Reads the gate of the uploaded report: once, or every `intervalSeconds` while pending with
 * `wait` (until `timeoutSeconds`). Without token or platform URL, the stored answer is used.
 * @param {Context} ctx
 * @param {Record<string, unknown> & { gate: Record<string, unknown>, gateUrl: string }} stored
 * @param {GateOptions} options
 * @returns {Promise<{ outcome: GateOutcome, response: Record<string, unknown> }>}
 */
async function readGate(ctx, stored, options) {
  /** @param {unknown} status @returns {GateOutcome} */
  const outcomeOf = (status) => {
    if (status === 'passed' || status === 'failed' || status === 'pending') return status;
    ctx.warn(
      `unknown gate status ${JSON.stringify(truncate(asString(status), 20))}: treated as failed`,
    );
    return 'failed';
  };
  const target = gatePollingUrl(ctx, stored.gateUrl);
  if (target.url === null) {
    ctx.warn(
      `the gate cannot be polled (${target.reason}): using ${reportPath(ctx, 'acp-report-response.json')}`,
    );
    return { outcome: outcomeOf(stored.gate.status), response: stored };
  }
  const token = (ctx.env.ACP_TOKEN ?? '').trim();
  const started = Date.now();
  const timeoutMs = options.timeoutSeconds * 1000;
  let waited = 0;
  let announced = false;
  /** @type {Record<string, unknown>} */
  let latest = stored;
  for (;;) {
    const elapsed = Math.max(waited, Date.now() - started);
    try {
      const result = await httpRequest(ctx, target.url, {
        method: 'GET',
        token,
        timeoutMs: Math.min(ctx.httpTimeoutMs, Math.max(1000, timeoutMs - elapsed)),
        retries: 0,
      });
      const gate = isRecord(result.json) && isRecord(result.json.gate) ? result.json.gate : null;
      if (result.status >= 200 && result.status < 300 && gate && isRecord(result.json)) {
        latest = result.json;
        const outcome = outcomeOf(gate.status);
        if (outcome !== 'pending' || !options.wait) return { outcome, response: latest };
        if (!announced && !options.json) {
          ctx.io.out(`Security gate pending: polling every ${options.intervalSeconds} s…`);
        }
        announced = true;
      } else if (result.status >= 500 || result.status === 429) {
        ctx.warn(`gate request answered HTTP ${result.status}`);
      } else {
        ctx.io.err(`acp: cannot read the security gate: ${describeHttpFailure(result)}`);
        return { outcome: 'error', response: latest };
      }
    } catch (err) {
      ctx.warn(errorMessage(err));
    }
    if (!options.wait) return { outcome: outcomeOf(stored.gate.status), response: latest };
    const next = Math.max(waited, Date.now() - started) + options.intervalSeconds * 1000;
    if (next > timeoutMs) return { outcome: 'timeout', response: latest };
    await ctx.sleep(options.intervalSeconds * 1000);
    waited += options.intervalSeconds * 1000;
  }
}

/**
 * `acp gate`: prints the security gate decided by the platform for the uploaded report and
 * returns 1 when it failed (or timed out with `wait`) or when the build status is failure.
 * In file mode, or without uploaded report, the platform decides alone: exit 0.
 * @param {Context} ctx
 * @param {GateOptions} options
 * @returns {Promise<number>} exit code
 */
export async function runGate(ctx, options) {
  const buildStatus = reportedBuildStatus(ctx);
  const fileMode = reportMode(ctx.env) === 'file';
  const responsePath = reportPath(ctx, 'acp-report-response.json');
  const stored = fileMode
    ? undefined
    : readRepoJson(ctx.root, responsePath, LIMITS.configFileBytes);
  /** @type {GateOutcome | null} */
  let outcome = null;
  /** @type {Record<string, unknown> | null} */
  let response = null;
  if (stored !== undefined && !isReportResponse(stored)) {
    ctx.warn(`${responsePath} ignored: not a report response of the platform`);
  }
  if (isReportResponse(stored)) {
    const gate = await readGate(ctx, stored, options);
    outcome = gate.outcome;
    response = gate.response;
    if (!options.json) printGateResponse(ctx, response);
  } else if (!options.json) {
    let reason = `${responsePath} not found`;
    if (fileMode) reason = 'file mode, ACP_REPORT_MODE=file';
    else if (stored !== undefined) reason = `${responsePath} is not a platform response`;
    ctx.io.out(`No uploaded report (${reason}): the platform decides the security gate.`);
  }
  let code = 0;
  if (outcome === 'failed' || outcome === 'error') code = 1;
  if (outcome === 'timeout') {
    ctx.io.err(`acp: security gate still pending after ${options.timeoutSeconds} s: failing`);
    code = 1;
  }
  if (outcome === 'pending' && !options.json) {
    ctx.io.out(
      'The gate is still pending: the platform reports its decision on the commit status.',
    );
  }
  if (buildStatus === 'failure') {
    ctx.io.err('acp: the build status is failure (build or tests failed)');
    code = 1;
  }
  if (options.json) {
    ctx.io.out(
      JSON.stringify({ outcome: outcome ?? 'platform', buildStatus, exitCode: code, response }),
    );
  }
  return code;
}

// ---------------------------------------------------------------------------------------------
// Built-in artifact repository: acp artifact push
// ---------------------------------------------------------------------------------------------

/**
 * Kinds of artifacts `acp artifact push` accepts: `ARTIFACT_KINDS` of packages/shared/src/sdlc.ts
 * except `video`, which only the platform produces (release presentations).
 */
export const ARTIFACT_KINDS = [
  'package',
  'binary',
  'container',
  'sbom',
  'test-report',
  'docs',
  'skill',
  'other',
];
const ARTIFACT_NAME = /^[A-Za-z0-9@][A-Za-z0-9._@/:+-]{0,199}$/;
const ARTIFACT_VERSION = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,99}$/;
const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i;

/** Kind guessed from a file name (`--kind` overrides it). */
/** @type {ReadonlyArray<[RegExp, string]>} */
const KIND_RULES = [
  [
    /(?:^|[._-])(?:sbom|bom)(?:[._-][^/]*)?\.(?:json|xml)$|\.(?:cdx|spdx)(?:\.json|\.xml)?$/i,
    'sbom',
  ],
  [/\.trx$|(?:^|[._-])junit[^/]*\.xml$|^TEST-[^/]*\.xml$/i, 'test-report'],
  [/\.(?:tgz|nupkg|snupkg|jar|war|ear|whl|gem|aar|crate)$|\.tar\.gz$/i, 'package'],
  [/\.(?:exe|msi|dmg|deb|rpm|apk|ipa|appimage|pkg|bin|so|dll|dylib)$/i, 'binary'],
  [/\.(?:oci|docker)\.tar$/i, 'container'],
  [/\.(?:pdf|html?|md)$/i, 'docs'],
];

/**
 * Kind of an artifact guessed from its file name (the first matching rule), `other` when none
 * matches; `--kind` overrides it.
 * @param {string} fileName
 */
export function guessArtifactKind(fileName) {
  return KIND_RULES.find(([re]) => re.test(fileName))?.[1] ?? 'other';
}

/**
 * @typedef {object} ArtifactPushOptions
 * @property {string[]} files files named on the command line (paths or globs)
 * @property {boolean} projectGlobs also the files matching `commands.artifacts`
 * @property {string | null} name default: the project key in lower case
 * @property {string | null} version default: reports/version.txt, else ACP_VERSION, else computed
 * @property {string | null} kind default: guessed from each file name
 * @property {string | null} mediaType default: guessed by the platform
 * @property {string | null} fileName single file only (default: its base name)
 * @property {boolean} dryRun
 * @property {boolean} failOnError skipped uploads (file mode, no token) fail too
 * @property {boolean} json
 *
 * @typedef {{ abs: string, display: string, fileName: string, size: number }} ArtifactFile
 */

/**
 * Real path of a file named by the user: inside the repository it must not escape through a
 * symbolic link; an explicit path outside the repository is used as is. Null unless a regular
 * file.
 * @param {string} rootReal
 * @param {string} path
 */
function userFilePath(rootReal, path) {
  const abs = resolve(rootReal, path);
  const target = isInside(rootReal, abs) ? realInside(rootReal, abs) : abs;
  if (!target) return null;
  try {
    return statSync(target).isFile() ? target : null;
  } catch {
    return null;
  }
}

/**
 * Files to push: the command-line values (globs relative to the root, or paths) and, with
 * `projectGlobs`, the files matching `commands.artifacts` of the project file.
 * @param {Context} ctx
 * @param {ArtifactPushOptions} options
 * @returns {ArtifactFile[]}
 */
export function artifactFiles(ctx, options) {
  /** @type {Set<string>} */
  const names = new Set();
  if (options.files.length > 0) {
    for (const f of resolveFileArguments(ctx, options.files, 'artifact')) names.add(f);
  }
  if (options.projectGlobs) {
    if (ctx.project.commands.artifacts.length === 0) {
      ctx.warn('commands.artifacts of the project file lists no build output');
    } else {
      const matched = globFiles(ctx.root, ctx.project.commands.artifacts, ctx.warn);
      if (matched.length === 0) {
        ctx.warn(
          `no file matches commands.artifacts (${ctx.project.commands.artifacts.join(' ')})`,
        );
      }
      for (const f of matched) names.add(f);
    }
  }
  /** @type {ArtifactFile[]} */
  const files = [];
  for (const name of [...names].sort()) {
    const real = userFilePath(ctx.root, name);
    if (!real) {
      ctx.warn(`${name} skipped: not a regular file of the repository`);
      continue;
    }
    const base = name.split(/[/\\]/).pop() ?? name;
    files.push({ abs: real, display: name, fileName: base, size: statSync(real).size });
  }
  return files;
}

/**
 * SHA-256 of a file, streamed.
 * @param {string} abs
 * @returns {Promise<string>}
 */
export function sha256File(abs) {
  return new Promise((done, fail) => {
    const hash = createHash('sha256');
    createReadStream(abs)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', fail)
      .on('end', () => done(hash.digest('hex')));
  });
}

/**
 * Pipeline run of the uploaded report (`reports/acp-report-response.json`), for provenance.
 * @param {Context} ctx
 * @returns {string | null}
 */
function reportedPipelineRun(ctx) {
  const stored = readRepoJson(
    ctx.root,
    reportPath(ctx, 'acp-report-response.json'),
    LIMITS.configFileBytes,
  );
  const id = isRecord(stored) ? asString(stored.pipelineRunId) : '';
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) ? id : null;
}

/**
 * Short description of an unsuccessful answer to an artifact upload.
 * @param {HttpResult} result
 */
function describeArtifactFailure(result) {
  if (result.status === 413) {
    return 'HTTP 413: the file is larger than the platform accepts (ARTIFACT_MAX_MB)';
  }
  return describeHttpFailure(result).replace(
    /^HTTP 404: unknown platform endpoint/,
    'HTTP 404: unknown platform endpoint or pipeline run',
  );
}

/**
 * Uploads one file (`POST /api/v1/pipeline/artifacts`, raw body streamed, metadata in the query
 * string, expected SHA-256 verified by the platform). Network errors and 5xx answers are
 * retried once; the token is only sent to the platform's origin.
 * @param {Context} ctx
 * @param {string} base platform URL
 * @param {string} token
 * @param {ArtifactFile} file
 * @param {Record<string, string>} query
 * @returns {Promise<{ ok: true, response: Record<string, unknown> } | { ok: false, error: string }>}
 */
export async function uploadArtifactFile(ctx, base, token, file, query) {
  const url = new URL(`${base}/api/v1/pipeline/artifacts`);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  const origin = url.origin;
  const timeoutMs = ctx.httpTimeoutMs * 10;
  for (let attempt = 0; ; attempt++) {
    const last = attempt >= 1;
    /** @type {Response} */
    let response;
    try {
      response = await ctx.fetch(url.href, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/json',
          'user-agent': TOOL_NAME,
          'content-type': 'application/octet-stream',
          // Declared size: the platform refuses a file over its limit before it is sent.
          'content-length': String(statSync(file.abs).size),
        },
        body: /** @type {ReadableStream} */ (Readable.toWeb(createReadStream(file.abs))),
        duplex: 'half',
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const reason = `cannot reach ${origin}: ${describeFetchError(err, timeoutMs)}`;
      if (last) return { ok: false, error: reason };
      ctx.warn(`${reason}; retrying in ${ctx.retryDelayMs / 1000} s`);
      await ctx.sleep(ctx.retryDelayMs);
      continue;
    }
    const text = await readBody(response, LIMITS.responseBytes).catch(() => '');
    if (response.status >= 500 && !last) {
      ctx.warn(
        `${origin} answered HTTP ${response.status}; retrying in ${ctx.retryDelayMs / 1000} s`,
      );
      await ctx.sleep(ctx.retryDelayMs);
      continue;
    }
    const json = tryParseJson(text) ?? null;
    if (response.status < 200 || response.status >= 300) {
      return { ok: false, error: describeArtifactFailure({ status: response.status, text, json }) };
    }
    if (!isRecord(json) || !isRecord(json.artifact)) {
      return { ok: false, error: `unexpected answer of the platform (HTTP ${response.status})` };
    }
    return { ok: true, response: json };
  }
}

/**
 * `acp artifact push`: stores build outputs in the platform's built-in artifact repository with
 * the pipeline token (scope `artifacts:push`). Skipped (exit 0) in file mode or without token,
 * unless `--fail-on-error`; an upload failure is an error (exit 1).
 * @param {Context} ctx
 * @param {ArtifactPushOptions} options
 * @returns {Promise<number>} exit code
 */
export async function runArtifactPush(ctx, options) {
  if (options.files.length === 0 && !options.projectGlobs) {
    throw usageError('name the files to push, or use --project-globs (commands.artifacts)');
  }
  const project = ctx.project.project || (ctx.env.ACP_PROJECT ?? '').trim();
  const name = options.name ?? (project ? project.toLowerCase() : '');
  if (!name) throw usageError('--name is required (no project key in .acp/project.json)');
  if (!ARTIFACT_NAME.test(name)) {
    throw usageError('--name: letters, digits and . _ @ / : + - (at most 200 characters)');
  }
  if (options.kind !== null && !ARTIFACT_KINDS.includes(options.kind)) {
    throw usageError(`--kind expects ${ARTIFACT_KINDS.join(', ')}`);
  }
  if (options.mediaType !== null && !MEDIA_TYPE.test(options.mediaType)) {
    throw usageError('--media-type expects type/subtype');
  }
  const ci = resolveCiContext(ctx.env, ctx.git, ctx.now);
  const version = options.version ?? reportVersion(ctx, ci.branch ?? 'unknown');
  if (!ARTIFACT_VERSION.test(version)) {
    throw usageError(`invalid version ${JSON.stringify(truncate(stripControl(version), 40))}`);
  }
  const files = artifactFiles(ctx, options);
  if (options.fileName !== null) {
    if (files.length !== 1) throw usageError('--file-name needs exactly one file');
    if (!/^[^\p{Cc}/\\]{1,255}$/u.test(options.fileName) || /^\.\.?$/.test(options.fileName)) {
      throw usageError('--file-name expects a file name without path');
    }
    const only = files[0];
    if (only) files[0] = { ...only, fileName: options.fileName };
  }
  /** @type {Array<Record<string, unknown>>} */
  const results = [];
  const finish = (/** @type {number} */ code) => {
    if (options.json) ctx.io.out(JSON.stringify({ name, version, files: results, exitCode: code }));
    return code;
  };
  if (files.length === 0) {
    if (!options.json) ctx.io.out('No artifact to push.');
    return finish(0);
  }
  const mode = reportMode(ctx.env);
  const token = (ctx.env.ACP_TOKEN ?? '').trim();
  /** @type {string | null} */
  let skip = null;
  if (options.dryRun) skip = '--dry-run';
  else if (mode === 'file') skip = 'ACP_REPORT_MODE=file';
  else if (!token) skip = 'ACP_TOKEN is not set';
  const base = skip ? null : platformBaseUrl(ctx);
  if (!skip && !base) skip = 'no platform URL (ACP_URL or platformUrl)';
  if (skip || !base) {
    for (const f of files) {
      results.push({ file: f.display, fileName: f.fileName, size: f.size, uploaded: false });
      if (!options.json)
        ctx.io.out(`Would push ${f.display} (${f.size} bytes) as ${name} ${version}`);
    }
    if (options.failOnError && !options.dryRun) {
      ctx.io.err(`acp: artifacts not pushed: ${skip}`);
      return finish(1);
    }
    if (!options.json) ctx.io.out(`Not pushed (${skip}).`);
    return finish(0);
  }
  const pipelineRunId = reportedPipelineRun(ctx);
  let failed = 0;
  for (const f of files) {
    const sha256 = await sha256File(f.abs);
    /** @type {Record<string, string>} */
    const query = {
      name,
      version,
      kind: options.kind ?? guessArtifactKind(f.fileName),
      fileName: f.fileName,
      sha256,
    };
    if (options.mediaType) query.mediaType = options.mediaType;
    if (ci.branch) query.branch = ci.branch;
    if (ci.sha) query.sha = ci.sha;
    if (pipelineRunId) query.pipelineRunId = pipelineRunId;
    const result = await uploadArtifactFile(ctx, base, token, f, query);
    if (!result.ok) {
      failed++;
      results.push({
        file: f.display,
        fileName: f.fileName,
        sha256,
        uploaded: false,
        error: result.error,
      });
      ctx.io.err(`acp: ${f.display}: ${result.error}`);
      continue;
    }
    const artifact = isRecord(result.response.artifact) ? result.response.artifact : {};
    const state =
      result.response.created === false
        ? 'unchanged'
        : result.response.replaced === true
          ? 'replaced'
          : 'stored';
    results.push({
      file: f.display,
      fileName: f.fileName,
      sha256,
      size: f.size,
      uploaded: true,
      id: asString(artifact.id),
      state,
    });
    if (!options.json) {
      ctx.io.out(
        `${state === 'unchanged' ? 'Unchanged' : state === 'replaced' ? 'Replaced' : 'Stored'} ${f.fileName} (${f.size} bytes, sha256 ${sha256.slice(0, 12)}) as ${name} ${version}`,
      );
    }
  }
  return finish(failed > 0 ? 1 : 0);
}

// ---------------------------------------------------------------------------------------------
// Command line
// ---------------------------------------------------------------------------------------------

/**
 * Help text printed by `acp help` (or `--help`, `-h`, `<command> --help`), and on standard error
 * with exit code 2 when no command is given.
 */
export const USAGE = `acp ${TOOL_VERSION} - command-line tool of the Agentic Company Platform

Usage: node .acp/acp.mjs <command> [options]

Commands:
  version [--branch <b>] [--build <n>] [--format semver|pep440|maven]
      Print the version to build for the branch and write reports/version.txt.
  scan secrets [--out reports/secrets.json] [--fail]
      Scan the repository for secrets (only SHA-256 hashes of the values are kept).
  scan sast [--out reports/acp-sast.sarif] [--fail]
      Built-in static analysis (SARIF 2.1.0, tool acp-sast).
  deps [--out reports/dependencies.json]
      Dependency inventory from the lock files and manifests of the repository.
  report [--status success|failure] [--sarif <glob>...] [--junit <glob>...]
         [--coverage <file>] [--no-secrets] [--no-sast] [--dry-run] [--fail-on-error]
         [--out reports/acp-report.json]
      Build the pipeline report and upload it to the platform (file mode: ACP_REPORT_MODE=file,
      --dry-run or no ACP_TOKEN). An upload failure only warns unless --fail-on-error.
  gate [--wait] [--timeout <seconds, default 900>] [--interval <seconds, default 5>]
      Print the security gate of the uploaded report; --wait polls while it is pending.
      Exit 1 when the gate failed or timed out, or when the build status is failure.
  artifact push [<file or glob>...] [--project-globs] [--name <name>] [--version <version>]
         [--kind package|binary|container|sbom|test-report|docs|skill|other]
         [--media-type <type>] [--file-name <name>] [--dry-run] [--fail-on-error]
      Store build outputs in the platform's artifact repository (pipeline token, scope
      artifacts:push). --project-globs adds the files matching commands.artifacts. Defaults:
      name = project key, version = reports/version.txt (acp version), kind from the file name.
      Skipped in file mode or without ACP_TOKEN; exit 1 when an upload fails.
  migrate-repo [--dry-run]
      Version 8.4: moves the platform folder of before the rename (8.3) to .acp/ in this working
      copy — project.json and pipeline.json in their current formats, this tool as .acp/acp.mjs,
      the skills unchanged — and migrates the references of the CI files generated by the
      platform; lists the other files naming the former folder, tool or variables, the CI secrets
      and the required checks to rename. Changes files only (review with git diff, then commit).
  help, --help, --version

Global options:
  --root <dir>            repository root (default: git top-level directory, else current one)
  --project-file <path>   project file (default: .acp/project.json)
  --reports-dir <dir>     reports directory, relative to the root (default: reports)
  --json                  machine-readable output on stdout

Environment:
  ACP_URL, ACP_TOKEN, ACP_REPORT_MODE (file|upload), ACP_PROJECT, ACP_VERSION, and the
  variables of GitHub Actions, GitLab CI, Azure Pipelines, Bitbucket Pipelines, Jenkins and the
  built-in runner (ACP_CI=builtin, ACP_RUN_ID, ACP_BRANCH, ACP_SHA, ACP_PULL_REQUEST).

Exit codes: 0 success, 1 failure, 2 usage or configuration error.`;

/**
 * @typedef {'string' | 'boolean' | 'list'} OptionKind
 * @typedef {{ positionals: string[], options: Record<string, string | boolean | string[]> }} ParsedArgs
 */

/** @type {Record<string, Record<string, OptionKind>>} */
const COMMAND_OPTIONS = {
  version: { branch: 'string', build: 'string', format: 'string' },
  'scan secrets': { out: 'string', fail: 'boolean' },
  'scan sast': { out: 'string', fail: 'boolean' },
  deps: { out: 'string' },
  report: {
    status: 'string',
    sarif: 'list',
    junit: 'list',
    coverage: 'string',
    secrets: 'boolean',
    sast: 'boolean',
    'dry-run': 'boolean',
    'fail-on-error': 'boolean',
    out: 'string',
  },
  gate: { wait: 'boolean', timeout: 'string', interval: 'string' },
  'migrate-repo': { 'dry-run': 'boolean' },
  'artifact push': {
    'project-globs': 'boolean',
    name: 'string',
    version: 'string',
    kind: 'string',
    'media-type': 'string',
    'file-name': 'string',
    'dry-run': 'boolean',
    'fail-on-error': 'boolean',
  },
};

/**
 * Options accepted by every command (`--dir` is the former name of `--reports-dir`).
 * @type {Record<string, OptionKind>}
 */
const GLOBAL_OPTIONS = {
  root: 'string',
  'project-file': 'string',
  'reports-dir': 'string',
  dir: 'string',
  json: 'boolean',
  help: 'boolean',
};

/**
 * Parses `--name value`, `--name=value`, `--flag`, `--no-flag` and list options that take every
 * following value (`--sarif a.sarif b.sarif --sarif c.sarif`).
 * @param {string[]} argv
 * @param {Record<string, OptionKind>} spec
 * @returns {ParsedArgs}
 */
export function parseArgs(argv, spec) {
  /** @type {ParsedArgs} */
  const parsed = { positionals: [], options: {} };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? '';
    if (arg === '-h') {
      parsed.options.help = true;
      continue;
    }
    if (!arg.startsWith('--') || arg === '--') {
      parsed.positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    let name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    const inline = eq === -1 ? null : arg.slice(eq + 1);
    const kind = Object.hasOwn(spec, name) ? spec[name] : undefined;
    if (!kind && name.startsWith('no-') && spec[name.slice(3)] === 'boolean' && inline === null) {
      name = name.slice(3);
      parsed.options[name] = false;
      continue;
    }
    if (!kind) throw usageError(`unknown option --${name}`);
    if (kind === 'boolean') {
      if (inline === null || inline === 'true') parsed.options[name] = true;
      else if (inline === 'false') parsed.options[name] = false;
      else throw usageError(`--${name} expects true or false`);
      continue;
    }
    /** @type {string[]} */
    const values = [];
    if (inline !== null) values.push(inline);
    else {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--'))
        throw usageError(`--${name} expects a value`);
      values.push(next);
      i++;
      if (kind === 'list') {
        while (i + 1 < argv.length && !(argv[i + 1] ?? '').startsWith('--')) {
          values.push(argv[i + 1] ?? '');
          i++;
        }
      }
    }
    if (kind === 'list') {
      const previous = parsed.options[name];
      parsed.options[name] = [...(Array.isArray(previous) ? previous : []), ...values];
    } else {
      parsed.options[name] = values[0] ?? '';
    }
  }
  return parsed;
}

/**
 * @param {ParsedArgs} args
 * @param {string} name
 */
function stringOption(args, name) {
  const value = args.options[name];
  return typeof value === 'string' ? value : null;
}

/**
 * @param {ParsedArgs} args
 * @param {string} name
 * @returns {string[] | null}
 */
function listOption(args, name) {
  const value = args.options[name];
  return Array.isArray(value) && value.length > 0 ? value : null;
}

/**
 * @param {ParsedArgs} args
 * @param {string} name
 * @param {number} fallback
 * @param {number} min
 */
function numberOption(args, name, fallback, min) {
  const value = stringOption(args, name);
  if (value === null) return fallback;
  const n = Number(value);
  if (!value.trim() || !Number.isFinite(n) || n < min) {
    throw usageError(`--${name} expects a number >= ${min}`);
  }
  return n;
}

/**
 * @typedef {object} MainOptions
 * @property {string} [cwd] working directory (default: the process one)
 * @property {Record<string, string | undefined>} [env] environment (default: process.env)
 * @property {Io} [io] output (default: stdout and stderr)
 * @property {typeof fetch} [fetch]
 * @property {(ms: number) => Promise<void>} [sleep]
 * @property {() => Date} [now]
 * @property {(args: string[], cwd: string) => string | null} [git] read-only git runner
 * @property {number} [retryDelayMs] delay before the retry of an upload (default 2 s)
 * @property {number} [httpTimeoutMs] timeout of each HTTP request (default 60 s)
 */

/**
 * Repository root: `--root`, else the git top-level directory of the working directory, else
 * the working directory (real paths, symbolic links resolved).
 * @param {string | null} explicit
 * @param {string} cwd
 * @param {(args: string[], cwd: string) => string | null} git
 */
export function resolveRoot(explicit, cwd, git) {
  if (explicit) {
    /** @type {string} */
    let real;
    try {
      real = realpathSync(resolve(cwd, explicit));
    } catch {
      throw usageError(`--root ${explicit}: no such directory`);
    }
    if (!statSync(real).isDirectory()) throw usageError(`--root ${explicit}: not a directory`);
    return real;
  }
  const top = git(['rev-parse', '--show-toplevel'], cwd)?.trim();
  if (top) {
    try {
      const real = realpathSync(top);
      if (statSync(real).isDirectory()) return real;
    } catch {
      // not usable: fall back to the working directory
    }
  }
  return realpathSync(cwd);
}

/** @param {string} value */
function normaliseReportsDir(value) {
  const dir = value
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .replace(/^(?:\.\/)+/, '');
  if (
    !dir ||
    dir === '.' ||
    isAbsolute(dir) ||
    /^[A-Za-z]:/.test(dir) ||
    dir.split('/').includes('..')
  ) {
    throw usageError('--reports-dir must be a relative path inside the repository');
  }
  return dir;
}

/**
 * Context of a command (repository, project file, environment and injectable side effects).
 * @param {ParsedArgs} args
 * @param {MainOptions} options
 * @param {Record<string, string | undefined>} env
 * @param {Io} io
 * @returns {Context}
 */
function createContext(args, options, env, io) {
  const cwd = options.cwd ?? process.cwd();
  const runner =
    options.git ??
    ((/** @type {string[]} */ gitArgs, /** @type {string} */ dir) => runGit(dir, gitArgs));
  const root = resolveRoot(stringOption(args, 'root'), cwd, runner);
  const reportsDir = normaliseReportsDir(
    stringOption(args, 'reports-dir') ?? stringOption(args, 'dir') ?? 'reports',
  );
  const warn = (/** @type {string} */ message) => io.err(`acp: warning: ${message}`);
  return {
    root,
    env,
    io,
    project: loadProject(root, stringOption(args, 'project-file') ?? undefined, warn),
    reportsDir,
    git: (gitArgs) => runner(gitArgs, root),
    fetch: options.fetch ?? globalThis.fetch,
    sleep: options.sleep ?? defaultSleep,
    now: options.now ?? (() => new Date()),
    retryDelayMs: options.retryDelayMs ?? 2000,
    httpTimeoutMs: options.httpTimeoutMs ?? LIMITS.httpTimeoutMs,
    warn,
  };
}

/** Prefix of the environment variables of 8.3 (renamed without fallback in 8.4). */
const LEGACY_ENV_PREFIX = 'ASF_'; // acp-rename: keep

/**
 * The 8.3 environment variables set in `env`, each with its replacement (`ACP_…`), sorted.
 * @param {Record<string, string | undefined>} env
 * @returns {Array<{ name: string, replacement: string }>}
 */
export function legacyEnvironmentVariables(env) {
  return Object.keys(env)
    .filter((name) => name.startsWith(LEGACY_ENV_PREFIX) && env[name] !== undefined)
    .sort()
    .map((name) => ({ name, replacement: `ACP_${name.slice(LEGACY_ENV_PREFIX.length)}` }));
}

/**
 * A boolean-like environment value (`CI=true`, `CI=1`…); empty, `0` and `false` are false.
 * @param {string | undefined} value
 * @returns {boolean}
 */
function isTruthyEnv(value) {
  const v = (value ?? '').trim().toLowerCase();
  return v !== '' && v !== '0' && v !== 'false' && v !== 'no';
}

// ---------------------------------------------------------------------------------------------
// migrate-repo (version 8.4): the repository's platform folder of 8.3 moved to .acp/
// ---------------------------------------------------------------------------------------------

/** The product's abbreviation until 8.3: the only spelling of it in this block. */
const LEGACY_ABBREVIATION = 'asf'; // acp-rename: keep
const LEGACY_FOLDER_NAME = `.${LEGACY_ABBREVIATION}`;
const LEGACY_TOOL_FILE = `${LEGACY_ABBREVIATION}.mjs`;
const LEGACY_PREFIX = `${LEGACY_ABBREVIATION.toUpperCase()}_`;
const LEGACY_PRODUCT = 'Agentic Software Factory'; // acp-rename: keep
const LEGACY_MARKER = `Generated by ${LEGACY_ABBREVIATION.toUpperCase()} from ${LEGACY_FOLDER_NAME}/pipeline.json — edit it with the pipeline designer.`;
const CURRENT_MARKER =
  'Generated by ACP from .acp/pipeline.json — edit it with the pipeline designer.';

/** @param {string} value */
function escapeRegExpText(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** @type {Array<[RegExp, string]>} The platform's references, 8.3 → 8.4 (as the platform's job). */
const MIGRATION_REFERENCE_RULES = [
  [new RegExp(escapeRegExpText(LEGACY_PRODUCT), 'g'), 'Agentic Company Platform'],
  [
    new RegExp(`(?<![A-Za-z0-9_.-])${escapeRegExpText(LEGACY_FOLDER_NAME)}(?![A-Za-z0-9_-])`, 'g'),
    '.acp',
  ],
  [
    new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExpText(LEGACY_TOOL_FILE)}(?![A-Za-z0-9_])`, 'g'),
    'acp.mjs',
  ],
  [new RegExp(`(?<![A-Za-z0-9_])${LEGACY_PREFIX}(?=[A-Z0-9_])`, 'g'), 'ACP_'],
];
/** @type {Array<[RegExp, string]>} The markers of the generated CI files (before the references). */
const MIGRATION_GENERATED_RULES = [
  [new RegExp(escapeRegExpText(LEGACY_MARKER), 'g'), CURRENT_MARKER],
  [
    new RegExp(escapeRegExpText(`${LEGACY_ABBREVIATION}-pipeline-meta:`), 'g'),
    'acp-pipeline-meta:',
  ],
  [new RegExp(escapeRegExpText(`${LEGACY_ABBREVIATION}-job:`), 'g'), 'acp-job:'],
  [
    new RegExp(escapeRegExpText(`${LEGACY_ABBREVIATION.toUpperCase()} pipeline`), 'g'),
    'ACP pipeline',
  ],
];

/**
 * @param {string} text
 * @param {Array<[RegExp, string]>} rules
 */
function applyMigrationRules(text, rules) {
  let out = text;
  for (const [pattern, replacement] of rules) out = out.replace(pattern, replacement);
  return out;
}

/** The platform's references of a text in their current spelling (same rules as the platform). */
export function migrateReferencesText(/** @type {string} */ text) {
  return applyMigrationRules(text, MIGRATION_REFERENCE_RULES);
}

/** A CI file generated until 8.3, migrated (markers, then references). */
export function migrateGeneratedText(/** @type {string} */ text) {
  return migrateReferencesText(applyMigrationRules(text, MIGRATION_GENERATED_RULES));
}

/** A JSON file of the folder: its format in the current spelling, then the references. */
export function migrateJsonText(/** @type {string} */ text) {
  const named = text.replace(
    new RegExp(`("name"\\s*:\\s*")${LEGACY_ABBREVIATION.toUpperCase()} pipeline(")`),
    '$1ACP pipeline$2',
  );
  return migrateReferencesText(
    named.replace(
      new RegExp(`("format"\\s*:\\s*")${LEGACY_ABBREVIATION}-([a-z-]+/\\d+)(")`),
      '$1acp-$2$3',
    ),
  );
}

/** Lines (1-based, ≤ 20) of a text that name the former folder, tool, variables or product. */
export function legacyLines(/** @type {string} */ text) {
  const patterns = MIGRATION_REFERENCE_RULES.map(([pattern]) => new RegExp(pattern.source));
  /** @type {number[]} */
  const lines = [];
  text.split(/\r?\n/).forEach((line, index) => {
    if (lines.length < 20 && patterns.some((p) => p.test(line))) lines.push(index + 1);
  });
  return lines;
}

/** CI files the platform may have generated (every CI system it renders for). */
const MIGRATION_CI_FILES = [
  `.github/workflows/${LEGACY_ABBREVIATION}.yml`,
  '.github/workflows/acp.yml',
  '.gitlab-ci.yml',
  'azure-pipelines.yml',
  '.azure-pipelines.yml',
  'bitbucket-pipelines.yml',
  'Jenkinsfile',
];

/**
 * `acp migrate-repo`: the same move as the platform's migration pull request, in this working
 * copy (docs/operations.md § 14.12). Exit 0 when done or nothing to do.
 * @param {string} root
 * @param {{ dryRun: boolean, json: boolean }} options
 * @param {Io} io
 * @returns {number}
 */
export function commandMigrateRepo(root, options, io) {
  const legacyDir = resolve(root, LEGACY_FOLDER_NAME);
  const currentDir = resolve(root, '.acp');
  const isDir = (/** @type {string} */ path) => {
    try {
      return lstatSync(path).isDirectory();
    } catch {
      return false;
    }
  };
  /** @type {{ status: string, written: string[], migratedCiFiles: string[], references: Array<{ path: string, lines: number[] }>, secrets: Array<{ from: string, to: string, note: string }>, requiredChecks: Array<{ from: string, to: string }> }} */
  const report = {
    status: 'nothing_to_migrate',
    written: [],
    migratedCiFiles: [],
    references: [],
    secrets: [
      {
        from: `${LEGACY_PREFIX}TOKEN`,
        to: 'ACP_TOKEN',
        note: 'create a new project pipeline token (8.3 tokens no longer authenticate)',
      },
      {
        from: `${LEGACY_PREFIX}URL`,
        to: 'ACP_URL',
        note: 'only if you defined it in the CI system',
      },
    ],
    requiredChecks: ['ci', 'security', 'review-quality', 'review-security'].map((name) => ({
      from: `${LEGACY_ABBREVIATION}/${name}`,
      to: `acp/${name}`,
    })),
  };
  if (isDir(currentDir)) report.status = 'already_migrated';
  else if (isDir(legacyDir)) {
    report.status = options.dryRun ? 'would_migrate' : 'migrated';
    if (!options.dryRun) mkdirSync(currentDir, { recursive: true });
    for (const name of readdirSync(legacyDir).sort()) {
      const from = resolve(legacyDir, name);
      if (name === LEGACY_TOOL_FILE) {
        report.written.push('.acp/acp.mjs');
        if (!options.dryRun) {
          writeFileSync(
            resolve(currentDir, 'acp.mjs'),
            readFileSync(fileURLToPath(import.meta.url)),
          );
          // Tracked by git: `git diff` shows it replaced (and `git checkout` brings it back).
          rmSync(from, { force: true });
        }
        continue;
      }
      const target = resolve(currentDir, name);
      report.written.push(`.acp/${name}`);
      if (options.dryRun) continue;
      const info = lstatSync(from);
      if ((name === 'project.json' || name === 'pipeline.json') && info.isFile()) {
        writeFileSync(target, migrateJsonText(readFileSync(from, 'utf8')));
        rmSync(from, { force: true });
      } else renameSync(from, target); // links stay links: never followed
    }
    // The former folder is empty now (everything moved or replaced).
    if (!options.dryRun && readdirSync(legacyDir).length === 0) rmdirSync(legacyDir);
  }
  if (report.status === 'migrated' || report.status === 'would_migrate') {
    for (const path of MIGRATION_CI_FILES) {
      const abs = resolve(root, path);
      let text;
      try {
        if (!lstatSync(abs).isFile()) continue;
        text = readFileSync(abs, 'utf8');
      } catch {
        continue;
      }
      if (!text.split(/\r?\n/, 6).some((line) => line.includes(LEGACY_MARKER))) continue;
      report.migratedCiFiles.push(path);
      if (!options.dryRun) writeFileSync(abs, migrateGeneratedText(text));
    }
  }
  // Other files naming the former references (tracked files, else a bounded walk).
  /** @type {string[]} */
  const files = (runGit(root, ['ls-files', '-z']) ?? '').split('\0').filter(Boolean);
  for (const rel of files.slice(0, 20000)) {
    if (
      rel.startsWith(`${LEGACY_FOLDER_NAME}/`) ||
      rel.startsWith('.acp/') ||
      report.migratedCiFiles.includes(rel)
    )
      continue;
    let text;
    try {
      const abs = resolve(root, rel);
      if (!lstatSync(abs).isFile() || statSync(abs).size > 512 * 1024) continue;
      text = readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    if (text.includes('\0')) continue;
    const lines = legacyLines(text);
    if (lines.length > 0 && report.references.length < 50)
      report.references.push({ path: rel, lines });
  }
  if (options.json) io.out(JSON.stringify(report, null, 2));
  else {
    const said = {
      nothing_to_migrate: `no ${LEGACY_FOLDER_NAME}/ folder: nothing to migrate`,
      already_migrated: `.acp/ exists: already migrated${isDir(legacyDir) ? ` (delete the former ${LEGACY_FOLDER_NAME}/ folder)` : ''}`,
      would_migrate: `would move ${LEGACY_FOLDER_NAME}/ to .acp/ (dry run, nothing changed)`,
      migrated: `moved ${LEGACY_FOLDER_NAME}/ to .acp/: review with git diff, then commit`,
    };
    io.out(`acp: ${said[/** @type {keyof typeof said} */ (report.status)]}`);
    for (const path of report.written) io.out(`  wrote ${path}`);
    for (const path of report.migratedCiFiles)
      io.out(
        `  migrated the references of ${path} (generated by the platform: check edits of yours)`,
      );
    for (const ref of report.references)
      io.out(`  still names the former references: ${ref.path} (lines ${ref.lines.join(', ')})`);
    if (report.status !== 'nothing_to_migrate') {
      for (const secret of report.secrets)
        io.out(`  CI secret ${secret.from} → ${secret.to}: ${secret.note}`);
      io.out(
        `  required checks: ${report.requiredChecks.map((c) => `${c.from} → ${c.to}`).join(', ')}`,
      );
    }
  }
  return 0;
}

/**
 * Runs a command line (without `node acp.mjs`) and returns the exit code. Every line printed
 * goes through a filter that replaces the value of ACP_TOKEN, whatever produced it.
 * @param {string[]} argv
 * @param {MainOptions} [options]
 * @returns {Promise<number>}
 */
export async function main(argv, options = {}) {
  const env = options.env ?? process.env;
  const token = (env.ACP_TOKEN ?? '').trim();
  const sink = options.io ?? {
    out: (line) => {
      process.stdout.write(`${line}\n`);
    },
    err: (line) => {
      process.stderr.write(`${line}\n`);
    },
  };
  /** @type {Io} */
  const io = {
    out: (line) => sink.out(redactValue(line, token)),
    err: (line) => sink.err(redactValue(line, token)),
  };
  try {
    const first = argv[0] ?? '';
    if (first === '--version' || first === '-V') {
      io.out(TOOL_VERSION);
      return 0;
    }
    if (!first || first === 'help' || first === '--help' || first === '-h') {
      if (first) io.out(USAGE);
      else io.err(USAGE);
      return first ? 0 : 2;
    }
    // Version 8.4: the environment variables of 8.3 are renamed without fallback. A run refuses
    // to start where it matters — in CI (`CI` set) or with NODE_ENV=production — while any is set,
    // so that a pipeline never silently ignores its configuration; elsewhere it warns.
    const legacyVariables = legacyEnvironmentVariables(env);
    if (legacyVariables.length > 0) {
      const list = legacyVariables.map((v) => `${v.name} → ${v.replacement}`).join(', ');
      const message = `legacy_environment: environment variables named before the rename to Agentic Company Platform (8.3) are set and no longer read; rename them: ${list}`;
      if (isTruthyEnv(env.CI) || env.NODE_ENV === 'production') {
        io.err(`acp: error: ${message}`);
        return 1;
      }
      io.err(`acp: warning: ${message}`);
    }
    const isScan = first === 'scan';
    const isArtifact = first === 'artifact';
    const command = isScan || isArtifact ? `${first} ${argv[1] ?? ''}`.trim() : first;
    const spec = Object.hasOwn(COMMAND_OPTIONS, command) ? COMMAND_OPTIONS[command] : undefined;
    if (!spec) {
      throw usageError(
        isScan
          ? `unknown scan "${stripControl(argv[1] ?? '')}" (expected "scan secrets" or "scan sast")`
          : isArtifact
            ? `unknown artifact command "${truncate(stripControl(argv[1] ?? ''), 40)}" (expected "artifact push")`
            : `unknown command "${truncate(stripControl(first), 40)}"`,
      );
    }
    const args = parseArgs(argv.slice(isScan || isArtifact ? 2 : 1), {
      ...GLOBAL_OPTIONS,
      ...spec,
    });
    if (args.options.help === true) {
      io.out(USAGE);
      return 0;
    }
    if (args.positionals.length > 0 && command !== 'artifact push') {
      throw usageError(
        `unexpected argument "${truncate(stripControl(args.positionals[0] ?? ''), 80)}"`,
      );
    }
    if (command === 'migrate-repo') {
      const cwd = options.cwd ?? process.cwd();
      const runner =
        options.git ??
        ((/** @type {string[]} */ gitArgs, /** @type {string} */ dir) => runGit(dir, gitArgs));
      return commandMigrateRepo(
        resolveRoot(stringOption(args, 'root'), cwd, runner),
        { dryRun: args.options['dry-run'] === true, json: args.options.json === true },
        io,
      );
    }
    const ctx = createContext(args, options, env, io);
    const json = args.options.json === true;
    switch (command) {
      case 'version':
        return commandVersion(ctx, args, json);
      case 'scan secrets':
        return commandScanSecrets(ctx, args, json);
      case 'scan sast':
        return commandScanSast(ctx, args, json);
      case 'deps':
        return commandDeps(ctx, args, json);
      case 'report':
        return await commandReport(ctx, args, json);
      case 'artifact push':
        return await runArtifactPush(ctx, {
          files: args.positionals,
          projectGlobs: args.options['project-globs'] === true,
          name: stringOption(args, 'name'),
          version: stringOption(args, 'version'),
          kind: stringOption(args, 'kind'),
          mediaType: stringOption(args, 'media-type'),
          fileName: stringOption(args, 'file-name'),
          dryRun: args.options['dry-run'] === true,
          failOnError: args.options['fail-on-error'] === true,
          json,
        });
      default:
        return await runGate(ctx, {
          wait: args.options.wait === true,
          timeoutSeconds: numberOption(args, 'timeout', 900, 0),
          intervalSeconds: numberOption(args, 'interval', 5, 0.1),
          json,
        });
    }
  } catch (err) {
    if (err instanceof AcpError) {
      io.err(`acp: ${err.message}`);
      if (err.exitCode === 2) io.err('Run "node .acp/acp.mjs help" for usage.');
      return err.exitCode;
    }
    io.err(`acp: unexpected error: ${errorMessage(err)}`);
    if (env.ACP_DEBUG && err instanceof Error && err.stack) io.err(err.stack);
    return 1;
  }
}

/**
 * `acp version`: prints the version (stdout) and writes `reports/version.txt`.
 * @param {Context} ctx
 * @param {ParsedArgs} args
 * @param {boolean} json
 */
function commandVersion(ctx, args, json) {
  const buildText = stringOption(args, 'build');
  const build = buildText === null ? null : toNonNegativeInt(buildText);
  if (buildText !== null && build === null) {
    throw usageError('--build expects a non-negative integer');
  }
  const formatText = stringOption(args, 'format');
  const format = formatText === null ? null : asVersionFormat(formatText);
  if (formatText !== null && !format) {
    throw usageError(`--format expects ${VERSION_FORMATS.join(', ')}`);
  }
  const result = resolveVersion(ctx, { build, branch: stringOption(args, 'branch'), format });
  const path = reportPath(ctx, 'version.txt');
  writeOutput(ctx, path, `${result.version}\n`);
  if (json) {
    ctx.io.out(JSON.stringify({ ...result, file: path }));
  } else {
    ctx.io.out(result.version);
    ctx.io.err(
      `acp: ${result.channel} version ${result.version} (${result.format}; base ${result.base} from ${result.baseSource}; branch ${result.branch}; build ${result.build}) written to ${path}`,
    );
  }
  return 0;
}

/**
 * `acp scan secrets`: writes `reports/secrets.json` (hashes only) and prints the locations.
 * @param {Context} ctx
 * @param {ParsedArgs} args
 * @param {boolean} json
 */
function commandScanSecrets(ctx, args, json) {
  const result = scanSecrets(ctx);
  const truncated = result.findings.length > LIMITS.secrets;
  if (truncated) {
    ctx.warn(
      `only the first ${LIMITS.secrets} of ${result.findings.length} secret findings are kept`,
    );
  }
  const findings = result.findings.slice(0, LIMITS.secrets);
  const document = {
    format: FORMAT_SECRETS,
    tool: TOOL_VERSION,
    source: result.source,
    scannedFiles: result.files,
    allowlisted: result.allowed,
    truncated,
    findings,
  };
  const out = stringOption(args, 'out') ?? reportPath(ctx, 'secrets.json');
  writeOutput(ctx, out, `${JSON.stringify(document, null, 2)}\n`);
  if (json) {
    ctx.io.out(JSON.stringify(document));
  } else {
    const allowed = result.allowed ? `, ${result.allowed} allowlisted` : '';
    ctx.io.out(
      `Secret scan: ${findings.length} potential secret(s) in ${result.files} file(s)${allowed} -> ${out}`,
    );
    for (const f of findings.slice(0, 200))
      ctx.io.out(`  ${f.ruleId.padEnd(24)} ${f.path}:${f.line ?? '-'}`);
    if (findings.length > 200) ctx.io.out(`  ... ${findings.length - 200} more`);
  }
  return args.options.fail === true && findings.length > 0 ? 1 : 0;
}

/**
 * `acp scan sast`: writes the SARIF log of the built-in rules and prints the findings.
 * @param {Context} ctx
 * @param {ParsedArgs} args
 * @param {boolean} json
 */
function commandScanSast(ctx, args, json) {
  const { results, files } = scanSast(ctx);
  const sarif = buildSarif(results);
  const out = stringOption(args, 'out') ?? reportPath(ctx, 'acp-sast.sarif');
  writeOutput(ctx, out, `${JSON.stringify(sarif, null, 2)}\n`);
  if (json) {
    ctx.io.out(JSON.stringify(sarif));
  } else {
    const counts = countBySeverity(
      results.map((r) => ({ severity: sarifSeverity(r.rule.securitySeverity, null) })),
    );
    ctx.io.out(
      `Static analysis (acp-sast): ${results.length} finding(s) in ${files} file(s) (${formatCounts(counts)}) -> ${out}`,
    );
    for (const r of results.slice(0, 200))
      ctx.io.out(`  ${r.rule.id.padEnd(40)} ${r.path}:${r.line}`);
    if (results.length > 200) ctx.io.out(`  ... ${results.length - 200} more`);
  }
  return args.options.fail === true && results.length > 0 ? 1 : 0;
}

/**
 * `acp deps`: writes the dependency inventory.
 * @param {Context} ctx
 * @param {ParsedArgs} args
 * @param {boolean} json
 */
function commandDeps(ctx, args, json) {
  const { dependencies, manifests, truncated } = scanDependencies(ctx);
  const document = {
    format: FORMAT_DEPENDENCIES,
    tool: TOOL_VERSION,
    manifests,
    truncated,
    dependencies,
  };
  const out = stringOption(args, 'out') ?? reportPath(ctx, 'dependencies.json');
  writeOutput(ctx, out, `${JSON.stringify(document, null, 2)}\n`);
  if (json) {
    ctx.io.out(JSON.stringify(document));
    return 0;
  }
  /** @type {Map<string, number>} */
  const byEcosystem = new Map();
  for (const d of dependencies)
    byEcosystem.set(d.ecosystem, (byEcosystem.get(d.ecosystem) ?? 0) + 1);
  const detail = [...byEcosystem].map(([e, n]) => `${e} ${n}`).join(', ');
  ctx.io.out(
    `Dependencies: ${dependencies.length}${detail ? ` (${detail})` : ''} from ${manifests.length} manifest(s) -> ${out}`,
  );
  return 0;
}

/**
 * `acp report`.
 * @param {Context} ctx
 * @param {ParsedArgs} args
 * @param {boolean} json
 */
async function commandReport(ctx, args, json) {
  const status = stringOption(args, 'status');
  if (status !== null && status !== 'success' && status !== 'failure') {
    throw usageError('--status expects success or failure');
  }
  return runReport(ctx, {
    status,
    sarif: listOption(args, 'sarif'),
    junit: listOption(args, 'junit'),
    coverage: stringOption(args, 'coverage'),
    secrets: args.options.secrets !== false,
    sast: args.options.sast !== false,
    dryRun: args.options['dry-run'] === true,
    failOnError: args.options['fail-on-error'] === true,
    out: stringOption(args, 'out'),
    json,
  });
}

/**
 * Whether this module is the program (`node acp.mjs …`, also through a symbolic link) rather
 * than imported by tests.
 */
function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    if (import.meta.url === pathToFileURL(entry).href) return true;
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entry);
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`acp: unexpected error: ${errorMessage(err)}\n`);
      process.exitCode = 1;
    },
  );
}
