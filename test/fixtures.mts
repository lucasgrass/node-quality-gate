/** Two measurements of the same repository, before and after a change. */
import type { Metrics } from '../template/scripts/quality-gate/types.mts';

export const LLM = 'electron/local-llm/LocalLLMService.js';
export const API_TAB = 'src/components/settings/ApiTab.js';

/** The numbers from the original pipeline's PR comment. */
export const BASELINE: Metrics = {
  coverage: { lines: 7.16, uncovered: 900 },
  duplicatedFragments: 95,
  oversized: { [LLM]: { lines: 1008, bytes: 36385 }, [API_TAB]: { lines: 3064, bytes: 154245 }, 'src/old.js': { lines: 500, bytes: 9000 } },
  ruleViolations: { [LLM]: { complexity: 2, 'max-params': 4 } },
};

export const CURRENT: Metrics = {
  coverage: { lines: 10.42, uncovered: 870 },
  duplicatedFragments: 90,
  oversized: { [LLM]: { lines: 1140, bytes: 42083 }, [API_TAB]: { lines: 3064, bytes: 154245 } },
  ruleViolations: { [LLM]: { complexity: 9, 'max-params': 1 } },
};
