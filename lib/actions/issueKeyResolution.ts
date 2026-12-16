/**
 * Resolves Jira issue keys from GitHub commits, PRs, and branch names.
 *
 * @module actions/issueKeyResolution
 */
import {
  compareCommitsRange,
  findPreviousSuccessfulRunSha,
  findPullRequestsForCommit,
  findPullRequestsForCommitBestEffort,
  getCommitMessage,
  isFromSameRepository,
  listRecentCommitsOnBranch,
  readGitHubAuthFromEnv,
} from '../adapters/github/api';
import type { PullRequestRef } from '../adapters/github/types';
import { textContainsSkipMarker } from '../utils/issueKey';
import { log } from '../utils/logger';

export type IssueKeyParts = {
  title?: string | null;
  branch?: string | null;
  body?: string | null;
  commitMessage?: string | null;
};

type ResolveOptions = {
  resolveKeyFromCommitMessage: boolean;
  resolveKeysFromRecentCommits: number;
  allowRecentCommitScan: boolean;
  skipMarker: string | null;
  /** When true, collect every key from the head commit + linked PRs instead of stopping at the first. */
  collectAll?: boolean;
};

function shouldScanRecentCommits(options: ResolveOptions): boolean {
  return options.allowRecentCommitScan && options.resolveKeysFromRecentCommits > 0;
}

function mergeUnique(into: string[], keys: string[]): string[] {
  const seen = new Set(into);
  for (const key of keys) {
    if (!seen.has(key)) {
      seen.add(key);
      into.push(key);
    }
  }
  return into;
}

type ProvenanceResult = { ok: true; prs: PullRequestRef[] } | { ok: false };

/** Fail closed when PR provenance for a commit cannot be verified (fork guard). */
async function verifyCommitProvenance(
  commitSha: string,
  repository: string
): Promise<ProvenanceResult> {
  const gh = readGitHubAuthFromEnv();
  if (!gh) {
    log.info(`Skipping keys from ${commitSha.slice(0, 7)}: GITHUB_TOKEN not set`);
    return { ok: false };
  }
  try {
    const prs = await findPullRequestsForCommit(gh, commitSha);
    if (prs.some((pr) => !isFromSameRepository(pr, repository))) {
      log.info(`Skipping keys from ${commitSha.slice(0, 7)}: linked to fork PR`);
      return { ok: false };
    }
    return { ok: true, prs };
  } catch (err) {
    log.info(`Skipping keys from ${commitSha.slice(0, 7)}: could not verify PR provenance`, err);
    return { ok: false };
  }
}

async function keysForCommitSha(
  headSha: string,
  headBranch: string,
  extractAll: (parts: IssueKeyParts) => string[],
  resolveKeyFromCommitMessage: boolean,
  collectAll: boolean,
  options: {
    knownCommitMessage?: string | null;
    knownPullRequests?: PullRequestRef[];
    useBranchFallback: boolean;
    skipMarker: string | null;
  }
): Promise<string[]> {
  const gh = readGitHubAuthFromEnv();
  if (!gh) {
    return options.useBranchFallback ? extractAll({ branch: headBranch }) : [];
  }

  let commitMessage: string | null | undefined = options.knownCommitMessage;
  if (commitMessage === undefined) {
    commitMessage = await getCommitMessage(gh, headSha);
  }

  if (options.skipMarker && textContainsSkipMarker(commitMessage ?? '', options.skipMarker)) {
    log.info(`Skip marker in commit ${headSha.slice(0, 7)}; ignoring for issue keys`);
    return [];
  }

  const prs =
    options.knownPullRequests ??
    (await findPullRequestsForCommitBestEffort(gh, headSha));
  if (
    options.skipMarker &&
    prs.some((pr) =>
      [pr.title, pr.body ?? '', pr.headRef].some((t) => textContainsSkipMarker(t, options.skipMarker))
    )
  ) {
    log.info(`Skip marker on a PR linked to ${headSha.slice(0, 7)}; ignoring commit for issue keys`);
    return [];
  }

  const keys: string[] = [];
  if (resolveKeyFromCommitMessage) {
    mergeUnique(keys, extractAll({ commitMessage }));
    if (!collectAll && keys.length > 0) return keys;
  }

  for (const pr of prs) {
    const fromPr = extractAll({
      title: pr.title,
      body: pr.body,
      branch: pr.headRef,
    });
    if (fromPr.length > 0) {
      if (collectAll) mergeUnique(keys, fromPr);
      else return fromPr;
    }
  }

  if (keys.length > 0) return keys;
  if (options.useBranchFallback) {
    return extractAll({ branch: headBranch });
  }
  return [];
}

type ScanResult = { keys: string[]; listFailed: boolean };

async function scanRecentCommitKeys(
  headSha: string,
  headBranch: string,
  repository: string,
  extractAll: (parts: IssueKeyParts) => string[],
  options: ResolveOptions,
  /** Push scans always read commit messages even when resolveKeyFromCommitMessage is false. */
  forceCommitMessages: boolean
): Promise<ScanResult> {
  const resolveFromMessage = forceCommitMessages || options.resolveKeyFromCommitMessage;
  const scanOptions = {
    skipMarker: options.skipMarker,
    useBranchFallback: false,
  };
  const gh = readGitHubAuthFromEnv();
  if (!gh) {
    log.info('GITHUB_TOKEN not set; recent-commit issue key scan skipped');
    return { keys: [], listFailed: true };
  }

  const { commits, ok } = await listRecentCommitsOnBranch(gh, headSha, {
    limit: options.resolveKeysFromRecentCommits,
  });
  if (!ok) {
    return { keys: [], listFailed: true };
  }

  log.info(
    `Scanning ${commits.length} commit(s) on ${headBranch} for issue keys (limit ${options.resolveKeysFromRecentCommits})`
  );

  const keys: string[] = [];
  const seen = new Set<string>();
  for (const commit of commits) {
    const provenance = await verifyCommitProvenance(commit.sha, repository);
    if (!provenance.ok) continue;
    const fromCommit = await keysForCommitSha(
      commit.sha,
      headBranch,
      extractAll,
      resolveFromMessage,
      true,
      {
        ...scanOptions,
        knownCommitMessage: commit.message,
        knownPullRequests: provenance.prs,
      }
    );
    for (const key of fromCommit) {
      if (!seen.has(key)) {
        seen.add(key);
        keys.push(key);
      }
    }
  }

  if (keys.length > 0) return { keys, listFailed: false };

  if (commits.some((c) => c.sha === headSha)) {
    return { keys: [], listFailed: false };
  }

  const headProvenance = await verifyCommitProvenance(headSha, repository);
  if (!headProvenance.ok) {
    return { keys: [], listFailed: false };
  }
  const headKeys = await keysForCommitSha(
    headSha,
    headBranch,
    extractAll,
    resolveFromMessage,
    true,
    { ...scanOptions, knownPullRequests: headProvenance.prs }
  );
  return { keys: headKeys, listFailed: false };
}

/** PR-aware key collection from push webhook commits when branch listing fails. */
async function keysFromPushCommits(
  commits: { sha: string; message: string }[],
  branch: string,
  repository: string,
  extractAll: (parts: IssueKeyParts) => string[],
  options: ResolveOptions
): Promise<string[]> {
  const keys: string[] = [];
  const seen = new Set<string>();
  const scanOptions = {
    skipMarker: options.skipMarker,
    useBranchFallback: false,
  };

  for (const commit of commits) {
    if (!commit.sha) continue;
    const provenance = await verifyCommitProvenance(commit.sha, repository);
    if (!provenance.ok) continue;
    const fromCommit = await keysForCommitSha(
      commit.sha,
      branch,
      extractAll,
      true,
      true,
      {
        ...scanOptions,
        knownCommitMessage: commit.message,
        knownPullRequests: provenance.prs,
      }
    );
    for (const key of fromCommit) {
      if (!seen.has(key)) {
        seen.add(key);
        keys.push(key);
      }
    }
  }
  return keys;
}

/** Resolve issue key(s) for workflow_run (PRs, commit message, branch). */
export async function resolveIssueKeysForWorkflowRun(
  headSha: string,
  headBranch: string,
  repository: string,
  extractAll: (parts: IssueKeyParts) => string[],
  options: ResolveOptions
): Promise<string[]> {
  if (shouldScanRecentCommits(options)) {
    const { keys, listFailed } = await scanRecentCommitKeys(
      headSha,
      headBranch,
      repository,
      extractAll,
      options,
      false
    );
    if (listFailed) {
      const provenance = await verifyCommitProvenance(headSha, repository);
      if (!provenance.ok) return [];
      return keysForCommitSha(
        headSha,
        headBranch,
        extractAll,
        options.resolveKeyFromCommitMessage,
        true,
        {
          skipMarker: options.skipMarker,
          useBranchFallback: false,
          knownPullRequests: provenance.prs,
        }
      );
    }
    return keys;
  }

  return keysForCommitSha(
    headSha,
    headBranch,
    extractAll,
    options.resolveKeyFromCommitMessage,
    options.collectAll ?? false,
    { skipMarker: options.skipMarker, useBranchFallback: true }
  );
}

/**
 * Resolves all issue keys from commits between the previous successful run of the same workflow
 * on `headBranch` and `headSha` (inclusive). Falls back cleanly to recent-commit scan or head
 * commit + linked PRs when no previous successful run exists or GitHub compare cannot diff them.
 */
export async function resolveIssueKeysSinceLastSuccess(
  headSha: string,
  headBranch: string,
  repository: string,
  run: { workflowId?: number; workflowName: string; runId: number },
  extractAll: (parts: IssueKeyParts) => string[],
  options: ResolveOptions
): Promise<string[]> {
  const gh = readGitHubAuthFromEnv();
  if (!gh) {
    log.info('GITHUB_TOKEN not set; since-last-success issue key scan skipped');
    return extractAll({ branch: headBranch });
  }

  const prevSha = await findPreviousSuccessfulRunSha(gh, {
    workflowId: run.workflowId,
    workflowName: run.workflowName,
    branch: headBranch,
    excludeRunId: run.runId,
    headSha,
  });

  if (prevSha) {
    const limit = Math.min(250, Math.max(options.resolveKeysFromRecentCommits || 100, 100));
    const compared = await compareCommitsRange(gh, prevSha, headSha, { limit });
    if (compared.ok && compared.commits.length > 0) {
      log.info(
        `Scanning ${compared.commits.length} commit(s) since previous successful ${run.workflowName} (${prevSha.slice(0, 7)}...${headSha.slice(0, 7)}) on ${headBranch}`
      );
      const keys: string[] = [];
      const seen = new Set<string>();
      for (const commit of compared.commits) {
        const provenance = await verifyCommitProvenance(commit.sha, repository);
        if (!provenance.ok) continue;
        const fromCommit = await keysForCommitSha(
          commit.sha,
          headBranch,
          extractAll,
          options.resolveKeyFromCommitMessage,
          true,
          {
            skipMarker: options.skipMarker,
            useBranchFallback: false,
            knownCommitMessage: commit.message,
            knownPullRequests: provenance.prs,
          }
        );
        for (const key of fromCommit) {
          if (!seen.has(key)) {
            seen.add(key);
            keys.push(key);
          }
        }
      }
      return keys;
    }
  } else {
    log.info(
      `No previous successful ${run.workflowName} run on ${headBranch}; falling back to head/recent key scan`
    );
  }

  return resolveIssueKeysForWorkflowRun(headSha, headBranch, repository, extractAll, {
    ...options,
    collectAll: true,
  });
}

/** Keys from a push webhook (plus API scan when the payload omits commits). */
export async function resolveIssueKeysForPush(
  headSha: string,
  branch: string,
  commitMessagesFromPayload: string[],
  pushCommits: { sha: string; message: string }[],
  repository: string,
  extractAll: (parts: IssueKeyParts) => string[],
  options: ResolveOptions
): Promise<string[]> {
  if (shouldScanRecentCommits(options)) {
    const { keys, listFailed } = await scanRecentCommitKeys(
      headSha,
      branch,
      repository,
      extractAll,
      options,
      true
    );
    if (listFailed) {
      if (pushCommits.length > 0) {
        return keysFromPushCommits(pushCommits, branch, repository, extractAll, options);
      }
      const provenance = await verifyCommitProvenance(headSha, repository);
      if (!provenance.ok) return [];
      return keysForCommitSha(headSha, branch, extractAll, true, true, {
        skipMarker: options.skipMarker,
        useBranchFallback: false,
        knownPullRequests: provenance.prs,
      });
    }
    return keys;
  }

  const fromPayload = extractAll({
    branch,
    commitMessage: commitMessagesFromPayload.join('\n'),
  });
  if (fromPayload.length > 0) return fromPayload;
  return keysForCommitSha(
    headSha,
    branch,
    extractAll,
    options.resolveKeyFromCommitMessage,
    false,
    { skipMarker: options.skipMarker, useBranchFallback: true }
  );
}
