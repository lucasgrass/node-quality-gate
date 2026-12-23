/** Configuration: defaults, validation of quality-gate.config.json and environment overrides. */
import type { Mode } from './types.mts';
import { isRecord } from './util.mts';

export const CONFIG_PATH = 'quality-gate.config.json';
export const BASELINE_PATH = 'quality-gate.baseline.json';
export const REPORT_DIR = 'reports';

/** A rule option (`complexity: 20`) or `true` for rules without options. */
export type QualityRuleOption = number | true;

export type Config = {
  coverage: { lcov: string; tolerance: number };
  patchCoverage: { enabled: boolean; mode: Mode; threshold: number; minLines: number; baseRef: string };
  untestedFiles: { enabled: boolean; mode: Mode };
  newDependencies: { enabled: boolean; mode: Mode; sections: string[] };
  tests: { enabled: boolean; only: Mode; skipped: Mode; changed: Mode; files: string[] };
  typeEscapes: { enabled: boolean; mode: Mode };
  lockfile: { enabled: boolean; mode: Mode };
  /** Rules in `warnOnly` are measured and reported, but never fail the gate. */
  eslint: { command: string; args: string[]; qualityRules: Record<string, QualityRuleOption>; warnOnly: string[] };
  size: { mode: Mode; maxLines: number; maxBytes: number };
  duplication: { mode: Mode; minLines: number; minTokens: number };
  baseline: { loosening: Mode };
  exclude: string[];
};

export const DEFAULT_CONFIG: Config = {
  coverage: { lcov: 'coverage/lcov.info', tolerance: 0.1 },
  patchCoverage: { enabled: true, mode: 'warn', threshold: 80, minLines: 20, baseRef: 'origin/main' },
  untestedFiles: { enabled: true, mode: 'warn' },
  newDependencies: { enabled: true, mode: 'warn', sections: ['dependencies', 'optionalDependencies', 'peerDependencies'] },
  tests: {
    enabled: true,
    only: 'block',
    skipped: 'warn',
    changed: 'warn',
    // The names Vitest, Jest, Cypress and `node --test` look for.
    files: [
      ...['**/*.test.*', '**/*.spec.*', '**/*.cy.*', '**/*-test.*', '**/*_test.*', '**/test-*.*', '**/test.*'],
      ...['**/__tests__/**', '**/__snapshots__/**', '**/test/**', '**/tests/**'],
    ],
  },
  typeEscapes: { enabled: true, mode: 'warn' },
  lockfile: { enabled: true, mode: 'block' },
  eslint: {
    command: 'npx eslint',
    args: ['.'],
    // ESLint's own default for each rule.
    qualityRules: { complexity: 20, 'max-lines-per-function': 50, 'max-params': 3 },
    warnOnly: ['max-lines-per-function', 'max-params'],
  },
  size: { mode: 'block', maxLines: 400, maxBytes: 40_000 },
  duplication: { mode: 'warn', minLines: 10, minTokens: 100 },
  baseline: { loosening: 'block' },
  exclude: ['**/*.test.*', '**/*.spec.*', '**/*.d.ts', '**/__snapshots__/**'],
};

/** Keys earlier versions had. They are ignored with a note, so an old config keeps loading. */
const RETIRED: Record<string, string> = {
  'duplication.tolerance': 'the percentage of duplicated code is no longer compared',
};

export class ConfigError extends Error {}

/** The config in `text` (defaults when null) with the environment overrides applied. Retired keys are added to `notes`. */
export function parseConfig(text: string | null, label: string, notes: string[] = []): Config {
  let config = structuredClone(DEFAULT_CONFIG);
  if (text !== null) {
    let raw: unknown;
    try {
      raw = JSON.parse(text.replace(/^\uFEFF/, ''));
    } catch (error) {
      throw new ConfigError(`${label} is not valid JSON: ${(error as Error).message}`);
    }
    config = resolveConfig(raw, notes);
  }
  const eslintCommand = process.env.QG_ESLINT_COMMAND;
  if (eslintCommand) config.eslint.command = eslintCommand;
  return config;
}

/** Merges user values over the defaults, rejecting unknown keys and wrong types. */
export function resolveConfig(raw: unknown, notes: string[] = []): Config {
  if (!isRecord(raw)) throw new ConfigError('the config must be a JSON object');
  const config = structuredClone(DEFAULT_CONFIG);
  for (const [section, value] of Object.entries(raw)) {
    if (section === '$schema') continue;
    if (section === 'exclude') config.exclude = stringList(value, section);
    else if (isSection(section)) mergeSection(config[section] as Record<string, unknown>, value, { section, notes });
    else throw new ConfigError(`unknown key "${section}"`);
  }
  return config;
}

/** Every setting that differs, as `size.maxLines: 400 -> 9999`. */
export function configDifferences(from: Config, to: Config): string[] {
  const before = flatten(from);
  const after = flatten(to);
  const keys = [...new Set([...before.keys(), ...after.keys()])];
  return keys
    .filter((key) => before.get(key) !== after.get(key))
    .map((key) => `${key}: ${before.get(key) ?? 'not set'} -> ${after.get(key) ?? 'not set'}`);
}

function flatten(value: Record<string, unknown>, prefix = '', result = new Map<string, string>()): Map<string, string> {
  for (const [key, entry] of Object.entries(value)) {
    if (isRecord(entry)) flatten(entry, `${prefix}${key}.`, result);
    else result.set(`${prefix}${key}`, JSON.stringify(entry));
  }
  return result;
}

type Section = Exclude<keyof Config, 'exclude'>;

function isSection(key: string): key is Section {
  return key !== 'exclude' && Object.hasOwn(DEFAULT_CONFIG, key);
}

function mergeSection(target: Record<string, unknown>, value: unknown, { section, notes }: { section: string; notes: string[] }): void {
  if (!isRecord(value)) throw new ConfigError(`"${section}" must be an object`);
  for (const [key, next] of Object.entries(value)) {
    const path = `${section}.${key}`;
    const retired = RETIRED[path];
    if (retired !== undefined) notes.push(`\`${path}\` in the config is ignored: ${retired}. Remove it.`);
    else if (Object.hasOwn(target, key)) target[key] = checkValue(path, target[key], next);
    else throw new ConfigError(`unknown key "${path}"`);
  }
}

function checkValue(path: string, current: unknown, next: unknown): unknown {
  if (Array.isArray(current)) return stringList(next, path);
  if (isRecord(current)) return qualityRules(next, path);
  if (isMode(current)) {
    if (!isMode(next)) throw new ConfigError(`"${path}" must be "warn" or "block"`);
    return next;
  }
  if (typeof next !== typeof current) throw new ConfigError(`"${path}" must be a ${typeof current}`);
  if (typeof next === 'number' && !Number.isFinite(next)) {
    throw new ConfigError(`"${path}" must be a finite number`);
  }
  return next;
}

function isMode(value: unknown): value is Mode {
  return value === 'warn' || value === 'block';
}

function stringList(value: unknown, path: string): string[] {
  if (!Array.isArray(value) || !value.every((item): item is string => typeof item === 'string')) {
    throw new ConfigError(`"${path}" must be an array of strings`);
  }
  return value;
}

function qualityRules(value: unknown, path: string): Record<string, QualityRuleOption> {
  if (!isRecord(value)) throw new ConfigError(`"${path}" must be an object of rule: option`);
  const rules: Record<string, QualityRuleOption> = {};
  for (const [rule, option] of Object.entries(value)) {
    if (option !== true && !(typeof option === 'number' && Number.isFinite(option))) {
      throw new ConfigError(`"${path}.${rule}" must be a number or true`);
    }
    rules[rule] = option;
  }
  return rules;
}
