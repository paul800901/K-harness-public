export const defaultGptVoiceSettings = Object.freeze({
  voice: null,
  pace: 'normal',
  delivery: 'steady',
  acknowledgement: null,
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true
});

export function validateGptVoiceSettings(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length)
    throw Error('GPT 秘書語音設定格式無效。');
  for (const [key, value] of Object.entries(patch)) {
    let valid;
    switch (key) {
      case 'voice': valid = value === null || (typeof value === 'string' && !!value.trim()); break;
      case 'pace': valid = ['slow', 'normal', 'fast'].includes(value); break;
      case 'delivery': valid = ['steady', 'natural'].includes(value); break;
      case 'acknowledgement': valid = value === null || typeof value === 'boolean'; break;
      case 'echoCancellation':
      case 'noiseSuppression':
      case 'autoGainControl': valid = typeof value === 'boolean'; break;
      default: valid = false;
    }
    if (!valid) throw Error('GPT 秘書語音設定包含無效的項目或數值。');
  }
  return patch;
}
