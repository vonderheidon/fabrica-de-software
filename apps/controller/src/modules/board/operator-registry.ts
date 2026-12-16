import type { Storage } from '../storage/index.js';
import type { OperatorCommandRegistry } from '../github/index.js';
import { projectList } from './context.js';

/**
 * What the GitHub writer of the operator's commands checks by itself, read from persisted state at the moment of the write: the configured
 * account, the registered operation and the Status field and options of the configured GitHub Projects. Nothing a request carries.
 */
export function createOperatorCommandRegistry(storage: Storage): OperatorCommandRegistry {
  return {
    accountId: () => storage.getSettings().account_id,
    isRegistered: (operationId, kinds) => storage.isIssueCommandRegistered(operationId, kinds),
    statusTarget(githubProjectId) {
      for (const project of projectList(storage)) {
        const mapping = storage.getConfiguration(project.id).view.configuration.github_project;
        if (mapping?.id === githubProjectId) return { fieldId: mapping.status_field_id, backlog: mapping.status_option_ids.backlog, ready: mapping.status_option_ids.ready, done: mapping.status_option_ids.delivered };
      }
      return null;
    },
  };
}
