// SPDX-FileCopyrightText: 2026 alfaview Video Conferencing Systems GmbH & Co. KG
// SPDX-License-Identifier: MIT

// The MCP bundle for Claude Desktop: manifest.json and the files of scripts/bundle.ts. The bundle
// runs the built server with the settings of the Claude Code plugin, so its values must agree with
// package.json, the plugin and the configuration of the server.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
// The browser entry of MCPB holds the schemas and the configuration of the manifest. It loads no
// code for the files and the signatures of a bundle.
import { getMcpConfigForManifest, MANIFEST_SCHEMAS } from '@anthropic-ai/mcpb/browser';
import { BUNDLE_FILES, bundleFileName } from '../scripts/bundle.ts';
import { ConfigError, PRODUCTION_BASE_URL, readConfig } from '../src/config.ts';
import { SERVER_VERSION, TOOLS, toolsOfLevel } from '../src/server.ts';
import { DEFAULT_TIME_ZONE } from '../src/values/time.ts';

const PACKAGE_ROOT = new URL('../', import.meta.url);

/** The manifest version of the bundle. */
const MANIFEST_VERSION = '0.3';

/** The values of the required settings. */
const REQUIRED_VALUES = { company_id: 'company', client_id: 'client', api_key: 'key' };

/** Returns the text of a file, from its path in the package. */
function readText(path: string): string {
  return readFileSync(new URL(path, PACKAGE_ROOT), 'utf8');
}

const pkg = JSON.parse(readText('package.json'));
const manifest = JSON.parse(readText('manifest.json'));
const plugin = JSON.parse(readText('plugins/alfaview-mcp/.claude-plugin/plugin.json'));

/** The GitHub repository of package.json, such as `owner/name`. */
const repository = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+?)\.git$/.exec(pkg.repository.url)?.[1];

/** Returns the environment that Claude Desktop gives the server for the setting values `values`. */
async function bundleEnv(values: Record<string, string>): Promise<Record<string, string>> {
  const config = await getMcpConfigForManifest({
    manifest,
    extensionPath: '/bundle',
    systemDirs: {},
    userConfig: values,
    pathSeparator: '/',
  });
  assert.ok(config !== undefined, JSON.stringify(values));
  return config.env ?? {};
}

/** Returns the width and the height of a PNG image from its header. */
function pngSize(data: Buffer): { width: number; height: number } {
  assert.deepEqual([...data.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'a PNG signature');
  return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
}

describe('the MCP bundle', () => {
  it('the manifest passes the schema of its manifest version', () => {
    assert.equal(manifest.manifest_version, MANIFEST_VERSION);
    const result = MANIFEST_SCHEMAS[MANIFEST_VERSION].safeParse(manifest);
    assert.ok(result.success, JSON.stringify(result.error?.issues));
  });

  it('the manifest names the package, the version and the author of package.json', () => {
    assert.ok(repository !== undefined, pkg.repository.url);
    assert.equal(manifest.name, repository.split('/')[1]);
    assert.equal(`@alfaview-integrations/${manifest.name}`, pkg.name);
    assert.equal(bundleFileName(manifest), 'alfaview-for-mcp.mcpb');
    assert.equal(manifest.display_name, 'alfaview');
    assert.equal(manifest.version, pkg.version);
    assert.equal(manifest.version, SERVER_VERSION);
    assert.equal(manifest.description, pkg.description);
    assert.deepEqual(manifest.author, pkg.author);
    assert.deepEqual(manifest.repository, pkg.repository);
    assert.equal(manifest.homepage, pkg.homepage);
    assert.equal(manifest.support, pkg.bugs.url);
    assert.equal(manifest.license, pkg.license);
    assert.deepEqual(manifest.keywords, pkg.keywords);
    assert.deepEqual(manifest.compatibility.runtimes, { node: pkg.engines.node });
    for (const platform of ['darwin', 'win32']) assert.ok(manifest.compatibility.platforms.includes(platform), platform);
    assert.ok(manifest.privacy_policies.length > 0);
    for (const url of manifest.privacy_policies) assert.match(url, /^https:\/\//);
  });

  it('the server entry runs the built server with node from the folder of the bundle', () => {
    const { server } = manifest;
    assert.equal(server.type, 'node');
    assert.equal(server.entry_point, pkg.bin['alfaview-mcp']);
    assert.equal(server.mcp_config.command, 'node');
    assert.deepEqual(server.mcp_config.args, [`\${__dirname}/${server.entry_point}`]);
    assert.equal(server.mcp_config.platform_overrides, undefined);
  });

  it('the settings and the environment are those of the Claude Code plugin', () => {
    const settings = manifest.user_config;
    assert.deepEqual(Object.keys(settings), Object.keys(plugin.userConfig));
    for (const [key, option] of Object.entries<any>(plugin.userConfig)) {
      const setting = settings[key];
      assert.equal(setting.type, option.type, key);
      assert.equal(setting.title, option.title, key);
      assert.equal(setting.default, option.default, key);
      assert.equal(setting.required === true, option.required === true, key);
      assert.equal(setting.sensitive === true, option.sensitive === true, key);
    }
    assert.deepEqual(manifest.server.mcp_config.env, plugin.mcpServers.alfaview.env);
    const variables = new Set([...readText('src/config.ts').matchAll(/ALFAVIEW_[A-Z_]+/g)].map((match) => match[0]));
    assert.deepEqual(Object.keys(manifest.server.mcp_config.env).sort(), [...variables].sort());
  });

  it('each optional setting has a default, so that no placeholder reaches the server', async () => {
    for (const [key, setting] of Object.entries<any>(manifest.user_config)) {
      if (setting.required !== true) assert.notEqual(setting.default, undefined, key);
    }
    const env = await bundleEnv(REQUIRED_VALUES);
    for (const [name, value] of Object.entries(env)) assert.ok(!value.includes('${'), `${name}: ${value}`);
  });

  // MCPB has no list of choices for a setting, so the description names the values.
  it('the description of each setting with fixed values names them', () => {
    const settings = manifest.user_config;
    for (const key of ['access_level', 'personal_data']) {
      const words = new Set(settings[key].description.match(/[a-z]+/g));
      for (const value of plugin.userConfig[key].options) assert.ok(words.has(value), `${key}: ${value}`);
      assert.ok(!words.has('full'), key);
      assert.ok(words.has('lowercase'), key);
    }
    assert.ok(settings.time_zone.description.includes(`Empty: ${DEFAULT_TIME_ZONE}`));
  });

  it('the server of the bundle offers every tool of its level, whatever the environment holds', async () => {
    const shell = {
      ALFAVIEW_ACCESS_LEVEL: 'full',
      ALFAVIEW_TOOLS: 'find_rooms',
      ALFAVIEW_API_BASE_URL: 'https://example.com',
      ALFAVIEW_DANGEROUSLY_ALLOW_FULL_ACCESS: 'company',
      ALFAVIEW_TIME_ZONE: 'Asia/Tokyo',
      ALFAVIEW_PERSONAL_DATA: 'omit',
    };
    for (const level of plugin.userConfig.access_level.options) {
      const config = readConfig({ ...shell, ...(await bundleEnv({ ...REQUIRED_VALUES, access_level: level })) }, TOOLS);
      assert.equal(config.level, level);
      assert.deepEqual(config.tools, toolsOfLevel(level).map((tool) => tool.name), level);
      assert.equal(config.baseUrl, PRODUCTION_BASE_URL);
      assert.equal(config.timeZone, DEFAULT_TIME_ZONE);
      assert.equal(config.personalData, manifest.user_config.personal_data.default);
    }
    const values = { ...REQUIRED_VALUES, personal_data: 'omit', time_zone: 'America/New_York' };
    const config = readConfig(await bundleEnv(values), TOOLS);
    assert.deepEqual(
      [config.level, config.personalData, config.timeZone],
      [manifest.user_config.access_level.default, 'omit', 'America/New_York'],
    );
  });

  it('the server of the bundle refuses the level full', async () => {
    const env = await bundleEnv({ ...REQUIRED_VALUES, access_level: 'full' });
    assert.throws(
      () => readConfig(env, TOOLS),
      (error) => error instanceof ConfigError && /ALFAVIEW_DANGEROUSLY_ALLOW_FULL_ACCESS/.test(error.message),
    );
  });

  it('the manifest lists the tools of the default level', () => {
    const level = manifest.user_config.access_level.default;
    assert.deepEqual(
      manifest.tools,
      toolsOfLevel(level).map((tool) => ({ name: tool.name, description: tool.title })),
    );
    assert.equal(manifest.tools_generated, true);
  });

  it('the bundle holds the files of the npm package and each file that the manifest names', () => {
    const files: readonly string[] = BUNDLE_FILES;
    for (const file of files) assert.ok(existsSync(new URL(file, PACKAGE_ROOT)), file);
    for (const file of ['manifest.json', manifest.server.entry_point, manifest.icon]) {
      assert.ok(existsSync(new URL(file, PACKAGE_ROOT)), file);
      assert.ok(files.includes(file.split('/')[0]), file);
    }
    // npm adds package.json, README.md and LICENSE to the files of package.json. The SBOM of the
    // npm package does not describe the bundle, which also holds the runtime dependencies.
    for (const file of [...pkg.files, 'package.json', 'README.md', 'LICENSE', 'LICENSES']) {
      if (file === 'sbom.cdx.json') assert.ok(!files.includes(file), file);
      else assert.ok(files.includes(file), file);
    }
    assert.deepEqual(pngSize(readFileSync(new URL(manifest.icon, PACKAGE_ROOT))), { width: 512, height: 512 });
    const branch = `https://github.com/${repository}/blob/main/`;
    assert.ok(manifest.documentation.startsWith(branch), manifest.documentation);
    assert.ok(existsSync(new URL(manifest.documentation.slice(branch.length), PACKAGE_ROOT)), manifest.documentation);
  });

  it('writes alfaview in lower case', () => {
    assert.doesNotMatch(readText('manifest.json'), /\bAlfaview\b/);
  });
});
