import { describe, expect, it } from 'vitest';
import { agentBriefOf } from './agent-brief.js';

const brief = (body: string, authorAssociation: string | null = 'OWNER') => ({ body: `## Agent Brief\n${body}`, authorAssociation });
describe('Agent Brief among the comments of an issue', () => {
  it.each(['OWNER', 'MEMBER', 'COLLABORATOR'])('AC-1: accepts a brief from a %s', association => {
    expect(agentBriefOf([{ body: 'oi', authorAssociation: 'NONE' }, brief('x', association)])).toBe('## Agent Brief\nx');
  });
  it.each(['NONE', 'CONTRIBUTOR', 'FIRST_TIMER', 'FIRST_TIME_CONTRIBUTOR', 'MANNEQUIN', null])('AC-2: ignores a brief from %s', association => {
    expect(agentBriefOf([brief('x', association)])).toBeNull();
  });
  it('AC-2: ignores a brief whose author association was not read', () => {
    expect(agentBriefOf([{ body: '## Agent Brief\nx' }])).toBeNull();
  });
  it('AC-3: the most recent valid brief wins, skipping a newer one without write permission', () => {
    expect(agentBriefOf([brief('antigo'), brief('novo'), brief('intruso', 'NONE'), { body: 'comentário', authorAssociation: 'OWNER' }])).toBe('## Agent Brief\nnovo');
  });
  it('AC-4: no brief when no comment starts with the heading', () => {
    expect(agentBriefOf([{ body: 'Veja o ## Agent Brief acima', authorAssociation: 'OWNER' }, { body: '### Agent Brief\nx', authorAssociation: 'OWNER' }])).toBeNull();
  });
});
