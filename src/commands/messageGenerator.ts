import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { GitRepository } from '../git/repository';

/**
 * Reuses VS Code's own commit message generation: the sparkle button an extension (Copilot, or a community one)
 * adds to the Source Control view. VS Code has no API to ask for a message, so this runs the generator's
 * command the way its button would, lets it write into the built-in Git extension's commit input box, reads
 * the message from there and puts the box back as it was.
 */

const SETTING = 'messageGenerator';
const CONTEXT_KEY = 'sourcestudio.canGenerateCommitMessage';
const OWN_ID = 'EventTemple.source-studio';

export interface MessageGenerator {
  command: string;
  title: string;
  extension: string;
  /** The Source Control menu it is on, which decides the argument its command expects. */
  menu: 'scm/inputBox' | 'scm/title';
}

// ------------------------------------------------------------------ the vscode.git API (the parts used here)

interface GitInputBox {
  value: string;
}
interface GitApiRepository {
  readonly rootUri: vscode.Uri;
  readonly inputBox: GitInputBox;
}
interface GitApi {
  getRepository(uri: vscode.Uri): GitApiRepository | null;
  openRepository?(root: vscode.Uri): Promise<GitApiRepository | null>;
}
interface GitExtension {
  getAPI(version: 1): GitApi;
}

async function gitApiRepository(root: string): Promise<GitApiRepository | undefined> {
  const ext = vscode.extensions.getExtension<GitExtension>('vscode.git');
  if (!ext) throw new Error('Generating a commit message needs VS Code\u2019s built-in Git extension, which is disabled.');
  const api = (ext.isActive ? ext.exports : await ext.activate()).getAPI(1);
  const uri = vscode.Uri.file(root);
  const found = api.getRepository(uri);
  if (found && samePath(found.rootUri.fsPath, root)) return found;
  return (await api.openRepository?.(uri)) ?? undefined;
}

function samePath(a: string, b: string): boolean {
  const norm = (p: string) => path.resolve(p).replace(/[\\/]+$/, '');
  return process.platform === 'linux' ? norm(a) === norm(b) : norm(a).toLowerCase() === norm(b).toLowerCase();
}

// ------------------------------------------------------------------ discovery

/** Commit message generators that installed extensions add to the Source Control view. */
export function discoverGenerators(): MessageGenerator[] {
  const found = new Map<string, MessageGenerator>();
  for (const ext of vscode.extensions.all) {
    if (ext.id.toLowerCase() === OWN_ID.toLowerCase()) continue;
    const contributes = ext.packageJSON?.contributes;
    const menus = contributes?.menus;
    if (!menus) continue;
    const commands = new Map<string, { title?: unknown }>(
      (Array.isArray(contributes.commands) ? contributes.commands : []).map((c: { command: string }) => [c.command, c]),
    );
    let nls: Record<string, unknown> | undefined;
    for (const menu of ['scm/inputBox', 'scm/title'] as const) {
      for (const item of Array.isArray(menus[menu]) ? menus[menu] : []) {
        const id = item?.command;
        if (typeof id !== 'string' || found.has(id)) continue;
        let title = commands.get(id)?.title;
        if (typeof title === 'object' && title) title = (title as { value?: unknown }).value;
        if (typeof title !== 'string') continue;
        if (/^%.+%$/.test(title)) {
          nls ??= readNls(ext.extensionPath);
          const localised = nls[title.slice(1, -1)];
          title = typeof localised === 'string' ? localised : (localised as { message?: string } | undefined)?.message ?? title;
        }
        if (isGenerator(title as string)) {
          found.set(id, { command: id, title: title as string, extension: ext.packageJSON.displayName ?? ext.id, menu });
        }
      }
    }
  }
  return [...found.values()];
}

/** "Generate Commit Message", "Create Commit Message", "Auto Commit Message"; not "Generate Message and Commit". */
function isGenerator(title: string): boolean {
  if (!/\bcommit\b/i.test(title) || !/\b(message|msg)\b/i.test(title)) return false;
  return !/\b(and|&)\s+commit\b|\bcommit\s+(and|&)\b|\bpush\b|\bcancel\b|\bstop\b/i.test(title);
}

function readNls(extensionPath: string): Record<string, unknown> {
  try {
    return JSON.parse(fs.readFileSync(path.join(extensionPath, 'package.nls.json'), 'utf8'));
  } catch {
    return {};
  }
}

function configured(): string {
  return vscode.workspace.getConfiguration('sourcestudio.commit').get<string>(SETTING, '').trim();
}

/** Whether a generator is set or installed. Kept in the `sourcestudio.canGenerateCommitMessage` context key too. */
export function canGenerate(): boolean {
  return configured() !== '' || discoverGenerators().length > 0;
}

export function trackAvailability(context: vscode.ExtensionContext): void {
  const update = () => void vscode.commands.executeCommand('setContext', CONTEXT_KEY, canGenerate());
  update();
  context.subscriptions.push(
    vscode.extensions.onDidChange(update),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration(`sourcestudio.commit.${SETTING}`)) update();
    }),
  );
}

// ------------------------------------------------------------------ choosing

/** Asks which generator to use and saves it in user settings. */
export async function chooseGenerator(): Promise<MessageGenerator | undefined> {
  const generators = discoverGenerators();
  if (generators.length === 0) {
    void vscode.window.showInformationMessage(
      'No commit message generator is installed. Install or enable one that adds a Generate Commit Message button to Source Control, such as GitHub Copilot.',
    );
    return undefined;
  }
  const current = configured();
  const picked = await vscode.window.showQuickPick(
    generators.map((g) => ({
      label: g.title,
      description: g.extension,
      detail: g.command === current ? `${g.command} (current)` : g.command,
      generator: g,
    })),
    { placeHolder: 'Which commit message generator should Source Studio use?' },
  );
  if (!picked) return undefined;
  await vscode.workspace.getConfiguration('sourcestudio.commit').update(SETTING, picked.generator.command, vscode.ConfigurationTarget.Global);
  return picked.generator;
}

/** The generator to use: the configured one, else the only one installed, else the user's pick (saved). */
async function resolveGenerator(): Promise<MessageGenerator | undefined> {
  const generators = discoverGenerators();
  const id = configured();
  if (id) return generators.find((g) => g.command === id) ?? { command: id, title: id, extension: id, menu: 'scm/inputBox' };
  if (generators.length === 1) return generators[0];
  return chooseGenerator();
}

// ------------------------------------------------------------------ generating

/**
 * Runs the generator for `repo` and resolves with the message it wrote, or undefined when it wrote nothing
 * (cancelled, or it failed and reported why itself). The generator shows its own progress.
 */
export async function generateCommitMessage(repo: GitRepository): Promise<string | undefined> {
  const generator = await resolveGenerator();
  if (!generator) return undefined;
  const target = await gitApiRepository(repo.root);
  if (!target) throw new Error(`VS Code\u2019s Git extension has not opened ${repo.name}, so its generator cannot write a message for it.`);

  // Arguments as VS Code passes them: the root URI from the commit input box's toolbar, the source control
  // from the view's title bar. The extra `path`/`fsPath` let a title-bar generator that reads a URI find the repository.
  const arg =
    generator.menu === 'scm/inputBox'
      ? target.rootUri
      : { id: 'git', label: 'Git', rootUri: target.rootUri, inputBox: target.inputBox, path: target.rootUri.path, fsPath: target.rootUri.fsPath };

  const previous = target.inputBox.value;
  target.inputBox.value = '';
  try {
    await vscode.commands.executeCommand(generator.command, arg);
    return cleanMessage(target.inputBox.value) || undefined;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/command '.*' not found/i.test(msg)) {
      const choice = await vscode.window.showWarningMessage(
        `The commit message generator "${generator.title}" is not available. Is its extension disabled?`,
        'Choose Another',
      );
      if (choice) await chooseGenerator();
      return undefined;
    }
    throw e;
  } finally {
    target.inputBox.value = previous;
  }
}

/** Normalises line endings and unwraps a message written inside one ``` fence. */
export function cleanMessage(raw: string): string {
  let text = raw.replace(/\r\n?/g, '\n').trim();
  const fenced = /^```[^\n]*\n([\s\S]*?)\n```$/.exec(text);
  if (fenced) text = fenced[1].trim();
  return text;
}
