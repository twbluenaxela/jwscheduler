// Formatting for the 發布通知 result banner (app/components/MeetingsPage.js).
// Pure so the wording — in particular the explanation behind a "sent 0" result —
// is unit-tested instead of retyped inline in two places.
//
// applyPublish returns { sent, failed, skipped, total, errors }:
//   total   — LINE-linked active members who were candidates for a push
//   sent    — pushes that succeeded
//   failed  — pushes that threw (listed in `errors`)
//   skipped — linked members with nothing to send: no changes since the last
//             publish, or no upcoming assignments at all
export function publishBannerText(result) {
  if (!result) return '';
  if (result.error) return `發送失敗：${result.error}`;
  const sent = result.sent ?? 0;
  const failed = result.failed ?? 0;
  const skipped = result.skipped ?? 0;
  const total = result.total ?? 0;
  if (total === 0) return '沒有任何成員連結 LINE，無人可通知';

  let text = `已發送 ${sent} 人`;
  if (skipped > 0) text += `，${skipped} 人無新異動或無安排（不會收到通知）`;
  if (failed > 0) text += `，${failed} 人失敗`;
  return text;
}

// One error per line below the banner; empty when the push all succeeded.
export function publishBannerErrors(result) {
  return Array.isArray(result?.errors) ? result.errors.filter(Boolean) : [];
}
