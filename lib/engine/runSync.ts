/**
 * Orchestrates a single GitHub event: resolve issue keys, match rules, run actions.
 *
 * @module engine/runSync
 */
import {
  findPullRequestsForCommit,
  findPullRequestsForCommitBestEffort,
  getCommitMessage,
  getPullRequest,
  isFromSameRepository,
  readGitHubAuthFromEnv,
} from '../adapters/github/api';
import {
  explainIssueNotFound,
  getIssueStatusName,
  JiraIssueNotFoundError,
  missingJiraCredentials,
  readJiraConfigFromEnv,
} from '../adapters/jira/client';
import { executeAction } from '../actions/executeAction';
import {
  resolveIssueKeysForPush,
  resolveIssueKeysForWorkflowRun,
  resolveIssueKeysSinceLastSuccess,
} from '../actions/issueKeyResolution';
import type { CompiledSyncConfig } from '../config/compileConfig';
import { createIssueKeyExtractor, textContainsSkipMarker } from '../utils/issueKey';
import { log } from '../utils/logger';
import { eventMatchingRules, findMatchingRule } from './matchRule';
import type {
  CheckRunContext,
  CheckSuiteContext,
  PullRequestContext,
  PullRequestReviewContext,
  SyncEventContext,
  WorkflowRunContext,
} from './types';

const TERMINAL_CONCLUSIONS = new Set([
  'success',
  'failure',
  'cancelled',
  'timed_out',
  'action_required',
  'neutral',
  'skipped',
  'stale',
  'startup_failure',
]);

function shouldProcessTerminalConclusion(
  label: string,
  conclusion: string | null,
  action: string
): boolean {
  if (action !== 'completed') {
    log.info(`${label} action "${action}" not handled; skipping`);
    return false;
  }
  if (conclusion == null || conclusion === '') {
    log.info(`${label} has no conclusion yet; skipping`);
    return false;
  }
  if (!TERMINAL_CONCLUSIONS.has(conclusion)) {
    log.info(`${label} conclusion "${conclusion}" not handled; skipping`);
    return false;
  }
  return true;
}

function shouldProcessWorkflowRun(ctx: WorkflowRunContext): boolean {
  return shouldProcessTerminalConclusion('workflow_run', ctx.conclusion, 'completed');
}

function shouldProcessCheck(ctx: CheckSuiteContext | CheckRunContext): boolean {
  return shouldProcessTerminalConclusion(ctx.event, ctx.conclusion, ctx.action);
}

/** Fills `pr` on PR comments: the `issue_comment` payload only carries the PR number. */
async function withPullRequest(ctx: SyncEventContext): Promise<SyncEventContext> {
  if (ctx.event !== 'issue_comment' || ctx.pr || ctx.pullRequestNumber == null) return ctx;
  const gh = readGitHubAuthFromEnv();
  if (!gh) {
    log.info('GITHUB_TOKEN not set; PR comment handled without PR details');
    return ctx;
  }
  return { ...ctx, pr: await getPullRequest(gh, ctx.pullRequestNumber) };
}

function skipTextsForPullRequest(ctx: PullRequestContext | PullRequestReviewContext): string[] {
  return [ctx.pr.title, ctx.pr.body ?? '', ctx.pr.headRef];
}

async function skipTextsForSha(headSha: string, headBranch: string): Promise<string[]> {
  const texts: string[] = [headBranch];
  const gh = readGitHubAuthFromEnv();
  if (!gh) return texts;

  const prs = await findPullRequestsForCommitBestEffort(gh, headSha);
  for (const pr of prs) {
    texts.push(pr.title, pr.body ?? '', pr.headRef);
  }

  try {
    texts.push((await getCommitMessage(gh, headSha)) ?? '');
  } catch (err) {
    log.info('Could not read commit message for skip-marker check', err);
  }

  return texts;
}

async function skipTextsForContext(ctx: SyncEventContext): Promise<string[]> {
  switch (ctx.event) {
    case 'pull_request':
    case 'pull_request_review':
      return skipTextsForPullRequest(ctx);
    case 'workflow_run':
      return skipTextsForSha(ctx.headSha, ctx.headBranch);
    case 'check_suite':
    case 'check_run':
      return skipTextsForSha(ctx.headSha, ctx.headBranch);
    case 'deployment_status':
      return skipTextsForSha(ctx.headSha, ctx.ref.replace(/^refs\/heads\//, ''));
    case 'issue_comment':
      return [
        ctx.body,
        ctx.pr?.title ?? '',
        ctx.pr?.body ?? '',
        ctx.pr?.headRef ?? '',
      ];
    case 'push':
      return [...ctx.commitMessages, ctx.ref];
    case 'release':
      return [ctx.tagName, ctx.releaseName];
    case 'merge_group':
      return [ctx.commitMessage, ctx.headRef, ctx.baseRef];
    default:
      return [];
  }
}

function issueKeyResolveOptions(
  compiled: CompiledSyncConfig,
  allowRecentCommitScan: boolean,
  headOnly = false,
  collectAll = false
) {
  return {
    resolveKeyFromCommitMessage: compiled.options.resolveKeyFromCommitMessage,
    resolveKeysFromRecentCommits: headOnly ? 0 : compiled.options.resolveKeysFromRecentCommits,
    allowRecentCommitScan: headOnly ? false : allowRecentCommitScan,
    skipMarker: compiled.options.skipMarker,
    collectAll,
  };
}

function allowRecentCommitScanForContext(ctx: SyncEventContext): boolean {
  // Feature-branch `push` events resolve keys from branch name / payload; recent-commit scan is for deploy/check runs.
  if (ctx.event === 'deployment_status') return true;
  if (ctx.event === 'check_suite' || ctx.event === 'check_run') return true;
  if (ctx.event === 'workflow_run') return ctx.runEvent === 'push';
  return false;
}

async function resolveIssueKeys(
  compiled: CompiledSyncConfig,
  ctx: SyncEventContext,
  opts: { headOnly?: boolean; sinceLastSuccess?: boolean; collectAll?: boolean } = {}
): Promise<string[]> {
  const headOnly = opts.headOnly ?? false;
  const sinceLastSuccess = opts.sinceLastSuccess ?? false;
  const collectAll = opts.collectAll ?? false;
  const keyExtractor = createIssueKeyExtractor(compiled.issueKeyPattern);
  const allowRecent = allowRecentCommitScanForContext(ctx) && !headOnly;

  if (ctx.event === 'workflow_run' && sinceLastSuccess && !headOnly) {
    return resolveIssueKeysSinceLastSuccess(
      ctx.headSha,
      ctx.headBranch,
      ctx.repository,
      {
        workflowId: ctx.workflowId,
        workflowName: ctx.workflowName,
        runId: ctx.runId,
      },
      (parts) => keyExtractor.extractAll(parts),
      issueKeyResolveOptions(compiled, allowRecent, false, true)
    );
  }

  if (
    ctx.event === 'workflow_run' ||
    ctx.event === 'check_suite' ||
    ctx.event === 'check_run' ||
    ctx.event === 'deployment_status'
  ) {
    const branch =
      ctx.event === 'deployment_status'
        ? ctx.ref.replace(/^refs\/heads\//, '')
        : ctx.headBranch;
    return resolveIssueKeysForWorkflowRun(
      ctx.headSha,
      branch,
      ctx.repository,
      (parts) => keyExtractor.extractAll(parts),
      issueKeyResolveOptions(compiled, allowRecent, headOnly, collectAll)
    );
  }

  if (ctx.event === 'push') {
    const branch = ctx.ref.replace(/^refs\/heads\//, '');
    return resolveIssueKeysForPush(
      ctx.headSha,
      branch,
      ctx.commitMessages,
      ctx.commits,
      ctx.repository,
      (parts) => keyExtractor.extractAll(parts),
      issueKeyResolveOptions(compiled, allowRecent, headOnly)
    );
  }

  if (ctx.event === 'issue_comment') {
    if (ctx.pr) {
      return keyExtractor.extractAll({
        title: ctx.pr.title,
        branch: ctx.pr.headRef,
        body: `${ctx.body}\n${ctx.pr.body ?? ''}`,
      });
    }
    return keyExtractor.extractAll({ body: ctx.body });
  }

  if (ctx.event === 'release') {
    return keyExtractor.extractAll({
      title: ctx.releaseName,
      body: ctx.tagName,
    });
  }

  if (ctx.event === 'merge_group') {
    return keyExtractor.extractAll({ commitMessage: ctx.commitMessage, branch: ctx.headRef });
  }

  if (ctx.event === 'pull_request' || ctx.event === 'pull_request_review') {
    return keyExtractor.extractAll({
      title: ctx.pr.title,
      branch: ctx.pr.headRef,
      body: ctx.pr.body,
    });
  }

  return [];
}

async function syncOneIssue(
  compiled: CompiledSyncConfig,
  ctx: SyncEventContext,
  jira: NonNullable<ReturnType<typeof readJiraConfigFromEnv>>,
  issueKey: string,
  /** When set, comment-only rules and head-scoped noise comments use these keys only. */
  commentHeadKeysOnly: Set<string> | null,
  /** First head key for enforcing per-rule `issueKeys: 'head-only'` when multiple keys are scanned. */
  headOnlyPrimaryKey: string | null
): Promise<boolean> {
  let jiraStatus: string | null;
  try {
    jiraStatus = await getIssueStatusName(jira, issueKey);
  } catch (err) {
    if (err instanceof JiraIssueNotFoundError) {
      log.annotate('warning', `${issueKey} not updated: Jira answered 404. ${await explainIssueNotFound(jira, issueKey)}`);
      return false;
    }
    throw err;
  }

  const rule = findMatchingRule(compiled.built, ctx, jiraStatus);
  if (!rule) {
    log.info(`No rule matched (${ctx.event}) for ${issueKey}`);
    return false;
  }

  if (
    rule.issueKeys === 'head-only' &&
    headOnlyPrimaryKey !== null &&
    issueKey !== headOnlyPrimaryKey
  ) {
    log.info(`Skipping head-only rule "${rule.name}" for ${issueKey}`);
    return false;
  }

  if (
    rule.then.kind === 'comment' &&
    commentHeadKeysOnly &&
    !commentHeadKeysOnly.has(issueKey)
  ) {
    log.info(
      `Skipping comment rule "${rule.name}" for ${issueKey} (comments use deploy head keys, not recent-commit scan)`
    );
    return false;
  }

  log.info(`Rule: ${rule.name} [${rule.id}] → ${issueKey}`);
  await executeAction(rule.then, {
    jira,
    compiled,
    issueKey,
    event: ctx,
    jiraStatus,
    commentHeadKeysOnly,
  });
  return true;
}

/** Entry for one parsed webhook: may update zero or more Jira issues. */
export async function runSyncForContext(
  compiled: CompiledSyncConfig,
  eventCtx: SyncEventContext
): Promise<void> {
  const ctx = await withPullRequest(eventCtx);

  if (ctx.event === 'pull_request' || ctx.event === 'pull_request_review') {
    if (!isFromSameRepository(ctx.pr, ctx.repository)) {
      log.info('Skipping fork pull request');
      return;
    }
  }

  if (ctx.event === 'issue_comment' && ctx.pr && !isFromSameRepository(ctx.pr, ctx.repository)) {
    log.info('Skipping fork pull request comment');
    return;
  }

  if (ctx.event === 'workflow_run' && !shouldProcessWorkflowRun(ctx)) {
    return;
  }

  if ((ctx.event === 'check_suite' || ctx.event === 'check_run') && !shouldProcessCheck(ctx)) {
    return;
  }

  if (ctx.event === 'workflow_run' || ctx.event === 'check_suite' || ctx.event === 'check_run') {
    const gh = readGitHubAuthFromEnv();
    if (gh) {
      let prs;
      try {
        prs = await findPullRequestsForCommit(gh, ctx.headSha);
      } catch (err) {
        log.info(`Could not verify pull request provenance for ${ctx.headSha.slice(0, 7)}; skipping`, err);
        return;
      }
      if (prs.some((pr) => !isFromSameRepository(pr, gh.repository))) {
        log.info(`Skipping ${ctx.event} linked to a fork pull request`);
        return;
      }
      // Older PR runs are not cancelled and can finish after the latest commit's run.
      const open = prs.filter((pr) => pr.state === 'open' && pr.headSha);
      if (
        ctx.event === 'workflow_run' &&
        ctx.runEvent.startsWith('pull_request') &&
        open.length > 0 &&
        open.every((pr) => pr.headSha !== ctx.headSha)
      ) {
        log.info(`Skipping ${ctx.workflowName} result for ${ctx.headSha.slice(0, 7)}: the pull request has newer commits`);
        return;
      }
    }
  }

  const candidateRules = eventMatchingRules(compiled.built, ctx);
  const useSinceLastSuccess =
    ctx.event === 'workflow_run' && candidateRules.some((r) => r.issueKeys === 'since-last-success');
  const allHeadOnly =
    candidateRules.length > 0 && candidateRules.every((r) => r.issueKeys === 'head-only');
  const anyAllMatching = candidateRules.some(
    (r) => r.issueKeys === 'all-matching' || r.issueKeys === 'since-last-success'
  );
  const anyHeadOnly = candidateRules.some((r) => r.issueKeys === 'head-only');

  const marker = compiled.options.skipMarker;
  const perCommitSkipResolution =
    useSinceLastSuccess ||
    (!allHeadOnly &&
      compiled.options.resolveKeysFromRecentCommits > 0 &&
      allowRecentCommitScanForContext(ctx));
  if (marker && !perCommitSkipResolution) {
    const texts = await skipTextsForContext(ctx);
    if (texts.some((t) => textContainsSkipMarker(t, marker))) {
      log.info(`Skip marker "${marker}" present; skipping`);
      return;
    }
  }

  const issueKeys = await resolveIssueKeys(compiled, ctx, {
    headOnly: allHeadOnly,
    sinceLastSuccess: useSinceLastSuccess,
    collectAll: anyAllMatching || compiled.options.processAllMatchingIssueKeys,
  });

  if (issueKeys.length === 0) {
    log.info(`No ${compiled.projectKey} issue key for event`);
    return;
  }

  let keysToProcess = issueKeys;
  const processAll =
    anyAllMatching ||
    (!allHeadOnly &&
      (compiled.options.processAllMatchingIssueKeys ||
        (compiled.options.resolveKeysFromRecentCommits > 0 &&
          allowRecentCommitScanForContext(ctx))));
  if (!processAll && keysToProcess.length > 1) {
    keysToProcess = [keysToProcess[0]!];
  }

  log.info(
    `Issue keys for ${ctx.event} (${keysToProcess.length}${keysToProcess.length !== issueKeys.length ? ` of ${issueKeys.length}` : ''}): ${keysToProcess.join(', ')}`
  );

  let commentHeadKeysOnly: Set<string> | null = null;
  let headOnlyPrimaryKey: string | null = null;
  if (keysToProcess.length > 1 && (perCommitSkipResolution || anyHeadOnly)) {
    const headKeys = await resolveIssueKeys(compiled, ctx, { headOnly: true });
    commentHeadKeysOnly = new Set(headKeys);
    headOnlyPrimaryKey = headKeys[0] ?? '';
    if (headKeys.length > 0) {
      log.info(`Jira comments (comment rules and skipped/no-transition) use head key(s): ${headKeys.join(', ')}`);
    }
  }

  const jira = readJiraConfigFromEnv();
  if (!jira) {
    log.annotate(
      'warning',
      `${keysToProcess.join(', ')} not updated: Jira credentials missing (${missingJiraCredentials().join(', ')}). ` +
        'Pass them as the jira-* inputs; secrets stored on a GitHub environment also need `environment:` on the job.'
    );
    return;
  }

  let matched = 0;
  let noRule = 0;
  let failed = 0;

  for (const issueKey of keysToProcess) {
    try {
      if (await syncOneIssue(compiled, ctx, jira, issueKey, commentHeadKeysOnly, headOnlyPrimaryKey)) {
        matched += 1;
      } else {
        noRule += 1;
      }
    } catch (err) {
      if (err instanceof JiraIssueNotFoundError) {
        log.info(`Issue ${issueKey} not found; skipping`);
        noRule += 1;
        continue;
      }
      failed += 1;
      log.error(`Jira sync failed for ${issueKey}`, err);
      if (compiled.options.failOnJiraError) throw err;
    }
  }

  log.info(`Sync summary: ${matched} rule(s) applied, ${noRule} skipped (no rule/status), ${failed} failed`);
}
