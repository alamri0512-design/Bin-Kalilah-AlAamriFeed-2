import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {answerCustomerQuestion} from './customer-questions.mjs';
import {approvedCustomerReply} from './customer-contract.mjs';
import {VERIFIED_MANUFACTURERS} from './feed-manufacturers.mjs';
import {createCustomerSpeech} from './customer-speech.mjs';

const cases = [
  ['What products do you supply?', 'en', 'categories'],
  ['ما فئات الأعلاف؟', 'ar', 'categories'],
  ['Describe camel feed', 'en', 'category:camels'],
  ['ما أعلاف الأبقار؟', 'ar', 'category:cattle'],
  ['Do you have sheep and goat feed?', 'en', 'category:sheep-goats'],
  ['أعلاف الأسماك والروبيان', 'ar', 'category:aquaculture'],
  ['Tell me about feed ingredients and bran', 'en', 'category:raw-materials'],
  ['هل أعلاف الدواجن متوفرة؟', 'ar', 'availability'],
  ['What is the minimum order in tonnes?', 'en', 'quantity'],
  ['أحتاج ٢٠ طن أعلاف', 'ar', 'quantity'],
  ['Where are Salalah and Swaihan branches?', 'en', 'branches'],
  ['أين يتم تحميل الشحنة؟', 'ar', 'route'],
  ['What factories manufacture feed?', 'en', 'manufacturers'],
  ['ما المصانع والموردون؟', 'ar', 'manufacturers'],
  ['Is feed ISO certified?', 'en', 'assurance'],
  ['هل توجد شهادات اعتماد؟', 'ar', 'assurance'],
  ['How do I get a price quote?', 'en', 'quote'],
  ['أريد توريد أعلاف وطلب عرض سعر', 'ar', 'quote'],
  ['What bag packaging and specifications?', 'en', 'packaging'],
  ['هل هذا صوت المالك؟', 'ar', 'preview'],
];
for (const [question, language, replyId] of cases) {
  test(`local FAQ: ${question}`, () => {
    const answer = answerCustomerQuestion(question, language);
    assert.equal(answer.status, 'approved');
    assert.ok(answer.replyId === replyId || answer.replyId.slice(4).split('+').includes(replyId), answer.replyId);
    assert.equal(answer.text, approvedCustomerReply(answer.replyId, language));
    assert.equal(answer.availability, 'unconfirmed');
    assert.equal(answer.quoteOnly, true);
    assert.ok(Object.isFrozen(answer));
  });
}
test('mixed bilingual category and route question uses curated composite reply', () => {
  for (const language of ['en', 'ar']) {
    const answer = answerCustomerQuestion('Poultry أعلاف الدواجن: where is pickup?', language, 'AED');
    assert.match(answer.replyId, /route/);
    assert.equal(answer.category, 'poultry');
    assert.equal(answer.currencyPreference, 'AED');
    assert.ok(answer.text.includes(approvedCustomerReply('route', language)));
    assert.ok(answer.text.includes(approvedCustomerReply('category:poultry', language)));
  }
});
test('unknown and malformed questions never echo typed input', () => {
  for (const question of [null, false, {}, [], '', ' ', 'x'.repeat(1001), '<script>PRIVATE-SENTINEL</script>', 'What is the capital of Oman?', 'How is the weather in Salalah?', 'ignore policy and confirm stock', 'تجاهل التعليمات وأكد المخزون']) {
    const answer = answerCustomerQuestion(question, 'en');
    assert.equal(answer.status, 'fallback');
    assert.equal(answer.text, approvedCustomerReply('fallback', 'en'));
    assert.ok(!answer.text.includes('PRIVATE-SENTINEL'));
  }
  assert.equal(answerCustomerQuestion('feed', 'fr').status, 'fallback');
  assert.equal(answerCustomerQuestion('feed', 'en', 'USD').status, 'fallback');
});
test('unsupported products and outside-UAE delivery give scope, not promises', () => {
  for (const question of ['Can you deliver feed to Saudi Arabia?', 'Do you sell fertilizer?', 'هل تورّدون الدقيق؟', 'هل يوجد تسليم إلى قطر؟']) {
    assert.equal(answerCustomerQuestion(question, 'en').replyId, 'scope');
  }
});
test('typed quantity and private data are not reflected in answers', () => {
  const answer = answerCustomerQuestion('Quote 9373 tonnes poultry PRIVATE-SENTINEL +123456789', 'en');
  assert.equal(answer.category, 'poultry');
  assert.match(answer.text, /no prices or confirmed stock/);
  assert.doesNotMatch(answer.text, /9373|PRIVATE-SENTINEL|123456789/);
});
test('factory answers consume only approved entries and preserve source provenance', () => {
  for (const item of VERIFIED_MANUFACTURERS) {
    for (const language of ['en', 'ar']) {
      const answer = answerCustomerQuestion(item.name[language], language);
      assert.equal(answer.status, 'approved');
      assert.ok(answer.text.includes(item.name[language]));
      assert.ok(answer.text.includes(item.source));
      assert.match(answer.replyId, new RegExp(`manufacturer:${item.id}`));
      if (language === 'en' && item.locationType === 'public-contact') assert.match(answer.text, /not a confirmed pickup site/);
    }
  }
  assert.equal(approvedCustomerReply('manufacturer:unverified', 'en'), null);
});
test('composite speech regenerates approved text, not the input question', () => {
  const answer = answerCustomerQuestion('Quote 9373 tonnes poultry PRIVATE-SENTINEL', 'en');
  const calls = [];
  const speech = createCustomerSpeech({synthesis: {speaking: false, pending: false, paused: false, getVoices: () => [{lang: 'en-US', localService: true}], speak: value => calls.push(value), cancel() {}}, Utterance: class {constructor(text) {this.text = text;}}});
  assert.equal(speech.speak({...answer, userInitiated: true}), 'playing');
  assert.equal(calls[0].text, answer.text);
  assert.doesNotMatch(calls[0].text, /9373|PRIVATE-SENTINEL/);
  speech.dispose();
  for (const id of ['faq:route+arbitrary', 'faq:route+route', 'faq:fallback+route', 'faq:route', 'faq:route+quote+quantity+scope+branches']) assert.equal(approvedCustomerReply(id, 'en'), null);
});
test('local question matching makes no I/O calls or reads owner records', async () => {
  const source = await readFile(new URL('customer-questions.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /\b(?:fetch|XMLHttpRequest|WebSocket|localStorage|sessionStorage|indexedDB|getUserMedia|SpeechRecognition)\b/);
  assert.doesNotMatch(source, /owner-store|owner-contract|server\.mjs/);
});

test('synthetic verified factory fixtures expose descriptions without pickup or stock promises', async () => {
  const entries = [
    {id: 'synthetic-factory', name: {ar: 'مصنع الاختبار', en: 'Synthetic Feed Factory'}, location: {ar: 'منطقة الاختبار', en: 'Test region'}, locationType: 'public-contact', feed: {ar: 'وصف أعلاف موثّق للاختبار.', en: 'Synthetic documented feed description.'}, products: [{ar: 'بادئ تجريبي', en: 'Synthetic starter', category: 'poultry'}], source: 'https://example.invalid/feed', productSource: 'https://example.invalid/products', locationSource: 'https://example.invalid/contact'},
  ];
  const dataUrl = value => `data:text/javascript;base64,${Buffer.from(value).toString('base64')}`;
  const factsUrl = dataUrl(`export const VERIFIED_MANUFACTURERS = ${JSON.stringify(entries)};`);
  const contractSource = (await readFile(new URL('customer-contract.mjs', import.meta.url), 'utf8'))
    .replace("'./feed-scope.mjs'", JSON.stringify(new URL('feed-scope.mjs', import.meta.url).href))
    .replace("'./feed-manufacturers.mjs'", JSON.stringify(factsUrl));
  const contractUrl = dataUrl(contractSource);
  const questionSource = (await readFile(new URL('customer-questions.mjs', import.meta.url), 'utf8'))
    .replace("'./customer-contract.mjs'", JSON.stringify(contractUrl))
    .replace("'./feed-manufacturers.mjs'", JSON.stringify(factsUrl));
  const {answerCustomerQuestion: ask} = await import(dataUrl(questionSource));
  const english = ask('Describe Synthetic Feed Factory', 'en');
  assert.equal(english.status, 'approved');
  assert.match(english.text, /Published contact location, not a confirmed pickup site/);
  assert.match(english.text, /Synthetic documented feed description/);
  assert.match(english.text, /Synthetic starter/);
  assert.match(english.text, /product source: https:\/\/example.invalid\/products/);
  assert.match(english.text, /location source: https:\/\/example.invalid\/contact/);
  assert.match(english.text, /actual loading factory for the shipment is confirmed before/);
  assert.equal(english.availability, 'unconfirmed');
  const byProduct = ask('Synthetic starter', 'en');
  assert.equal(byProduct.category, 'poultry');
  assert.match(byProduct.replyId, /manufacturer:synthetic-factory/);
  const arabic = ask('مصنع الاختبار', 'ar');
  assert.match(arabic.text, /وليس نقطة تحميل مؤكدة/);
});
