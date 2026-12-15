/**
 * packages/capabilities/index.mjs —— 能力层入口
 */
export {
  CAPABILITY_STATUSES,
  FEATURE_RELATIONS,
  FEATURE_LAYERS,
  CAPABILITY_FIELDS,
  validateCapability,
  validateFeatureCard,
  createCapability,
  createFeatureCard
} from './contract.mjs';
export {
  DEFAULT_FEATURES_DIR,
  loadFeatureCards,
  createCapabilityRegistry
} from './registry.mjs';
export { DEFAULT_CAPABILITIES } from './definitions.mjs';
export { createAnswerProviderChain } from './answer-providers.mjs';
export {
  MEDIA_TEXT_CAPABILITY_IDS,
  MEDIA_TEXT_SPECS,
  FAILURE_KINDS,
  classifyMediaTextFailure,
  createMediaTextAdapter
} from './media-text.mjs';
export {
  MEDIA_HOOK_EXPRESSION,
  createMediaHarvestRunner,
  createTranscribeRunner,
  createOcrRunner,
  createTranslateRunner,
  createMediaTextRunner
} from './media-text-runners.mjs';
export {
  createIcourse163Bindings,
  runBoundCapability
} from './bindings.mjs';

import { createCapabilityRegistry, loadFeatureCards } from './registry.mjs';
import { DEFAULT_CAPABILITIES } from './definitions.mjs';
import { createAnswerProviderChain } from './answer-providers.mjs';
import {
  MEDIA_TEXT_CAPABILITY_IDS,
  MEDIA_TEXT_SPECS,
  FAILURE_KINDS,
  classifyMediaTextFailure,
  createMediaTextAdapter
} from './media-text.mjs';
import {
  MEDIA_HOOK_EXPRESSION,
  createMediaHarvestRunner,
  createTranscribeRunner,
  createOcrRunner,
  createTranslateRunner,
  createMediaTextRunner
} from './media-text-runners.mjs';
import { createIcourse163Bindings, runBoundCapability } from './bindings.mjs';

/** 预装默认能力 + features/ 功能卡（读 features/，失败时 errors 会明确列出）。 */
export function createDefaultCapabilityRegistry(opts = {}) {
  const { cards = [], ...rest } = opts || {};
  return createCapabilityRegistry({
    capabilities: DEFAULT_CAPABILITIES,
    cards,
    ...rest
  });
}

export default {
  createCapabilityRegistry,
  createDefaultCapabilityRegistry,
  loadFeatureCards,
  DEFAULT_CAPABILITIES,
  createAnswerProviderChain,
  MEDIA_TEXT_CAPABILITY_IDS,
  MEDIA_TEXT_SPECS,
  FAILURE_KINDS,
  classifyMediaTextFailure,
  createMediaTextAdapter,
  MEDIA_HOOK_EXPRESSION,
  createMediaHarvestRunner,
  createTranscribeRunner,
  createOcrRunner,
  createTranslateRunner,
  createMediaTextRunner,
  createIcourse163Bindings,
  runBoundCapability
};
