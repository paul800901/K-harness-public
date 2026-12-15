import {selfHostBridgeError} from '../shared/selfhost-error.mjs';
import {codexAuthExpired} from '../shared/codex-auth-error.mjs';

const hiddenEngineeringKinds = new Set([
  'status',
  'deprecationNotice',
  'configWarning',
  'windowsWorldWritableWarning',
  'windowsSandboxReadiness',
  'windowsSandboxSetupCompleted'
]);

export function visibleNativeNotices(notices = [], displayedError = null) {
  const visible = notices.filter(
    notice =>
      !hiddenEngineeringKinds.has(notice.kind) &&
      !(notice.kind === 'worker-completion' && notice.level === 'info') &&
      !(notice.kind === 'nativeError' && notice.message === displayedError) &&
      !(notice.willRetry && notice.resolved) &&
      !(notice.kind === 'worker-attention' && notice.nativeTerminal && notice.resolved) &&
      !(notice.resolved === true && (notice.kind === 'goal-recovery' || notice.kind === 'gemini-handoff')) &&
      !(
        notice.kind === 'warning' &&
        notice.message ===
          "Codex couldn't save diagnostic logs to its local database. Use /feedback with logs included before closing Codex, or run `codex doctor` for diagnostics."
      ) &&
      !(notice.kind === 'warning' && /^Falling back from WebSockets to HTTPS transport\b/.test(notice.message))
  );
  // Keep raw records intact. Only the latest update of each retry episode is shown.
  return visible.filter(
    (notice, index) =>
      !notice.willRetry ||
      !visible
        .slice(index + 1)
        .some(next => next.willRetry && next.retryKey === notice.retryKey && next.turnId === notice.turnId)
  );
}

export function nativeNoticeText(notice, provider = 'codex') {
  const raw = String(notice.message ?? '');
  if (notice.willRetry) {
    const attempt = /^Reconnecting(?:\.{3}|…)\s*(\d+\/\d+)\s*$/.exec(raw);
    return attempt
      ? `正在重新連線（${attempt[1]}）`
      : /^Reconnecting(?:\.{3}|…)\s*waiting for network\s*$/.test(raw)
        ? '等待網路恢復…'
        : '原生核心正在重試…';
  }
  const localized = localizeNativeNotice(raw, provider, notice.error);
  return localized.length > 160 ? localized.slice(0, 160) + '…' : localized;
}

// Presentation only, never permission to retry or change models.
export function codexErrorKind(error) {
  const info = error?.codexErrorInfo;
  if (codexAuthExpired(error)) return 'auth';
  if (info === 'serverOverloaded') return 'capacity';
  if (info === 'usageLimitExceeded') return 'quota';
  if (info === 'rateLimitExceeded' || info?.responseTooManyFailedAttempts?.httpStatusCode === 429) return 'rate';
  if (
    (info == null || info === 'other') &&
    /^exceeded retry limit, last status: 429 Too Many Requests$/.test(error?.message ?? '')
  )
    return 'rate';
  if (info && typeof info === 'object' && 'responseStreamDisconnected' in info) return 'stream';
  // The native stream wrapper may arrive with the generic `other` code.
  // Specific codes still take precedence; transport warnings are not failures.
  if (
    (info == null || info === 'other') &&
    /^(?:Error running remote compact task: )?stream disconnected before completion:/.test(error?.message ?? '')
  )
    return 'stream';
  // Older records may have only this exact native message. Structured codes
  // take precedence; an arbitrary mention of capacity is not sufficient.
  if (
    info == null &&
    /^Selected model is at capacity\.(?: Please try a different model\.)?$/.test(error?.message ?? '')
  )
    return 'capacity';
  return null;
}

// K starts the official sign-in in the default browser when a main room reports expiry.
const authExpiredNotice = (name, button) =>
  `${name} 登入已失效，這一輪沒有完成。K 會嘗試在預設瀏覽器開啟官方登入頁，請完成登入（沒有出現時，到「設定 → 帳號與核心」按「${button}」），再送出訊息即可繼續；K 不會自動重送。`;
const CLAUDE_AUTH_EXPIRED_NOTICE = authExpiredNotice('Claude', '登入 Claude 訂閱');

// Presentation only: native records stay unchanged; unknown wording stays intact.
export function localizeNativeNotice(message, provider, error) {
  if (provider === 'gemma' && typeof message === 'string') {
    const bridge = selfHostBridgeError({message, additionalDetails: error?.additionalDetails});
    if (bridge) return bridge.message;
    // Only a native error record is summarized; K's own text and any other
    // content stay as written. The raw record remains in the expandable details.
    if (error?.message === message)
      return codexErrorKind(error) === 'stream'
        ? '自架模型回覆在完成前中斷，本輪未完成；原始錯誤保留在詳細內容。接續前請先核對已保存成果。'
        : '自架模型這一輪失敗，未完成；原始錯誤保留在詳細內容。';
    return message;
  }
  if (provider === 'codex' && typeof message === 'string') {
    if (/audio input is too (?:long|large)/iu.test(message))
      return '錄音太長，GPT 這次沒有收到。請試著把錄音分成每段約 10 分鐘，再分次傳送。';
    const kind = codexErrorKind(error?.message === message ? error : {message});
    if (kind === 'auth') return authExpiredNotice('GPT', '登入 GPT / Codex');
    if (kind === 'capacity') return '模型服務容量不足，與剩餘額度不同。請稍後再試，或自行選擇其他模型。';
    if (kind === 'quota') return 'Codex 原生回報用量限制，與模型服務容量不足不同；恢復時間以官方額度資訊為準。';
    if (kind === 'rate')
      return 'Codex 請求受到限制，原生重試已結束；不能僅憑這項錯誤判定每週額度耗盡。恢復時間未確認，請查看原生詳細內容與接續狀態。';
    if (kind === 'stream')
      return message.startsWith('Error running remote compact task: stream disconnected before completion:')
        ? 'Codex 原生壓縮在完成前中斷；本輪未完成。接續前先核對已保存成果，K 不會自動重送。'
        : 'Codex 回覆在完成前中斷；本輪未完成。接續前先核對已保存成果，K 不會自動重送。';
  }
  if (provider !== 'claude' || typeof message !== 'string') return message;
  if (
    message === 'Failed to authenticate: OAuth session expired and could not be refreshed' ||
    message === 'Not logged in · Please run /login'
  )
    return CLAUDE_AUTH_EXPIRED_NOTICE;
  return claudeSessionLimitText(message) ?? message;
}

export function claudeSessionLimitText(message) {
  if (typeof message !== 'string') return null;
  const match =
    /^You've hit your session limit(?: · resets (1[0-2]|[1-9])(?::([0-5]\d))?(am|pm) \(([^()\r\n]+)\))?$/.exec(message);
  if (!match) return null;
  if (!match[1]) return '本時段額度已用完。';
  const hour = String((Number(match[1]) % 12) + (match[3] === 'pm' ? 12 : 0)).padStart(2, '0');
  const zone = match[4] === 'Asia/Taipei' ? '臺灣時間' : match[4];
  return `本時段額度已用完；${hour}:${match[2] ?? '00'}（${zone}）恢復。`;
}

export function nativeErrorMessageText(record, provider) {
  if (record?.nativeError === 'authentication_failed') return CLAUDE_AUTH_EXPIRED_NOTICE;
  return localizeNativeNotice(record?.text, provider);
}
