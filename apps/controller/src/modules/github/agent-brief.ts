/** Authors GitHub reports as able to write to the repository: owner, member (of the owning organization) and collaborator. */
const writers: ReadonlySet<string> = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const heading = /^## Agent Brief[ \t]*(?:\r?\n|$)/;

/** The most recent comment (in order of publication) that opens with `## Agent Brief` and whose author can write to the repository; its whole text, or null. */
export function agentBriefOf(comments: readonly { body: string; authorAssociation?: string | null | undefined }[]): string | null {
  for (let index = comments.length - 1; index >= 0; index--) {
    const comment = comments[index]!;
    if (heading.test(comment.body) && comment.authorAssociation != null && writers.has(comment.authorAssociation)) return comment.body;
  }
  return null;
}
