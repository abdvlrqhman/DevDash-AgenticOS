import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lineDirs, textDir } from './dir.ts'

test('a question reads right to left when its first letter is Arabic or Hebrew', () => {
  assert.equal(textDir('كيف تريد أن تعمل الإرادة الحرة؟'), 'rtl')
  assert.equal(textDir('1. «هل نبدأ؟» API'), 'rtl') // digits and punctuation first don't decide
  assert.equal(textDir('שלום'), 'rtl')
  assert.equal(textDir('Use React or Vue? (بالعربي)'), 'ltr')
  assert.equal(textDir(''), 'ltr')
})

test('mixed Arabic and English reads in the direction most of its letters do, not its first letter\'s', () => {
  assert.equal(textDir('DevDash بيعمل deploy لوحده بعد ما الأدمن يوافق'), 'rtl')
  assert.equal(textDir('<voice>صلحت الباركور، ودلوقتي كل الاختبارات ناجحة</voice>'), 'rtl')
  assert.equal(textDir('The CI failed because of بالعربي'), 'ltr')
  // Code, links and paths read left to right on their own: they don't pull an Arabic sentence over.
  assert.equal(textDir('شغل `npm run test:integration --workspace apps/server` وابعتلي النتيجة'), 'rtl')
  assert.equal(textDir('افتح /srv/devdash/projects/devdash/apps/web/src/lib/dir.ts وشوف'), 'rtl')
  assert.equal(textDir('الرابط https://github.com/abdvlrqhman/DevDash/actions/runs/47358925307'), 'rtl')
  assert.equal(textDir('ok يا'), 'ltr') // a tie: the first letter decides
})

test('a typed list keeps one direction for all its lines; a blank line starts a paragraph that decides anew', () => {
  const list = '1- is good\n2- هيوَصل لكدا which is wrong تشكيل\n3- it said "thas is ice" not this is ice\n4- it said راحت في رماشة عين'
  assert.deepEqual(lineDirs(list), ['ltr', 'ltr', 'ltr', 'ltr'])
  assert.deepEqual(lineDirs('١- اعمل deploy\n2- شوف الـ logs\n\nThanks, that is all'), ['rtl', 'rtl', undefined, 'ltr'])
})
