const crypto = require('crypto');

const EMPTY_AUDIT_HASH = '0'.repeat(64);

function calculateAuditHash(entry) {
 const canonicalEntry = [
   String(entry.audit_id),
   String(entry.actor_user_id),
   String(entry.actor_username),
   String(entry.actor_role),
   String(entry.target_type),
   String(entry.target_id),
   String(entry.action_title),
   String(entry.summary),
   String(entry.created_at),
   String(entry.previous_hash)
 ];
 return crypto.createHash('sha256').update(JSON.stringify(canonicalEntry), 'utf8').digest('hex');
}

function verifyAuditEntries(entries, latestHash) {
 let valid = true;
 let expectedPreviousHash = EMPTY_AUDIT_HASH;
 let mismatchEntryId = null;

 for (const entry of entries) {
   const expectedHash = calculateAuditHash(entry);
   if (
     String(entry.previous_hash) !== expectedPreviousHash ||
     String(entry.entry_hash) !== expectedHash
   ) {
     valid = false;
     mismatchEntryId = Number(entry.audit_id);
     break;
   }
   expectedPreviousHash = String(entry.entry_hash);
 }

 if (String(latestHash || '') !== expectedPreviousHash) {
   valid = false;
   mismatchEntryId = mismatchEntryId || (entries.length ? Number(entries[entries.length - 1].audit_id) : null);
 }

 return {
   valid,
   entry_count: entries.length,
   mismatch_entry_id: mismatchEntryId
 };
}

module.exports = { EMPTY_AUDIT_HASH, calculateAuditHash, verifyAuditEntries };
