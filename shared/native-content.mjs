// Preserve native destinations. Classification chooses presentation, not tool permissions.
export function nativeDestinationKind(value) {
  const href = String(value ?? '');
  let decoded = href;
  try {
    decoded = decodeURIComponent(href);
  } catch {}
  if (!href) return 'empty';
  if (/^(?:[a-z]:[\\/]|\\\\|file:)/iu.test(decoded)) return 'file';
  if (/^https?:\/\//iu.test(href) || href.startsWith('//')) return 'web';
  if (/^(?:mailto|tel):/iu.test(href)) return 'external';
  if (href.startsWith('#')) return 'fragment';
  if (/^[a-z][a-z\d+.-]*:/iu.test(href)) return 'other';
  return 'file';
}

export const preserveNativeUrl = value => value;

// CommonMark treats a Windows backslash before '.' as an escape. Recover the
// destination from its native source span before it reaches the HTML renderer.
export function restoreNativeFileDestinations() {
  return (tree, file) => {
    const source = String(file.value ?? '');
    const visit = node => {
      if (['link', 'image', 'definition'].includes(node.type) && node.position) {
        const raw = source.slice(node.position.start.offset, node.position.end.offset);
        const body =
          node.type === 'definition'
            ? raw.replace(/^\s*\[[^\]]+\]:\s*/u, '')
            : raw.slice(raw.lastIndexOf('](') + 2, -1).trim();
        const match = body.match(/^(?:<([^>]+)>|(\S+))(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?$/u);
        const href = match?.[1] ?? match?.[2];
        if (
          href?.includes('\\') &&
          nativeDestinationKind(href) === 'file' &&
          href.replace(/\\([!-/:-@[-`{-~])/gu, '$1') === node.url
        )
          node.url = href;
      }
      for (const child of node.children ?? []) visit(child);
    };
    visit(tree);
  };
}

// Markdown destinations often percent-encode Chinese file names. Show them as
// text; the original value still goes to the server unchanged.
export function readableDestination(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function messageFileUrl(href, threadId, download = false) {
  return `/api/message-file?path=${encodeURIComponent(href)}&threadId=${encodeURIComponent(threadId ?? '')}${download ? '&download=1' : ''}`;
}

// A lone surrogate stays raw: the renderer replaces it, so its link names a different path and must not match.
const escapeNonAscii = text => text.replace(/[^\p{ASCII}\p{Surrogate}]+/gu, encodeURIComponent);

// A file request must name a destination actually emitted in this conversation.
// Do not let an authenticated query become an arbitrary filesystem read.
export function referencesNativeDestination(messages, href) {
  const candidates = [href];
  let decodable = false;
  try {
    candidates.push(decodeURI(href), decodeURIComponent(href));
    decodable = true;
  } catch {}
  return (
    messages?.some(message => {
      if (message.role !== 'assistant') return false;
      const source = message.text ?? '';
      if (candidates.some(value => emits(source, value))) return true;
      // The renderer escapes raw Chinese but keeps escapes already written, so D:/A%20B/研究.md
      // comes back in neither its raw nor its decoded form. Only the exact href may match here:
      // a decoded candidate would let a doubly escaped name pass for a different file.
      return decodable && source.includes('%') && emits(escapeNonAscii(source), href);
    }) ?? false
  );
}

function emits(text, value) {
  return (
    text.includes(`](${value})`) ||
    text.includes(`](<${value}>)`) ||
    text.includes(`](${value} (`) ||
    text.includes(`](<${value}> (`) ||
    text.includes(`](${value} "`) ||
    text.includes(`](${value} '`) ||
    text.includes(`](<${value}> "`) ||
    text.includes(`](<${value}> '`) ||
    text.split(/\r?\n/u).some(
      line =>
        /^\s*\[[^\]]+\]:\s*/u.test(line) &&
        [value, `<${value}>`].some(destination => {
          const body = line.replace(/^\s*\[[^\]]+\]:\s*/u, '');
          return (
            body === destination ||
            body.startsWith(destination + ' "') ||
            body.startsWith(destination + " '") ||
            body.startsWith(destination + ' (')
          );
        })
    )
  );
}
