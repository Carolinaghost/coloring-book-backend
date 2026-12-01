// The "your book is ready" email must tell printed-copy buyers the book is coming by mail.
const assert = require('assert');
const { orderReadyEmail } = require('../mailer');
let n = 0;
function check(name, fn) { fn(); n++; console.log('ok -', name); }
const base = { childName: 'Madison', orderId: 582, accessToken: 'tok', siteUrl: 'https://crayonauts.com/', pageCount: 15, paid: true };

const printed = orderReadyEmail({ ...base, printed: true });
const digital = orderReadyEmail({ ...base, printed: false });
const legacy = orderReadyEmail(base);

check('printed: text says the printed book is on its way', () => assert.ok(/printed book is on its way/.test(printed.text)));
check('printed: text mentions tracking link', () => assert.ok(/tracking link/.test(printed.text)));
check('printed: html says the printed book is on its way', () => assert.ok(/printed book is on its way/.test(printed.html)));
check('printed: PDF described as the digital copy', () => assert.ok(/PDF is your digital copy/.test(printed.text)));
check('printed: still has the download link', () => assert.ok(printed.text.includes('?order=582#t=tok')));
check('printed: subject unchanged', () => assert.strictEqual(printed.subject, 'Your coloring book is ready'));
check('digital: no printed-copy line (text)', () => assert.ok(!/printed/i.test(digital.text)));
check('digital: no printed-copy line (html)', () => assert.ok(!/printed/i.test(digital.html)));
check('no flag behaves like digital', () => assert.strictEqual(legacy.text, digital.text));
check('printed line comes before the review ask', () => assert.ok(printed.text.indexOf('on its way') < printed.text.indexOf('Trustpilot') || !/Trustpilot/.test(printed.text)));
console.log(`ready-email: ${n} checks passed`);
