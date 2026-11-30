const test = require('node:test');
const assert = require('node:assert/strict');
const { EMPTY_AUDIT_HASH, calculateAuditHash, verifyAuditEntries } = require('./admin-audit');

function createEntry(auditId, previousHash, summary) {
 const entry = {
   audit_id: auditId,
   actor_user_id: 7,
   actor_username: 'owner_admin',
   actor_role: 'owner',
   target_type: 'menu_item',
   target_id: '7',
   action_title: 'Menu Item Availability Changed',
   summary,
   created_at: '2026-11-30T15:43:23.123Z',
   previous_hash: previousHash
 };
 return { ...entry, entry_hash: calculateAuditHash(entry) };
}

test('verifies a valid linked audit chain and its stored head', () => {
 const first = createEntry(1, EMPTY_AUDIT_HASH, 'Marked the menu item unavailable.');
 const second = createEntry(2, first.entry_hash, 'Marked the menu item available.');

 assert.deepEqual(verifyAuditEntries([first, second], second.entry_hash), {
   valid: true,
   entry_count: 2,
   mismatch_entry_id: null
 });
});

test('detects changed historical data and a mismatched chain head', () => {
 const first = createEntry(1, EMPTY_AUDIT_HASH, 'Marked the menu item unavailable.');
 const altered = { ...first, summary: 'Changed historical summary.' };

 assert.equal(verifyAuditEntries([altered], first.entry_hash).valid, false);
 assert.equal(verifyAuditEntries([first], 'f'.repeat(64)).valid, false);
});
