import {Converter} from 'opencc-js/cn2t';

let convert;

// Script conversion only: no private vocabulary, phrase rewriting, Python or ASR model.
export function normalizeDictationText(text) {
  convert ??= Converter({from: 'cn', to: 'tw'});
  return convert(text);
}
