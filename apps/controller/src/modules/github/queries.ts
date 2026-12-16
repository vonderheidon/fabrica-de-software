const page = 'pageInfo { hasNextPage endCursor }';
const accountFields = 'id login';
const repositoryFields = `id name url isArchived isPrivate owner { ${accountFields} } defaultBranchRef { name }`;
const projectFields = 'id number title url closed owner { __typename ... on User { id login } ... on Organization { id login } }';
export const identityQuery = `query FactoryIdentity { viewer { ${accountFields} } }`;
export const commitIdentityQuery = `query FactoryCommitIdentity { viewer { ${accountFields} databaseId } }`;
export const issueReferenceQuery = 'query FactoryIssueReference($id:ID!) { node(id:$id) { __typename ... on Issue { id number repository { name owner { login } } } } }';
export const queueIssueQuery = `query FactoryQueueIssue($id:ID!) { node(id:$id) { __typename ... on Issue { id number title body state url repository { ${repositoryFields} } assignees(first:100) { nodes { ${accountFields} } ${page} } labels(first:50) { nodes { name } ${page} } blockedBy(first:100) { nodes { id number title url state } ${page} } projectItems(first:100,includeArchived:true) { nodes { id isArchived project { id } } ${page} } } } }`;
export const issueCommentConfirmationQuery = `query FactoryIssueCommentConfirmation($id:ID!) { node(id:$id) { __typename ... on Issue { id repository { id } comments(first:100) { nodes { id body url author { login ... on User { id } ... on Bot { id } } updatedAt authorAssociation } ${page} } } } }`;
export const issueStatusConfirmationQuery = `query FactoryIssueStatusConfirmation($id:ID!) { node(id:$id) { __typename ... on Issue { id repository { id } projectItems(first:100,includeArchived:true) { nodes { id isArchived project { id } } ${page} } } } }`;
export const projectOwnerQuery = 'query FactoryProjectOwner($id:ID!) { node(id:$id) { __typename ... on User { id login } ... on Organization { id login } } }';
export const repositoriesQuery = `query FactoryRepositories($cursor:String) { viewer { repositories(first:100,after:$cursor,affiliations:[OWNER,COLLABORATOR,ORGANIZATION_MEMBER]) { nodes { ${repositoryFields} } ${page} } } }`;
export const repositoryQuery = `query FactoryRepository($owner:String!,$name:String!) { repository(owner:$owner,name:$name) { ${repositoryFields} } }`;
export const branchQuery = `query FactoryBranch($owner:String!,$name:String!,$qualifiedName:String!) { repository(owner:$owner,name:$name) { id ref(qualifiedName:$qualifiedName) { name target { ... on Commit { oid } } } } }`;
export const branchesQuery = `query FactoryBranches($owner:String!,$name:String!,$cursor:String) { repository(owner:$owner,name:$name) { refs(refPrefix:"refs/heads/",first:100,after:$cursor) { nodes { name } ${page} } } }`;
export function projectsQuery(kind: 'user' | 'organization'): string {
  return `query FactoryProjects($login:String!,$cursor:String) { ${kind}(login:$login) { projectsV2(first:100,after:$cursor) { nodes { ${projectFields} } ${page} } } }`;
}
export const repositoryProjectsQuery = `query FactoryRepositoryProjects($id:ID!,$cursor:String) { node(id:$id) { ... on Repository { id projectsV2(first:100,after:$cursor) { nodes { ${projectFields} } ${page} } } } }`;
export const projectQuery = `query FactoryProject($id:ID!) { node(id:$id) { __typename ... on ProjectV2 { ${projectFields} } } }`;
export const fieldsQuery = `query FactoryProjectFields($id:ID!,$cursor:String) { node(id:$id) { ... on ProjectV2 { fields(first:100,after:$cursor) { nodes { __typename ... on ProjectV2Field { id } ... on ProjectV2IterationField { id } ... on ProjectV2MultiSelectField { id } ... on ProjectV2SingleSelectField { id name options { id name } } } ${page} } } } }`;
export const itemsQuery = `query FactoryProjectItems($id:ID!,$cursor:String) { node(id:$id) { ... on ProjectV2 { items(first:100,after:$cursor,orderBy:{field:POSITION,direction:ASC}) { nodes { id isArchived status: fieldValueByName(name:"Status") { ... on ProjectV2ItemFieldSingleSelectValue { optionId field { ... on ProjectV2SingleSelectField { id } } } } content { __typename ... on Issue { id title url updatedAt } ... on PullRequest { id title url } ... on DraftIssue { id title } } } ${page} } } } }`;
export const issueQuery = `query FactoryIssue($owner:String!,$name:String!,$number:Int!) { repository(owner:$owner,name:$name) { issueOrPullRequest(number:$number) { __typename ... on Issue { id number title body state url repository { ${repositoryFields} } labels(first:50) { nodes { name } ${page} } } ... on PullRequest { id number title url } } } }`;
const issueConnection = (operation: string, connection: string, fields: string) => `query ${operation}($id:ID!,$cursor:String) { node(id:$id) { ... on Issue { ${connection}(first:100,after:$cursor) { nodes { ${fields} } ${page} } } } }`;
export const assigneesQuery = issueConnection('FactoryAssignees', 'assignees', accountFields);
export const commentsQuery = issueConnection('FactoryComments', 'comments', 'id body url author { login ... on User { id } ... on Bot { id } } updatedAt authorAssociation');
export const blockersQuery = issueConnection('FactoryBlockers', 'blockedBy', 'id number title url state');
export const membershipsQuery = `query FactoryMemberships($id:ID!,$cursor:String) { node(id:$id) { ... on Issue { projectItems(first:100,after:$cursor,includeArchived:true) { nodes { id isArchived project { id } } ${page} } } } }`;
// Numeric value IDs remain in the connection only for cursor deduplication; numeric values are not fetched.
export const valuesQuery = `query FactoryItemValues($id:ID!,$cursor:String) { node(id:$id) { ... on ProjectV2Item { fieldValues(first:100,after:$cursor) { nodes { __typename ... on ProjectV2ItemFieldSingleSelectValue { id name optionId field { ... on ProjectV2SingleSelectField { id } } } ... on ProjectV2ItemFieldNumberValue { id } } ${page} } } } }`;
export const groupedValuesQuery = valuesQuery
  .replace('FactoryItemValues($id:ID!,$cursor:String)', 'FactoryGroupedValues($ids:[ID!]!)')
  .replace('node(id:$id)', 'nodes(ids:$ids)')
  .replace('... on ProjectV2Item {', 'id __typename ... on ProjectV2Item {')
  .replace('first:100,after:$cursor', 'first:100');
/** The newest comments, enough to find the latest Agent Brief of an issue without reading its whole thread. */
const briefWindow = 30;
const briefComments = 'nodes { body authorAssociation } pageInfo { hasPreviousPage }';
const statusValueFields = 'nodes { __typename ... on ProjectV2ItemFieldSingleSelectValue { id name optionId field { ... on ProjectV2SingleSelectField { id } } } ... on ProjectV2ItemFieldNumberValue { id } }';
const fieldNodes = 'nodes { __typename ... on ProjectV2Field { id } ... on ProjectV2IterationField { id } ... on ProjectV2MultiSelectField { id } ... on ProjectV2SingleSelectField { id name options { id name } } }';
/**
 * One request for the whole authority and scope observation of an issue: the account, the issue with its assignees, blockers, memberships and
 * Status values, and, when `$withProject` is true, the project with its fields. GitHub charges one point for the connections of this tree.
 */
export const issueObservationQuery = `query FactoryIssueObservation($id:ID!,$projectId:ID!,$withProject:Boolean!) {
  viewer { ${accountFields} }
  node(id:$id) { __typename ... on Issue { id number title body state url repository { ${repositoryFields} }
    assignees(first:100) { nodes { ${accountFields} } ${page} }
    labels(first:50) { nodes { name } ${page} }
    blockedBy(first:100) { nodes { id number title url state } ${page} }
    comments(last:${briefWindow}) { ${briefComments} }
    subIssuesSummary { total completed } parent { number title }
    projectItems(first:100,includeArchived:true) { nodes { id isArchived project { id } fieldValues(first:100) { ${statusValueFields} ${page} } } ${page} } } }
  project: node(id:$projectId) @include(if:$withProject) { __typename ... on ProjectV2 { ${projectFields} fields(first:100) { ${fieldNodes} ${page} } } }
}`;
const boardItemStatus = 'id isArchived updatedAt status: fieldValueByName(name:"Status") { ... on ProjectV2ItemFieldSingleSelectValue { optionId field { ... on ProjectV2SingleSelectField { id } } } }';
const boardIssueFields = `id number title body state url updatedAt repository { ${repositoryFields} } assignees(first:10) { nodes { ${accountFields} } ${page} } labels(first:50) { nodes { name } ${page} } blockedBy(first:20) { nodes { id number title url state } ${page} } subIssuesSummary { total completed } parent { number title }`;
const boardSummaryFields = `${boardItemStatus} content { __typename ... on Issue { ${boardIssueFields} } ... on PullRequest { id title url updatedAt } ... on DraftIssue { id title updatedAt } }`;
const boardItemFields = `${boardItemStatus} content { __typename ... on Issue { ${boardIssueFields} comments(last:${briefWindow}) { ${briefComments} } } ... on PullRequest { id title url } ... on DraftIssue { id title } }`;
/** Minimal probe of the board without `Done`: item id, status, archive state and alteration timestamps, 1 point per page. */
export const boardItemsProbeQuery = `query FactoryBoardItemsProbe($id:ID!,$cursor:String) { node(id:$id) { ... on ProjectV2 { items(first:100,after:$cursor,query:"-status:Done",orderBy:{field:POSITION,direction:ASC}) { nodes { ${boardItemStatus} content { __typename ... on Issue { id updatedAt } ... on PullRequest { id title url updatedAt } ... on DraftIssue { id title updatedAt } } } ${page} } } } }`;
/** The board without `Done` and without comments: 100 cards per page with assignees, blockers, labels and body, 3 points per page. */
export const boardItemsSummaryQuery = `query FactoryBoardItemsSummary($id:ID!,$cursor:String) { node(id:$id) { ... on ProjectV2 { items(first:100,after:$cursor,query:"-status:Done",orderBy:{field:POSITION,direction:ASC}) { nodes { ${boardSummaryFields} } ${page} } } } }`;
/** The board without `Done`: 100 cards per page with their assignees, blockers, labels, body and latest comments (for the Agent Brief), 4 points per page. */
export const boardItemsQuery = `query FactoryBoardItems($id:ID!,$cursor:String) { node(id:$id) { ... on ProjectV2 { items(first:100,after:$cursor,query:"-status:Done",orderBy:{field:POSITION,direction:ASC}) { nodes { ${boardItemFields} } ${page} } } } }`;
/** Single issue fields for incremental Board refresh (without comments), 1 point. */
export const boardIssueQuery = `query FactoryBoardIssue($id:ID!) { node(id:$id) { __typename ... on Issue { ${boardIssueFields} } } }`;
/** Newest comments of a single issue to find its latest Agent Brief, 1 point. */
export const issueBriefCommentsQuery = `query FactoryIssueBriefComments($id:ID!) { node(id:$id) { __typename ... on Issue { id comments(last:${briefWindow}) { ${briefComments} } } } }`;
/**
 * The sub-issues of one map or Spec, a single page of 50 with what its card needs (state, labels, assignees and blockers) and nothing else:
 * 3 connections per sub-issue, so 2 points per issue, read with the sync of the Board and only for the open maps and Specs it found.
 */
export const mapChildrenQuery = `query FactoryMapChildren($id:ID!) { node(id:$id) { ... on Issue { subIssues(first:50) { nodes { id number title url state labels(first:20) { nodes { name } ${page} } assignees(first:5) { nodes { ${accountFields} } ${page} } blockedBy(first:20) { nodes { number state } ${page} } } ${page} } } } }`;
/** How many issues the Project has, open or closed, whichever their Status: only the total, 1 point. */
export const projectIssueCountQuery = `query FactoryProjectIssueCount($id:ID!) { node(id:$id) { ... on ProjectV2 { items(first:1,query:"is:issue") { totalCount } } } }`;
/** The most recent `Done` cards by board position, a single page of 20 without comments, 1 point. */
export const boardDoneItemsQuery = `query FactoryBoardDoneItems($id:ID!) { node(id:$id) { ... on ProjectV2 { items(first:20,query:"status:Done",orderBy:{field:POSITION,direction:DESC}) { nodes { ${boardSummaryFields} } ${page} } } } }`;
/** Open issues of a repository, read by Configurar fluxo to offer batch `ready-for-agent` confirmation. */
export const repositoryOpenIssuesQuery = `query FactoryRepositoryOpenIssues($id:ID!,$cursor:String) { node(id:$id) { ... on Repository { id issues(first:50,after:$cursor,states:[OPEN],orderBy:{field:CREATED_AT,direction:ASC}) { nodes { id number title body state url labels(first:50) { nodes { name } ${page} } comments(last:${briefWindow}) { ${briefComments} } subIssuesSummary { total completed } } ${page} } } } }`;
/**
 * What an operator-command mutation asks back (never a separate read): the state its own `beforeSend` and its caller check, in the shape of the
 * observation of the issue (assignees, state, labels, blockers, body for the criteria, and the Status in the Project). A connection that does not
 * fit the first page makes the answer unusable, and the caller reads instead.
 */
const commandIssueFields = `id number title url body state repository { ${repositoryFields} } assignees(first:100) { nodes { ${accountFields} } ${page} } labels(first:50) { nodes { name } ${page} } blockedBy(first:100) { nodes { id number title url state } ${page} }`;
const commandAssignable = `assignable { __typename ... on Issue { ${commandIssueFields} projectItems(first:100,includeArchived:true) { nodes { id isArchived project { id } fieldValues(first:100) { ${statusValueFields} ${page} } } ${page} } } }`;
/** The state of the issue behind a Project item: the writer of "levar para Done" reads it itself, so Done is only ever written for an issue GitHub says is closed. */
export const operatorItemStateQuery = `query FactoryOperatorItemState($id:ID!) { node(id:$id) { __typename ... on ProjectV2Item { content { __typename ... on Issue { id state } } } } }`;
/** The workflows of a Project (the built-in automations): whether "Item closed" is on. Read only when the operator asks (Configurar fluxo, Sincronizar). */
export const projectWorkflowsQuery = `query FactoryProjectWorkflows($id:ID!) { node(id:$id) { __typename ... on ProjectV2 { workflows(first:100) { nodes { name enabled } ${page} } } } }`;
export const operatorAssignMutation = `mutation FactoryOperatorAssign($input:AddAssigneesToAssignableInput!) {
  addAssigneesToAssignable(input:$input) { clientMutationId ${commandAssignable} }
}`;
export const operatorUnassignMutation = `mutation FactoryOperatorUnassign($input:RemoveAssigneesFromAssignableInput!) {
  removeAssigneesFromAssignable(input:$input) { clientMutationId ${commandAssignable} }
}`;
/** The reorder asks back the order of the Project (the first page of its items, in position order): the confirmation of the write and the new positions of the Quadro. */
export const operatorPositionMutation = `mutation FactoryOperatorPosition($input:UpdateProjectV2ItemPositionInput!) {
  updateProjectV2ItemPosition(input:$input) { clientMutationId items(first:100) { nodes { id } ${page} } }
}`;
export const operatorStatusMutation = `mutation FactoryOperatorStatus($input:UpdateProjectV2ItemFieldValueInput!) {
  updateProjectV2ItemFieldValue(input:$input) { clientMutationId projectV2Item { id isArchived project { id }
    status: fieldValueByName(name:"Status") { ... on ProjectV2ItemFieldSingleSelectValue { name optionId field { ... on ProjectV2SingleSelectField { id } } } }
    content { __typename ... on Issue { ${commandIssueFields} } } } }
}`;
