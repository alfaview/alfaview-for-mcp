// SPDX-FileCopyrightText: 2026 alfaview Video Conferencing Systems GmbH & Co. KG
// SPDX-License-Identifier: MIT

// The server.json of the MCP Registry. A registry client installs and configures the npm package
// from it, so its values must agree with package.json and with the configuration of the server.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { ConfigError, readConfig } from '../src/config.ts';
import { ACCESS_LEVELS } from '../src/levels.ts';
import { SERVER_VERSION, TOOLS } from '../src/server.ts';
import { readPersonalDataMode } from '../src/shared/personalData.ts';

/** An entry of `environmentVariables` in server.json. */
type EnvironmentVariable = {
  name: string;
  description: string;
  isRequired: boolean;
  isSecret: boolean;
  default?: string;
  choices?: string[];
};

const PACKAGE_ROOT = new URL('../', import.meta.url);

/**
 * The level full and its confirmation variable. The entry leaves both out, as the Claude Code
 * plugin does, so that no registry client offers the level full. A user sets it by hand.
 */
const FULL_LEVEL = 'full';
const FULL_CONFIRMATION = 'ALFAVIEW_DANGEROUSLY_ALLOW_FULL_ACCESS';

/** Returns the text of a file, from its path in the package. */
function readText(path: string): string {
  return readFileSync(new URL(path, PACKAGE_ROOT), 'utf8');
}

const pkg = JSON.parse(readText('package.json'));
const server = JSON.parse(readText('server.json'));
const variables: EnvironmentVariable[] = server.packages[0].environmentVariables;

/** The smallest environment with which the server starts. */
const MINIMAL_ENV: Readonly<Record<string, string>> = {
  ALFAVIEW_COMPANY_ID: 'company-1',
  ALFAVIEW_CLIENT_ID: 'client-1',
  ALFAVIEW_API_KEY: 'key-1',
};

/** Returns whether readConfig accepts `env`. */
function starts(env: Record<string, string>): boolean {
  try {
    readConfig(env, TOOLS);
    return true;
  } catch (error) {
    if (error instanceof ConfigError) return false;
    throw error;
  }
}

/** Returns the name of each variable that readConfig reads from `env`. */
function variablesRead(env: Record<string, string>): string[] {
  const read = new Set<string>();
  const recorder = new Proxy(env, {
    get(target, name, receiver) {
      if (typeof name === 'string') read.add(name);
      return Reflect.get(target, name, receiver);
    },
  });
  starts(recorder);
  return [...read];
}

describe('server.json', () => {
  it('names the npm package and the version of package.json', () => {
    assert.equal(server.name, pkg.mcpName);
    assert.match(server.name, /^com\.alfaview\/[a-zA-Z0-9._-]+$/);
    assert.equal(server.version, pkg.version);
    assert.equal(server.version, SERVER_VERSION);
    assert.equal(server.description, pkg.description);
    assert.ok(server.description.length <= 100, `${server.description.length} characters`);
    assert.deepEqual(server.repository, {
      url: pkg.repository.url.replace(/\.git$/, ''),
      source: 'github',
    });
    assert.equal(server.packages.length, 1);
    const [entry] = server.packages;
    assert.equal(entry.registryType, 'npm');
    assert.equal(entry.identifier, pkg.name);
    assert.equal(entry.version, pkg.version);
    assert.deepEqual(entry.transport, { type: 'stdio' });
    // A registry client starts the package with npx, which runs the only bin of a package.
    assert.equal(Object.keys(pkg.bin).length, 1);
  });

  it('lists each variable of the configuration once, except the confirmation of the level full', () => {
    const names = variables.map((variable) => variable.name);
    assert.equal(new Set(names).size, names.length, names.join(', '));
    const full = { ...MINIMAL_ENV, ALFAVIEW_ACCESS_LEVEL: FULL_LEVEL, [FULL_CONFIRMATION]: 'company-1' };
    const read = new Set([...variablesRead({}), ...variablesRead(MINIMAL_ENV), ...variablesRead(full)]);
    assert.deepEqual(
      [...names, FULL_CONFIRMATION].sort(),
      [...read].filter((name) => name.startsWith('ALFAVIEW_')).sort(),
    );
    // The server reads this variable only to refuse the value 0, so it is no setting of an entry.
    assert.deepEqual(
      [...read].filter((name) => !names.includes(name) && name !== FULL_CONFIRMATION),
      ['NODE_TLS_REJECT_UNAUTHORIZED'],
    );
  });

  it('marks as required each variable without which the server does not start', () => {
    assert.ok(starts({ ...MINIMAL_ENV }));
    for (const variable of variables) {
      const env: Record<string, string> = { ...MINIMAL_ENV };
      delete env[variable.name];
      assert.equal(variable.isRequired, !starts(env), variable.name);
    }
  });

  it('marks only the API key as a secret', () => {
    for (const variable of variables) {
      assert.equal(typeof variable.isRequired, 'boolean', variable.name);
      assert.equal(typeof variable.isSecret, 'boolean', variable.name);
      assert.ok(variable.description.length > 0, variable.name);
    }
    const secrets = variables.filter((variable) => variable.isSecret).map((variable) => variable.name);
    assert.deepEqual(secrets, ['ALFAVIEW_API_KEY']);
  });

  it('gives as a default the value that the server uses without the variable', () => {
    const unset = readConfig(MINIMAL_ENV, TOOLS);
    const defaults = variables.filter((variable) => variable.default !== undefined);
    assert.deepEqual(Object.fromEntries(defaults.map((variable) => [variable.name, variable.default])), {
      ALFAVIEW_ACCESS_LEVEL: unset.level,
      ALFAVIEW_TIME_ZONE: unset.timeZone,
      ALFAVIEW_PERSONAL_DATA: unset.personalData,
      ALFAVIEW_API_BASE_URL: unset.baseUrl,
    });
    for (const variable of defaults) {
      const config = readConfig({ ...MINIMAL_ENV, [variable.name]: variable.default! }, TOOLS);
      assert.deepEqual(config, unset, variable.name);
    }
  });

  it('offers as choices each value that the server takes, except the level full', () => {
    const listed = variables.filter((variable) => variable.choices !== undefined);
    assert.deepEqual(listed.map((variable) => variable.name), ['ALFAVIEW_ACCESS_LEVEL', 'ALFAVIEW_PERSONAL_DATA']);
    for (const variable of listed) assert.ok(variable.choices!.includes(variable.default!), variable.name);

    const levels = listed[0]!.choices!;
    assert.deepEqual(levels, ACCESS_LEVELS.filter((level) => level !== FULL_LEVEL));
    for (const level of levels) {
      assert.equal(readConfig({ ...MINIMAL_ENV, ALFAVIEW_ACCESS_LEVEL: level }, TOOLS).level, level);
    }
    const plugin = JSON.parse(readText('plugins/alfaview-mcp/.claude-plugin/plugin.json'));
    assert.deepEqual(levels, plugin.userConfig.access_level.options);
    assert.equal(listed[0]!.default, plugin.userConfig.access_level.default);

    const modes = listed[1]!.choices!;
    const refused = readPersonalDataMode('another value');
    assert.ok('problem' in refused);
    assert.deepEqual(/must be (.+), or empty for \w+\.$/.exec(refused.problem)?.[1]?.split(/, | or /), modes);
    for (const mode of modes) {
      assert.equal(readConfig({ ...MINIMAL_ENV, ALFAVIEW_PERSONAL_DATA: mode }, TOOLS).personalData, mode);
    }
  });

  it('writes alfaview in lower case', () => {
    assert.doesNotMatch(readText('server.json'), /\bAlfaview\b/);
  });
});
