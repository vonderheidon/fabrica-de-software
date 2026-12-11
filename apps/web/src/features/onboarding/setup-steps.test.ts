import { expect, it } from 'vitest';
import type { ToolOptions } from '#contracts';
import { initialSetupStep, setupSteps, unavailableTools } from './setup-steps.js';

it('keeps only the folder and profiles steps in the wizard', () => {
  expect(setupSteps.map(step => step.id)).toEqual(['projects_root', 'profiles']);
});

it('opens on the first step the controller has not confirmed', () => {
  expect(initialSetupStep('projects_root', false)).toBe('projects_root');
  expect(initialSetupStep('profiles', true)).toBe('profiles');
  expect(initialSetupStep(null, true)).toBe('profiles');
});

it('never opens on the removed GitHub step', () => {
  expect(initialSetupStep('github', false)).toBe('projects_root');
  expect(initialSetupStep('github', true)).toBe('profiles');
});

const observation = (states: Partial<Record<'git' | 'gh' | 'omp' | 'maestri', 'observed' | 'unavailable'>>): ToolOptions => {
  const tool = (state: 'observed' | 'unavailable') => ({ state, version: state === 'observed' ? '1.0.0' : null, diagnostic: state === 'observed' ? null : 'TOOL_NOT_FOUND' });
  return {
    tools: { git: tool(states.git ?? 'observed'), gh: tool(states.gh ?? 'observed'), omp: tool(states.omp ?? 'observed'), maestri: tool(states.maestri ?? 'observed') },
    maestri_connection: { state: 'connected', diagnostic: null },
    skills: { state: 'complete', list_version: 1, missing: [], recovery: null },
    observed_at_ms: 1,
  } as ToolOptions;
};

it('lists no tool when everything is available or nothing was read yet', () => {
  expect(unavailableTools(observation({}))).toEqual([]);
  expect(unavailableTools(null)).toEqual([]);
});

it('names the unavailable tools with their display labels', () => {
  expect(unavailableTools(observation({ omp: 'unavailable', gh: 'unavailable' }))).toEqual(['GitHub CLI (gh)', 'OMP']);
});
