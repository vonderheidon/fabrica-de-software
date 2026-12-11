import { READY_FOR_AGENT_LABEL } from '../../../packages/contracts/src/flow-labels.ts';
import { run } from './run.ts';

const { GITHUB_TOKEN, GITHUB_REPOSITORY, GITHUB_API_URL = 'https://api.github.com', ISSUE_NUMBER } = process.env;
if (!GITHUB_TOKEN || !GITHUB_REPOSITORY || !ISSUE_NUMBER) throw new Error('GITHUB_TOKEN, GITHUB_REPOSITORY e ISSUE_NUMBER são obrigatórios.');

const result = await run({ token: GITHUB_TOKEN, repository: GITHUB_REPOSITORY, apiUrl: GITHUB_API_URL, issueNumber: ISSUE_NUMBER });
if (result.outcome === 'ignored') console.log('Pull request ignorada.');
else {
  console.log(`#${result.issue} (${READY_FOR_AGENT_LABEL}): ${result.outcome}`);
  for (const problem of result.problems) console.log(`- ${problem}`);
}
