import { spawn } from 'node:child_process';
import * as vscode from 'vscode';
import { GitRepository } from '../git/repository';

/**
 * Runs the user's `sourcestudio.commit.messageCommand` in a shell at the repository root and resolves with the
 * commit message it prints. The staged diff is piped to its stdin, so a tool that reads stdin (an LLM CLI, say)
 * works without the command having to run `git diff --cached` itself.
 *
 * Rejects when the command exits non-zero, prints nothing, or is cancelled.
 */
export async function generateCommitMessage(
  repo: GitRepository,
  command: string,
  token: vscode.CancellationToken,
): Promise<string> {
  const diff = await repo.stagedDiff();
  const stdout = await new Promise<string>((resolve, reject) => {
    const child = spawn(command, {
      cwd: repo.root,
      shell: true,
      windowsHide: true,
      env: {
        ...process.env,
        SOURCESTUDIO_REPO_ROOT: repo.root,
        SOURCESTUDIO_BRANCH: repo.status.head,
      },
    });

    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (b: Buffer) => out.push(b));
    child.stderr.on('data', (b: Buffer) => err.push(b));
    // A command that ignores stdin closes the pipe early; that is not an error.
    child.stdin.on('error', () => undefined);

    const cancel = token.onCancellationRequested(() => child.kill());
    child.on('error', (e) => {
      cancel.dispose();
      reject(e);
    });
    child.on('close', (code, signal) => {
      cancel.dispose();
      if (token.isCancellationRequested) return reject(new vscode.CancellationError());
      if (code !== 0) {
        const stderr = Buffer.concat(err).toString('utf8').trim();
        const why = signal ? `was killed by ${signal}` : `exited with code ${code}`;
        return reject(new Error(`Commit message command ${why}${stderr ? `: ${stderr}` : '.'}`));
      }
      resolve(Buffer.concat(out).toString('utf8'));
    });

    child.stdin.end(diff);
  });

  const message = cleanMessage(stdout);
  if (!message) throw new Error('Commit message command printed nothing.');
  return message;
}

/** Normalises line endings, drops ANSI colour codes and unwraps a message printed inside one ``` fence. */
export function cleanMessage(raw: string): string {
  let text = raw
    .replace(/\r\n?/g, '\n')
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .trim();
  const fenced = /^```[^\n]*\n([\s\S]*?)\n```$/.exec(text);
  if (fenced) text = fenced[1].trim();
  return text;
}
