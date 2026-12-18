// Builds the extension into a .vsix and installs it into your own VS Code, without publishing anything.
//
//   npm run install-local                      # into VS Code's Default profile
//   npm run install-local -- --profile Work    # into the profile named Work
//   VSCODE_PROFILE=Work npm run install-local  # the same, from the environment
//
// Then run "Developer: Reload Window" in VS Code. The package holds the working tree as it is, uncommitted
// changes included. It replaces any installed copy (including the Marketplace one) of the same version.
import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const args = process.argv.slice(2);
const at = args.indexOf('--profile');
const profile = at >= 0 ? args[at + 1] : process.env.VSCODE_PROFILE;
if (at >= 0 && !profile) fail('--profile needs a profile name, as shown in VS Code under Profiles.');

const { name, version } = JSON.parse(readFileSync('package.json', 'utf8'));
const vsix = join(tmpdir(), `${name}-${version}-local.vsix`);

// The build bundles every dependency into dist/extension.js, so vsce needn't check or ship node_modules.
run('npx', ['--no-install', 'vsce', 'package', '--no-dependencies', '--out', vsix]);
run('code', [...(profile ? ['--profile', profile] : []), '--install-extension', vsix, '--force']);
rmSync(vsix, { force: true });
console.log(`\nInstalled ${name} ${version} into ${profile ? `the ${profile} profile` : 'the Default profile'}. Reload VS Code's window to use it.`);

function run(cmd, cmdArgs) {
  // On Windows npx and code are .cmd scripts, which only run through a shell.
  const r = spawnSync(cmd, cmdArgs, { stdio: 'inherit', shell: process.platform === 'win32' });
  if (r.error?.code === 'ENOENT' && cmd === 'code') {
    fail("The 'code' command wasn't found. In VS Code run \"Shell Command: Install 'code' command in PATH\", then try again.");
  }
  if (r.status !== 0) fail(`${cmd} ${cmdArgs.join(' ')} failed.`);
}

function fail(message) {
  console.error(message);
  process.exit(1);
}
