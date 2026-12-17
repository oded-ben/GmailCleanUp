const test = require('node:test');
const assert = require('node:assert');
const { ruleClassify } = require('../classify');
const { buildOverrideMap, getOverrideResult } = require('../lib/corrections');

const bulk = (subject, from = 'Shop <info@shop.example>') =>
  ruleClassify({ from, subject, listUnsubscribe: true, labelIds: ['CATEGORY_PROMOTIONS'] });

test('transactional mail with List-Unsubscribe goes to the AI', () => {
  for (const s of ['Your password has been changed', 'הזמנה #12345678 משלוח: יום שני',
    'עדכון הזמנה #123 משלוח', 'ההזמנה שלך מהאתר התקבלה!', 'Your order has shipped',
    'A new device is using your account', 'Did you just log in near Springfield on a new device?']) {
    assert.strictEqual(bulk(s), null, s);
  }
});

test('marketing is still queued by rules', () => {
  for (const s of ['Order now for Christmas: 36% off', 'הזמנה למחקר', 'The puzzle of motivation',
    'ההזמנה שלך מחכה - פרסומת']) {
    assert.strictEqual(bulk(s)?.decision, 'delete', s);
  }
  assert.strictEqual(bulk('Your order', 'x <hello@gamma.app>')?.decision, 'delete');
});

test('scoped corrections apply only to matching subjects and beat sender-wide ones', () => {
  const email = 'no-reply@accounts.google.com';
  const hit = (list, subject) => getOverrideResult({ from: email, subject }, buildOverrideMap(list))?.decision;
  const scoped = { email, decision: 'delete', subjectContains: 'a@gmail.com', correctedAt: '2026-01-01' };
  const wide = { email, decision: 'keep', correctedAt: '2026-02-01' };
  assert.strictEqual(hit([scoped], 'Security alert for A@gmail.com'), 'delete');
  assert.strictEqual(hit([scoped], 'Security alert for b@gmail.com'), undefined);
  assert.strictEqual(hit([scoped, wide], 'Security alert for a@gmail.com'), 'delete');
  assert.strictEqual(hit([scoped, wide], 'Other'), 'keep');
  assert.strictEqual(hit([{ ...wide, decision: 'delete' }, wide], 'Other'), 'keep');
});
