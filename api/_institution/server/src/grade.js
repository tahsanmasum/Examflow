'use strict';
/* ExamFlow v48 — multiple-choice grading on the server.
   The answer key never goes to a student's browser. The browser records the order it showed
   (qSnapshot, with _qi = original question index and _o = original option index of each shown
   option) and the shown option the student picked. The server maps every pick back to the
   original option by its TEXT, so a doctored snapshot cannot move the key; _qi/_o are only used
   where they agree with the text (to tell apart identical option texts).
   Same file in api/_lib/ (cloud) and api/_institution/server/src/ (institution server). */

const KEY_FIELDS = ['correct_answer', 'answer', 'correct'];
const isInt = v => Number.isInteger(v) && v >= 0;
function keyOf(q) { for (const f of KEY_FIELDS) if (q && isInt(q[f])) return q[f]; return null; }

/** Questions without any key field, and the keys (original option index, or null) in the same order. */
function splitKeys(questions) {
  const qs = Array.isArray(questions) ? questions : [];
  return {
    keys: qs.map(keyOf),
    questions: qs.map(q => { const o = { ...(q || {}) }; for (const f of KEY_FIELDS) if (typeof o[f] !== 'string') delete o[f]; return o; })
  };
}
/** True when any question still carries a key. */
function hasInlineKeys(questions) { return Array.isArray(questions) && questions.some(q => keyOf(q) !== null); }

const qText = q => String((q && (q.question_text ?? q.text ?? q.question)) || '').trim();
const optsOf = q => (q && Array.isArray(q.options) ? q.options.map(o => String(o ?? '')) : []);
const answerAt = (a, i) => { if (!a) return undefined; const v = a['q' + i] !== undefined ? a['q' + i] : a[i]; return isInt(v) ? v : undefined; };

/** For each shown question, the original question index (or -1). */
function mapQuestions(base, snap) {
  const used = new Set(), out = [];
  snap.forEach((q, i) => {
    let qi = -1;
    if (isInt(q._qi) && q._qi < base.length && !used.has(q._qi) && qText(base[q._qi]) === qText(q)) qi = q._qi;
    if (qi < 0) {
      const so = optsOf(q).slice().sort().join('\u0001');
      for (let j = 0; j < base.length; j++) if (!used.has(j) && qText(base[j]) === qText(q) && optsOf(base[j]).slice().sort().join('\u0001') === so) { qi = j; break; }
    }
    if (qi < 0) for (let j = 0; j < base.length; j++) if (!used.has(j) && qText(base[j]) === qText(q)) { qi = j; break; }
    if (qi < 0 && !snap.some(x => qText(x)) && i < base.length && !used.has(i)) qi = i; // no texts at all: same order
    if (qi >= 0) used.add(qi);
    out.push(qi);
  });
  return out;
}
/** Original option index of shown option `a` of shown question `q` (text first, _o to break ties). */
function origOption(q, a, orig) {
  const shown = optsOf(q);
  if (!shown.length) return a < orig.length ? a : -1;             // snapshot without options: same order
  const t = shown[a]; if (t === undefined) return -1;
  if (Array.isArray(q._o) && isInt(q._o[a]) && orig[q._o[a]] === t) return q._o[a];
  return orig.indexOf(t);
}
/** Shown index of original option `k` in shown question `q`. */
function shownIndex(q, k, orig) {
  const shown = optsOf(q);
  if (!shown.length) return k;
  if (Array.isArray(q._o)) { const s = q._o.indexOf(k); if (s >= 0 && shown[s] === orig[k]) return s; }
  return shown.indexOf(orig[k]);
}

/**
 * Grades an attempt.
 * exam: the exam (questions WITHOUT keys is fine), keys: array of original key indexes for exam.questions,
 * sess: { qSnapshot, answers }.
 * Returns { mcqScore, mcqTotal, writtenTotal, totalMarks, score, pct, review, correct, wrong, skipped, pending }.
 */
function gradeAttempt(exam, keys, sess) {
  const type = exam.type || 'mcq';
  const marks = Number(exam.marks) > 0 ? Number(exam.marks) : 1;
  const writtenQs = type === 'written' ? (exam.questions || []) : (type === 'combined' ? (exam.writtenQuestions || []) : []);
  const writtenTotal = writtenQs.reduce((a, q) => a + (Number(q && q.marks) > 0 ? Number(q.marks) : 10), 0);
  if (type === 'written') return { mcqScore: 0, mcqTotal: 0, writtenTotal, totalMarks: writtenTotal, score: undefined, pct: undefined, review: [], correct: 0, wrong: 0, skipped: 0, pending: true };
  const base = exam.questions || [];
  const snapOk = Array.isArray(sess.qSnapshot) && sess.qSnapshot.length === base.length && sess.qSnapshot.every(q => q && typeof q === 'object');
  const snap = snapOk ? sess.qSnapshot : base;
  const qmap = snapOk ? mapQuestions(base, snap) : base.map((_, i) => i);
  let correct = 0, wrong = 0, skipped = 0; const review = [];
  snap.forEach((q, i) => {
    const qi = qmap[i]; const orig = qi >= 0 ? optsOf(base[qi]) : [];
    const key = qi >= 0 && Array.isArray(keys) ? keys[qi] : null;
    review.push(qi >= 0 && isInt(key) ? shownIndex(q, key, orig) : null);
    const a = answerAt(sess.answers, i);
    if (a === undefined) { skipped++; return; }
    if (qi >= 0 && isInt(key) && origOption(q, a, orig) === key) correct++; else wrong++;
  });
  const mcqTotal = base.length * marks, mcqScore = correct * marks;
  const totalMarks = mcqTotal + writtenTotal;
  const pending = type === 'combined' && writtenQs.length > 0;
  const score = mcqScore;
  return { mcqScore, mcqTotal, writtenTotal, totalMarks, score, pct: totalMarks > 0 ? Math.round(score / totalMarks * 100) : 0, review, correct, wrong, skipped, pending };
}

module.exports = { splitKeys, hasInlineKeys, gradeAttempt, keyOf, KEY_FIELDS };
