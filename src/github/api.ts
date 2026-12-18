import * as vscode from 'vscode';

export interface RemoteInfo {
  host: string;
  owner: string;
  repo: string;
  /** `https://github.com/owner/repo` */
  webUrl: string;
  /** `https://api.github.com` or `https://ghes.example.com/api/v3` */
  apiUrl: string;
  /** VS Code auth provider: 'github' for github.com, 'github-enterprise' for GHES. */
  authProvider: string;
}

export interface PullRequest {
  number: number;
  title: string;
  url: string;
  draft: boolean;
  headRef: string;
  headSha: string;
  baseRef: string;
  author: string;
  /** True when the head branch lives in a fork. */
  fromFork: boolean;
}

export type CheckState = 'success' | 'failure' | 'pending' | 'none';

export const SCOPES = ['repo'];

/**
 * Parses `git@github.com:owner/repo.git`, `https://github.com/owner/repo(.git)`, `ssh://git@host/owner/repo`.
 * Hosts other than github.com are only accepted when listed in `enterpriseHosts`.
 */
export function parseRemote(url: string, enterpriseHosts: string[] = []): RemoteInfo | undefined {
  const m =
    /^(?:ssh:\/\/)?(?:[\w.-]+@)?([\w.-]+)[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(url.trim()) ??
    /^https?:\/\/(?:[^@/]+@)?([\w.-]+)\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(url.trim());
  if (!m) return undefined;
  const [, host, owner, repo] = m;
  const isDotCom = host.toLowerCase() === 'github.com';
  if (!isDotCom && !enterpriseHosts.some((h) => h.toLowerCase() === host.toLowerCase())) return undefined;
  return {
    host,
    owner,
    repo,
    webUrl: `https://${host}/${owner}/${repo}`,
    apiUrl: isDotCom ? 'https://api.github.com' : `https://${host}/api/v3`,
    authProvider: isDotCom ? 'github' : 'github-enterprise',
  };
}

export class GitHubClient {
  constructor(private readonly token: string, private readonly apiUrl: string) {}

  private async get<T>(path: string): Promise<T> {
    const res = await fetch(`${this.apiUrl}${path}`, {
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'source-studio-vscode',
      },
    });
    if (!res.ok) throw new Error(`GitHub ${res.status} for ${path}`);
    return (await res.json()) as T;
  }

  /** GraphQL endpoint: `https://api.github.com/graphql`, or `https://host/api/graphql` on GitHub Enterprise. */
  private get graphqlUrl(): string {
    return this.apiUrl.endsWith('/api/v3') ? this.apiUrl.replace(/\/api\/v3$/, '/api/graphql') : `${this.apiUrl}/graphql`;
  }

  /**
   * The GitHub avatar of each commit's author, by SHA: a URL when the author's email belongs to a GitHub account,
   * null when it doesn't, and missing when GitHub doesn't have the commit (not pushed). Up to 100 SHAs a call.
   */
  async commitAvatars(owner: string, repo: string, shas: string[]): Promise<Map<string, string | null>> {
    const valid = shas.filter((s) => /^[0-9a-f]{40}$/.test(s)).slice(0, 100);
    const result = new Map<string, string | null>();
    if (!valid.length) return result;
    const fields = valid
      .map((sha, i) => `c${i}: object(oid: "${sha}") { ... on Commit { author { user { avatarUrl(size: 40) } } } }`)
      .join('\n');
    const query = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields} } }`;
    const res = await fetch(this.graphqlUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/json',
        'User-Agent': 'source-studio-vscode',
      },
      body: JSON.stringify({ query, variables: { owner, name: repo } }),
    });
    if (!res.ok) throw new Error(`GitHub ${res.status} for commit avatars`);
    type Node = { author?: { user?: { avatarUrl?: string } | null } | null } | null;
    const body = (await res.json()) as { data?: { repository?: Record<string, Node> | null } };
    const nodes = body.data?.repository;
    if (!nodes) return result;
    valid.forEach((sha, i) => {
      const node = nodes[`c${i}`];
      if (node) result.set(sha, node.author?.user?.avatarUrl ?? null);
    });
    return result;
  }

  async defaultBranch(owner: string, repo: string): Promise<string> {
    const r = await this.get<{ default_branch: string }>(`/repos/${owner}/${repo}`);
    return r.default_branch;
  }

  async openPulls(owner: string, repo: string): Promise<PullRequest[]> {
    type Raw = {
      number: number;
      title: string;
      html_url: string;
      draft: boolean;
      user: { login: string };
      head: { ref: string; sha: string; repo: { full_name: string } | null };
      base: { ref: string };
    };
    const raw = await this.get<Raw[]>(`/repos/${owner}/${repo}/pulls?state=open&per_page=100`);
    return raw.map((p) => ({
      number: p.number,
      title: p.title,
      url: p.html_url,
      draft: p.draft,
      headRef: p.head.ref,
      headSha: p.head.sha,
      baseRef: p.base.ref,
      author: p.user.login,
      fromFork: p.head.repo?.full_name.toLowerCase() !== `${owner}/${repo}`.toLowerCase(),
    }));
  }

  /** Combines check-runs (Actions, apps) and the legacy commit-status API into one verdict. */
  async checks(owner: string, repo: string, ref: string): Promise<CheckState> {
    type Runs = { check_runs: { status: string; conclusion: string | null }[] };
    type Status = { state: 'success' | 'failure' | 'pending' | 'error'; total_count: number };
    const [runs, status] = await Promise.all([
      this.get<Runs>(`/repos/${owner}/${repo}/commits/${ref}/check-runs?per_page=100`),
      this.get<Status>(`/repos/${owner}/${repo}/commits/${ref}/status`),
    ]);
    const states: CheckState[] = runs.check_runs.map((r) => {
      if (r.status !== 'completed') return 'pending';
      return r.conclusion === 'success' || r.conclusion === 'skipped' || r.conclusion === 'neutral' ? 'success' : 'failure';
    });
    if (status.total_count > 0) {
      states.push(status.state === 'success' ? 'success' : status.state === 'pending' ? 'pending' : 'failure');
    }
    if (states.length === 0) return 'none';
    if (states.includes('failure')) return 'failure';
    if (states.includes('pending')) return 'pending';
    return 'success';
  }
}

/** Gets a GitHub session from VS Code's built-in auth. `prompt` shows the consent/sign-in UI if needed. */
export async function getSession(provider: string, prompt: boolean): Promise<vscode.AuthenticationSession | undefined> {
  try {
    return prompt
      ? await vscode.authentication.getSession(provider, SCOPES, { createIfNone: true })
      : await vscode.authentication.getSession(provider, SCOPES, { createIfNone: false, silent: true });
  } catch {
    return undefined; // user cancelled, or provider (e.g. github-enterprise) not configured
  }
}
