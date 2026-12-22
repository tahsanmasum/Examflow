'use strict';
/* v48: one-time update of data saved by older versions, run at start-up.
   · Answer keys move out of exams into examKeys (students' browsers can no longer see them).
   · Plain-text one-time passwords on attempts become salted hashes.
   · Attempts are stamped with their exam's teacher.
   Runs once (meta v48_secured); safe to run again. Nothing is deleted. */
const G = require('./grade');
const { otpHash } = require('./attempt-core');

function secureAll(db) {
  if (db.getMeta('v48_secured') === '1') return null;
  const counts = { exams: 0, keys: 0, passwords: 0, attempts: 0, snapshots: 0 };
  const exams = db.query('exams', [], 1000000);
  const owner = new Map(exams.map(e => [e.id, e.data.teacherUid || '']));
  for (const { id, data } of exams) {
    counts.exams++;
    if (G.hasInlineKeys(data.questions)) {
      const { questions, keys } = G.splitKeys(data.questions);
      const have = db.getDoc('examKeys', id);
      if (!have || !Array.isArray(have.answerKey) || !have.answerKey.length) db.putDoc('examKeys', id, { teacherUid: data.teacherUid || '', answerKey: keys, v: 1, updatedAt: Date.now(), movedFromExam: true });
      db.putDoc('exams', id, { ...data, questions });
      counts.keys++;
    }
  }
  for (const { id, data } of db.query('sessions', [], 10000000)) {
    const next = { ...data }; let ch = false;
    if (typeof next.otp === 'string' && next.otp) { next.otpHash = otpHash(id, next.otp.trim()); delete next.otp; counts.passwords++; ch = true; }
    if (!next.teacherUid && owner.get(next.examToken)) { next.teacherUid = owner.get(next.examToken); counts.attempts++; ch = true; }
    if (Array.isArray(next.qSnapshot) && G.hasInlineKeys(next.qSnapshot)) { next.qSnapshot = G.splitKeys(next.qSnapshot).questions; counts.snapshots++; ch = true; }
    if (ch) db.putDoc('sessions', id, next);
  }
  db.setMeta('v48_secured', '1');
  return counts;
}
module.exports = { secureAll };
