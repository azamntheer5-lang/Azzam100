'use strict';

// حارس «القراءة فقط»: يمنع أي استدعاء من كودنا يرسل رسالة أو تفاعلًا أو يعلّم الرسائل كمقروءة
// أو يعدّل المجموعات. يُمرَّر الكائن المحمي لبقية الكود بدل المقبس الأصلي.

const ALLOWED = new Set([
  'ev',
  'ws',
  'user',
  'authState',
  'type',
  'signalRepository',
  'requestPairingCode',
  'groupFetchAllParticipating',
  'groupMetadata',
  'updateMediaMessage', // طلب إعادة رفع الوسائط من خوادم واتساب (لا يرسل رسالة)
  'waitForConnectionUpdate',
  'waitForSocketOpen',
  'logout',
  'end',
  'onUnexpectedError',
]);

const BLOCKED_PATTERN =
  /^(send|read|relay|chatModify|star|reject|offerCall|presenceSubscribe|updateProfile|updateBlockStatus|updateLastSeen|updateOnline|updateReadReceipts|updateGroupsAdd|updateDefaultDisappearing|updateMessagesPrivacy|updateCallPrivacy|addChatLabel|removeChatLabel|addMessageLabel|removeMessageLabel|addOrEditContact|removeContact|newsletter|group(Create|Leave|Update|Participants|Invite|Accept|Revoke|Setting|ToggleEphemeral|MemberAddMode|JoinApproval|RequestParticipants)|appPatch|resyncAppState|cleanDirtyBits|executeUSyncQuery|fetchMessageHistory|requestPlaceholderResend|createCallLink|community)/;

const blockedCalls = [];

function readOnlySocket(sock) {
  return new Proxy(sock, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof prop !== 'string' || typeof value !== 'function') return value;
      if (ALLOWED.has(prop)) return value.bind(target);
      if (BLOCKED_PATTERN.test(prop)) {
        return () => {
          blockedCalls.push({ prop, at: new Date().toISOString() });
          throw new Error(`read_only_guard: ${prop} ممنوع (وضع القراءة فقط)`);
        };
      }
      return value.bind(target);
    },
  });
}

module.exports = { readOnlySocket, blockedCalls, BLOCKED_PATTERN, ALLOWED };
