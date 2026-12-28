// Grok's format_interjection truncates at 25,000 UTF-8 bytes. Never split
// a quote, coordination block or attachment from the user's message.
export function canInterjectGrok({text, source, attachmentIds}) {
  return (!source || source === 'local') && !attachmentIds?.length &&
    typeof text === 'string' && !!text.trim() && !text.trimStart().startsWith('/') &&
    new TextEncoder().encode(text).length <= 25000;
}
