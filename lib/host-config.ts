import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { get, record, release } from './ownership.ts';
import { INSTRUCTIONS_NAME } from './state-schema.ts';
import type { HostName, State } from '../types/kitto.d.ts';
import { stateHome } from './state-homes.ts';

import { HOST_SPECS } from './hosts/registry.ts';
export interface InstructionPlan {
  name: HostName;
  target: string;
  before: string;
  after: string;
  block: string;
  mode: number | undefined;
}

export const KITTO_BLOCK_BEGIN = '<!-- kitto:begin -->';
export const KITTO_BLOCK_END = '<!-- kitto:end -->';
export const HOST_ADDENDUM_BOUNDARY = '<!-- kitto:host-addendum -->';
const begin = KITTO_BLOCK_BEGIN,
  end = KITTO_BLOCK_END;
const optionalText = async (path: string): Promise<string | null> => {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
};

const hostAddendumBoundary = HOST_ADDENDUM_BOUNDARY;

export function normalizeInstructions(text: unknown): string {
  return String(text)
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n');
}

export function composeInstructions(...sections: unknown[]): string {
  const parts = sections.map((section) => (typeof section === 'string' ? normalizeInstructions(section).trim() : '')).filter(Boolean);
  return parts.length ? `${parts.join(`\n\n${hostAddendumBoundary}\n\n`)}\n` : '';
}

export function hostSkillRoots(state: State): Array<{ name: HostName; source: string; target: string }> {
  return state.agents.map((name) => {
    const spec = HOST_SPECS[name];
    const ownSource = join(state.source, spec.configDir, 'skills');
    const source =
      name === HOST_SPECS.dsh.name && !existsSync(ownSource) ? join(state.source, HOST_SPECS.codex.configDir, 'skills') : ownSource;
    return {
      name,
      source,
      target: join(stateHome(state, spec.homeKey), spec.skillFallbackDir),
    };
  });
}

export async function instructionPlan(state: State): Promise<InstructionPlan[]> {
  const plans: InstructionPlan[] = [];
  const common = await optionalText(join(state.source, 'config/instructions/common.md'));
  if (common === null && state.agents.length > 0) {
    throw new Error('Missing shared instructions: config/instructions/common.md.');
  }
  const reserved = [begin, end, hostAddendumBoundary];
  if (reserved.some((marker) => common?.includes(marker))) throw new Error('Reserved Kitto markers in shared instructions.');
  for (const name of state.agents) {
    const spec = HOST_SPECS[name];
    const addendum = await optionalText(join(state.source, spec.configDir, spec.instructionsFile));
    const home = stateHome(state, spec.homeKey);
    const target = join(home, spec.instructionsFile);
    if (reserved.some((marker) => addendum?.includes(marker))) throw new Error(`Reserved Kitto markers in ${name} instructions.`);
    const stat = await lstat(target).catch((error: NodeJS.ErrnoException): null => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (stat && !stat.isFile()) throw new Error(`Instruction target is not a regular file: ${target}`);
    const before = (await optionalText(target)) || '';
    const start = before.indexOf(begin),
      finish = before.indexOf(end);
    const previous = get(state, 'instructions', name, INSTRUCTIONS_NAME)?.hash;
    const body = composeInstructions(common, addendum);
    const block = body ? `${begin}\n${body}${end}\n` : '';
    let after: string;
    if (start < 0 && finish < 0) {
      if (name === HOST_SPECS.pi.name && block && before.includes(hostAddendumBoundary)) {
        after = block;
      } else {
        after = block ? before + (before && !before.endsWith('\n') ? '\n' : '') + block : before;
      }
    } else {
      if (
        start < 0 ||
        finish < start ||
        before.indexOf(begin, start + begin.length) !== -1 ||
        before.indexOf(end, finish + end.length) !== -1
      )
        throw new Error(`Invalid Kitto block in ${target}. Preserved.`);
      const stop = finish + end.length + (before[finish + end.length] === '\n' ? 1 : 0);
      const current = before.slice(start, stop);
      if (current !== previous && current !== block) throw new Error(`Local changes inside the Kitto block in ${target}. Preserved.`);
      after = before.slice(0, start) + block + before.slice(stop);
    }
    if (name === HOST_SPECS.codex.name && block && existsSync(join(home, 'AGENTS.override.md'))) {
      console.log('Codex AGENTS.override.md takes precedence over the synced AGENTS.md.');
    }
    plans.push({ name, target, before, after, block, mode: stat?.mode });
  }
  return plans;
}

export async function applyInstructions(state: State, plans: InstructionPlan[]): Promise<void> {
  for (const { name, target, before, after, block, mode } of plans) {
    if (after !== before) {
      await mkdir(dirname(target), { recursive: true });
      const temporary = `${target}.${process.pid}.tmp`;
      try {
        await writeFile(temporary, after, { flag: 'wx', mode: mode ?? 0o600 });
        if (((await optionalText(target)) || '') !== before) throw new Error(`Instructions changed during sync: ${target}`);
        await rename(temporary, target);
      } finally {
        await rm(temporary, { force: true });
      }
    }
    if (block) record(state, 'instructions', name, INSTRUCTIONS_NAME, block);
    else release(state, 'instructions', name, INSTRUCTIONS_NAME);
  }
}
