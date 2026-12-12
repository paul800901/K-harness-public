export const nativeCores = ['codex', 'claude', 'gemini', 'grok', 'deepseek'];
export const modelProviders = [...nativeCores, 'gemma'];
export const componentIds = [
  ...modelProviders,
  'colab',
  'dictation',
  'emma',
  'gptSecretary',
  'external',
  'browser',
  'desktop',
  'google',
  'api',
  'remote',
  'android'
];

// A legacy "all" selection predates both opt-in features.
export const legacyComponents = componentIds.filter(id => id !== 'gptSecretary' && id !== 'external');

// Undefined comes from older servers. Null is a new installation awaiting its first choice.
export const selectionAllows = selection => id => selection === undefined ? legacyComponents.includes(id) : (selection?.includes(id) ?? false);

export const visibleProviders = enabled =>
  modelProviders.filter(id => enabled(id) || (id === 'gemma' && enabled('colab')));

// The unselected component an existing room runs on; null when it is selected (or only its Colab twin could be).
export function roomComponentOf({provider}, enabled) {
  if (!provider || enabled(provider) || (provider === 'gemma' && enabled('colab'))) return null;
  return provider;
}

export function validateComponents(value) {
  if (!Array.isArray(value) || value.some(id => !componentIds.includes(id))) throw Error('元件清單無效。');
  if (value.includes('android') && !value.includes('remote')) throw Error('Android App 需要手機遠端。');
  if (value.includes('gptSecretary') && !value.includes('codex')) throw Error('GPT 秘書需要 Codex。');
  return componentIds.filter(id => value.includes(id));
}
