// SPDX-FileCopyrightText: 2026 alfaview Video Conferencing Systems GmbH & Co. KG
// SPDX-License-Identifier: MIT

// Builds the MCP bundle for Claude Desktop, bundle/alfaview-for-mcp.mcpb, with the MCPB CLI, then
// starts the server of the unpacked bundle as Claude Desktop does and lists its tools.
// Run `npm run bundle`. The check sends no request to alfaview: the server logs in at the first
// tool call.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getMcpConfigForManifest } from '@anthropic-ai/mcpb/browser';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

/** The root of the package. */
const PACKAGE_DIR = fileURLToPath(new URL('../', import.meta.url));

/** The folder of the bundle. */
const BUNDLE_DIR = path.join(PACKAGE_DIR, 'bundle');

/**
 * The files and folders of the package that go into the bundle, next to the runtime dependencies:
 * the files of the npm package, the manifest, the icon and the license texts. The install needs
 * package-lock.json, and the CLI leaves it out of the bundle. sbom.cdx.json stays out: it
 * describes the npm package, which holds no runtime dependencies, not the bundle.
 */
export const BUNDLE_FILES = [
  'manifest.json',
  'icon.png',
  'dist',
  'docs',
  'package.json',
  'package-lock.json',
  'README.md',
  'CHANGELOG.md',
  'LICENSE',
  'LICENSES',
  'TRADEMARKS.md',
] as const;

/** The files and folders that the CLI leaves out of the bundle. */
const LEFT_OUT = new Set(['package-lock.json']);

/**
 * The values of the required settings for the check. The server reads them at start and sends
 * them to alfaview only at the first tool call, which the check never makes.
 */
const CHECK_VALUES = {
  company_id: 'bundle-check',
  client_id: 'bundle-check',
  api_key: 'bundle-check',
};

/** Thrown when the bundle cannot be built or fails its check. */
class BundleError extends Error {}

/** Returns the name of the bundle file: the name of the manifest, which is the repository name. */
export function bundleFileName(manifest: { name: string }): string {
  return `${manifest.name}.mcpb`;
}

function readJson(file: string): any {
  return JSON.parse(readFileSync(file, 'utf8'));
}

/**
 * Runs npm with `args` in `cwd`. It uses the npm that started the script, so that the script runs
 * the same npm on each system.
 */
function npm(args: readonly string[], cwd: string): void {
  const cli = process.env.npm_execpath;
  if (cli === undefined || cli === '') {
    throw new BundleError('npm_execpath is not set. Run the script with npm run bundle.');
  }
  execFileSync(process.execPath, [cli, ...args], { cwd, stdio: ['ignore', 'inherit', 'inherit'] });
}

/**
 * Runs the MCPB CLI of the devDependencies with `args` in `cwd`, and returns its output. The file
 * list of pack shows the paths from `cwd`.
 */
function mcpb(args: readonly string[], cwd = PACKAGE_DIR): string {
  const dir = path.join(PACKAGE_DIR, 'node_modules', '@anthropic-ai', 'mcpb');
  const { bin } = readJson(path.join(dir, 'package.json'));
  const cli = path.join(dir, typeof bin === 'string' ? bin : bin.mcpb);
  return execFileSync(process.execPath, [cli, ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  });
}

/** Returns the path of each file under `dir`, from `dir`, with forward slashes. */
function filesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'));
}

/**
 * Returns the path of each package folder under `nodeModules`, in the form of the keys of
 * package-lock.json, such as `node_modules/@scope/name` or `node_modules/a/node_modules/b`.
 */
function packageFolders(nodeModules: string, prefix = 'node_modules'): string[] {
  const folders: string[] = [];
  for (const entry of readdirSync(nodeModules, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const names = entry.name.startsWith('@')
      ? readdirSync(path.join(nodeModules, entry.name), { withFileTypes: true })
          .filter((child) => child.isDirectory())
          .map((child) => `${entry.name}/${child.name}`)
      : [entry.name];
    for (const name of names) {
      const folder = `${prefix}/${name}`;
      folders.push(folder);
      const nested = path.join(nodeModules, name, 'node_modules');
      if (existsSync(nested)) folders.push(...packageFolders(nested, `${folder}/node_modules`));
    }
  }
  return folders;
}

/**
 * Checks the files of the unpacked bundle: the entries of BUNDLE_FILES that the CLI keeps and
 * node_modules, nothing else, the manifest of the package, the files that it names, and the
 * packages of package-lock.json that are not dev packages, no more and no fewer.
 */
function checkFiles(unpacked: string, manifestText: string, pkg: any, lock: any): void {
  const expected = [...BUNDLE_FILES.filter((entry) => !LEFT_OUT.has(entry)), 'node_modules'].sort();
  const actual = readdirSync(unpacked).sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new BundleError(`the bundle holds ${actual.join(', ')}, not ${expected.join(', ')}.`);
  }
  if (readFileSync(path.join(unpacked, 'manifest.json'), 'utf8') !== manifestText) {
    throw new BundleError('manifest.json of the bundle differs from manifest.json of the package.');
  }
  const manifest = JSON.parse(manifestText);
  for (const file of [manifest.server.entry_point, manifest.icon]) {
    if (!existsSync(path.join(unpacked, file))) throw new BundleError(`the bundle has no ${file}.`);
  }
  for (const name of Object.keys(pkg.dependencies)) {
    if (!existsSync(path.join(unpacked, 'node_modules', name, 'package.json'))) {
      throw new BundleError(`the bundle has no dependency ${name}.`);
    }
  }
  const runtime = Object.entries<any>(lock.packages)
    .filter(([key, entry]) => key !== '' && entry.dev !== true)
    .map(([key]) => key)
    .sort();
  const folders = packageFolders(path.join(unpacked, 'node_modules')).sort();
  if (JSON.stringify(folders) !== JSON.stringify(runtime)) {
    const extra = folders.filter((folder) => !runtime.includes(folder));
    const missing = runtime.filter((folder) => !folders.includes(folder));
    throw new BundleError(`node_modules of the bundle differs from the runtime packages of package-lock.json: it holds ${extra.join(', ') || 'no other package'}, and it misses ${missing.join(', ') || 'no package'}.`);
  }
}

/**
 * Starts the server of the unpacked bundle with the command and the environment that Claude Desktop
 * gives it for CHECK_VALUES and the defaults of the other settings, and returns the names of its
 * tools. The server must give the name and the version of the manifest and the tools that it
 * lists.
 */
async function checkServer(unpacked: string, manifest: any): Promise<string[]> {
  const config = await getMcpConfigForManifest({
    manifest,
    extensionPath: unpacked,
    systemDirs: {},
    userConfig: CHECK_VALUES,
    pathSeparator: path.sep,
  });
  if (config === undefined) throw new BundleError('the manifest gives no server command for the values of the check.');
  if (config.command !== 'node') throw new BundleError(`the server command is ${config.command}, not node.`);
  // Claude Desktop runs its own Node.js. The check runs the Node.js of this script.
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: config.args ?? [],
    env: config.env ?? {},
    cwd: unpacked,
    stderr: 'pipe',
  });
  let log = '';
  transport.stderr?.on('data', (chunk: Buffer) => (log += chunk.toString('utf8')));
  const client = new Client({ name: 'alfaview-bundle-check', version: manifest.version });
  try {
    await client.connect(transport);
    const server = client.getServerVersion();
    if (server?.name !== 'alfaview' || server.version !== manifest.version) {
      throw new BundleError(`the server gives ${server?.name} ${server?.version}, not alfaview ${manifest.version}.`);
    }
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    const listed = manifest.tools.map((tool: { name: string }) => tool.name);
    if (JSON.stringify(names) !== JSON.stringify(listed)) {
      throw new BundleError(`the server offers ${names.join(', ')}, not the tools of the manifest: ${listed.join(', ')}.`);
    }
    return names;
  } catch (error) {
    if (log !== '') process.stderr.write(log);
    throw error;
  } finally {
    await client.close();
  }
}

/** Builds and checks the bundle, and returns the line of the result. */
async function bundle(): Promise<string> {
  const manifestText = readFileSync(path.join(PACKAGE_DIR, 'manifest.json'), 'utf8');
  const manifest = JSON.parse(manifestText);
  const pkg = readJson(path.join(PACKAGE_DIR, 'package.json'));
  if (manifest.version !== pkg.version) {
    throw new BundleError(`manifest.json has the version ${manifest.version}, and package.json ${pkg.version}. Give both the same version.`);
  }
  npm(['run', 'build'], PACKAGE_DIR);
  const work = mkdtempSync(path.join(tmpdir(), 'alfaview-bundle-'));
  try {
    const stage = path.join(work, 'stage');
    for (const entry of BUNDLE_FILES) {
      cpSync(path.join(PACKAGE_DIR, entry), path.join(stage, entry), { recursive: true });
    }
    npm(['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], stage);
    rmSync(BUNDLE_DIR, { recursive: true, force: true });
    const output = path.join(BUNDLE_DIR, bundleFileName(manifest));
    process.stdout.write(mcpb(['pack', '.', output], stage));
    process.stdout.write(mcpb(['info', output]));
    const unpacked = path.join(work, 'unpacked');
    mcpb(['unpack', output, unpacked]);
    checkFiles(unpacked, manifestText, pkg, readJson(path.join(PACKAGE_DIR, 'package-lock.json')));
    const tools = await checkServer(unpacked, manifest);
    const data = readFileSync(output);
    const hash = createHash('sha256').update(data).digest('hex');
    const files = filesUnder(unpacked).length;
    return `bundle: ${path.relative(PACKAGE_DIR, output)} (${data.length} bytes, ${files} files, sha256 ${hash}). The server of the bundle started and listed ${tools.length} tools.`;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Returns whether node started this file, not a module that imports it. */
function startedAsScript(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (startedAsScript()) {
  bundle().then(
    (line) => process.stdout.write(`${line}\n`),
    (error: unknown) => {
      process.stderr.write(`bundle: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
