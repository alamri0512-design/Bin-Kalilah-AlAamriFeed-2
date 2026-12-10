/**
 * Public preview allowlist. No owner/store/server imports, persistence or I/O.
 * Source: the feed-only catalogue and the approved owner route.
 * This is a deliberately finite projection, not a draft sanitizer.
 * Update approved copy here only; UI and speech consume this same source.
 */
import {FEED_CATEGORIES, LOADING_ORIGIN} from './feed-scope.mjs';
import {VERIFIED_MANUFACTURERS} from './feed-manufacturers.mjs';

const freeze = value => {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
};
const pair = (ar, en) => ({ar, en});
const categories = FEED_CATEGORIES.map(([id, ar, en]) => ({id, label: pair(ar, en)}));
const replies = {
  categories: pair(
    'فئات الكتالوج: أعلاف الإبل والأبقار والدواجن والأغنام والماعز والأسماك والروبيان، ومدخلات الأعلاف ومشتقاتها. تُراجع الأصناف والمواصفات والتعبئة والتوافر مع المورّد قبل عرض السعر الخاص.',
    'The catalogue covers camel, cattle, poultry, sheep and goat, and fish and shrimp feed, plus feed ingredients and by-products. Products, specifications, packaging and availability are reviewed with the supplier before a private quote.'),
  route: pair(
    `نقطة التحميل: ${LOADING_ORIGIN[0]} النقل بري بالشاحنات مباشرة إلى عنوان المستلم داخل الإمارات فقط. صلالة وسويحان فرعا تنسيق وليسا نقطتي تحميل أو تسليم تلقائيتين.`,
    `Loading site: ${LOADING_ORIGIN[1]} Delivery is by road truck only, directly to the specified address within the UAE only. There is no assumed intermediate stop. Salalah and Swaihan are coordination branches, not automatic loading or delivery points.`),
  quote: pair(
    'الأسعار خاصة وتُقدّم بعرض سعر بعد مراجعة الاحتياج مع المورّد. لا تنشر هذه المعاينة أسعارًا أو مخزونًا مؤكدًا. حدّد الفئة والكمية المطلوبة وعنوان التسليم داخل الإمارات للمراجعة؛ نموذج المعاينة لا يحفظ الطلب ولا يرسله.',
    'Prices are private and supplied by quote after reviewing your needs with the supplier. This preview publishes no prices or confirmed stock. Specify the category, requested quantity and UAE delivery address for review; the preview form neither saves nor sends a request.'),
  availability: pair(
    'التوافر والمخزون وموعد التسليم تُراجع مع المورّد قبل عرض السعر الخاص. عرض فئة أو صورة في الكتالوج لا يؤكد توافر صنف أو تعبئة أو موعد تسليم.',
    'Availability, stock and delivery timing are reviewed with the supplier before a private quote. A catalogue category or image does not confirm a product, packaging or delivery date.'),
  packaging: pair(
    'صور الكتالوج الافتراضية توضيحية. تُراجع المواصفات والتعبئة مع المورّد قبل عرض السعر، ولا تمثّل الصور اعتمادًا رسميًا أو تأكيدًا للتوافر.',
    'Default catalogue images are illustrative. Specifications and packaging are reviewed with the supplier before quoting; images are not official approval or confirmation of availability.'),
  assurance: pair(
    'لا يقدّم هذا الدليل تأكيدًا لشهادة أو اعتماد رسمي أو ضمان. تُطلب المستندات الداعمة وتُراجع مع المورّد قبل أي تأكيد.',
    'This guide confirms no certification, official approval or guarantee. Supporting documents must be requested and reviewed with the supplier before any confirmation.'),
  preview: pair(
    'هذا دليل نصي للمعاينة، وليس محادثة مباشرة أو خدمة لإرسال الطلبات. لا يحفظ الاستفسارات ولا يصدر رقمًا مرجعيًا. القراءة اختيارية، ويُشار إلى الصوت المولّد عند توفره. لا يُستخدم الميكروفون.',
    'This is a text preview guide, not live chat or an order-submission service. It saves no inquiries and issues no reference number. Playback is optional, and AI-generated audio is labeled when available. No microphone is used.'),
  fallback: pair(
    'هذا السؤال خارج المعلومات المعتمدة في دليل المعاينة. اختر موضوعًا من القائمة. تُراجع التفاصيل الأخرى مع المورّد لعرض سعر خاص، دون تأكيد سعر أو مخزون أو اعتماد رسمي.',
    'That question is outside the approved preview guide. Choose a listed topic. Other details require supplier review for a private quote, without confirming prices, stock or official approval.'),
};
replies.branches = pair(
  'صلالة في عُمان وسويحان في الإمارات فرعا تنسيق فقط. يُحدّد التحميل من المصنع العُماني المعتمد الذي يحمّل الشحنة فعليًا، والتسليم مباشرة بالشاحنات إلى عنوان المستلم داخل الإمارات فقط.',
  'Salalah in Oman and Swaihan in the UAE are coordination branches only. Pickup is from the approved Omani factory that actually loads the shipment. Road trucks deliver directly to the recipient’s UAE address only.');
replies.quantity = pair(
  'حدّد كمية الأعلاف المطلوبة بالطن أو الكيلوغرام والفئة والتعبئة وعنوان التسليم داخل الإمارات. الحد الأدنى للطلب وحمولة الشاحنة يُراجعان مع المورّد؛ لا توجد كمية دنيا مؤكدة في هذا الدليل.',
  'Specify the requested feed quantity in tonnes or kilograms, category, packaging and UAE delivery address. Minimum order and truck capacity require supplier review; this guide has no confirmed minimum quantity.');
replies.scope = pair(
  'النطاق هو الأعلاف ومدخلات الأعلاف ومشتقاتها فقط. التحميل من المصنع العُماني المعتمد الذي يحمّل الشحنة فعليًا، والنقل بري مباشر إلى عنوان المستلم داخل الإمارات فقط. المنتجات الغذائية البشرية والأسمدة والتسليم خارج الإمارات خارج هذا النطاق.',
  'The scope is feed, feed ingredients and by-products only. Pickup is from the approved Omani factory that actually loads the shipment, with direct road delivery to the recipient’s UAE address only. Human food, fertilizers and delivery outside the UAE are outside this scope.');
const manufacturerReplies = [];
for (const item of Array.isArray(VERIFIED_MANUFACTURERS) ? VERIFIED_MANUFACTURERS : []) {
  if (!item || typeof item.id !== 'string' || !/^[a-z0-9-]+$/.test(item.id)
    || ![item.name?.ar, item.name?.en, item.location?.ar, item.location?.en, item.feed?.ar, item.feed?.en, item.source].every(value => typeof value === 'string' && value.trim())) continue;
  const locationLabel = item.locationType === 'factory' ? pair('موقع المصنع المنشور', 'Published factory location')
    : item.locationType === 'public-contact' ? pair('موقع التواصل المنشور، وليس نقطة تحميل مؤكدة', 'Published contact location, not a confirmed pickup site')
      : item.locationType === 'region-only' ? pair('المنطقة المنشورة؛ نقطة التحميل غير محددة', 'Published region; pickup site unspecified')
        : pair('موقع الإنتاج', 'Production site');
  const products = Array.isArray(item.products) ? item.products.filter(product => typeof product?.ar === 'string' && typeof product?.en === 'string' && categories.some(category => category.id === product.category)) : [];
  const fact = pair(
    `${item.name.ar} — ${locationLabel.ar}: ${item.location.ar}. ${item.feed.ar}${products.length ? ` أمثلة: ${products.map(product => product.ar).join('، ')}.` : ''}${item.note?.ar ? ` ${item.note.ar}` : ''} المصدر: ${item.source}${item.productSource && item.productSource !== item.source ? `؛ مصدر المنتجات: ${item.productSource}` : ''}${item.locationSource && item.locationSource !== item.source ? `؛ مصدر الموقع: ${item.locationSource}` : ''}.`,
    `${item.name.en} — ${locationLabel.en}: ${item.location.en}. ${item.feed.en}${products.length ? ` Examples: ${products.map(product => product.en).join(', ')}.` : ''}${item.note?.en ? ` ${item.note.en}` : ''} Source: ${item.source}${item.productSource && item.productSource !== item.source ? `; product source: ${item.productSource}` : ''}${item.locationSource && item.locationSource !== item.source ? `; location source: ${item.locationSource}` : ''}.`);
  manufacturerReplies.push(fact);
  replies[`manufacturer:${item.id}`] = pair(
    `${fact.ar} تُراجع الأصناف والتوافر والمستندات مع المورّد؛ يُؤكد مصنع التحميل الفعلي للشحنة قبل عرض السعر الخاص.`,
    `${fact.en} Products, availability and documents require supplier review; the actual loading factory for the shipment is confirmed before a private quote.`);
}
replies.manufacturers = manufacturerReplies.length ? pair(
  `${manufacturerReplies.map(item => item.ar).join('\n\n')} هذه معلومات مصانع وليست تأكيدًا لمخزون أو شهادة أو مصنع تحميل شحنة بعينها. تُراجع تفاصيل الشحنة مع المورّد قبل عرض سعر خاص.`,
  `${manufacturerReplies.map(item => item.en).join('\n\n')} These are manufacturer facts, not confirmed stock, certification or a loading factory for a specific shipment. Shipment details require supplier review before a private quote.`)
  : pair('لم تُضف معلومات مصانع موثّقة إلى هذا الدليل بعد. يُراجع المصنع العُماني المعتمد ونقطة التحميل الفعلية مع المورّد قبل عرض سعر خاص.', 'Verified manufacturer facts have not been added to this guide yet. The approved Omani factory and actual pickup site require supplier review before a private quote.');
const descriptions = {
  camels: pair('للإبل؛ تُراجع التركيبة حسب مرحلة التربية والاستخدام.', 'For camels; formulation is reviewed for the rearing stage and intended use.'),
  cattle: pair('للأبقار؛ تُراجع التركيبة حسب التربية أو إنتاج الحليب.', 'For cattle; formulation is reviewed for rearing or dairy production.'),
  poultry: pair('للدواجن؛ تُراجع التركيبة حسب الطيور ومرحلة التربية.', 'For poultry; formulation is reviewed for the bird type and rearing stage.'),
  'sheep-goats': pair('للأغنام والماعز؛ تُراجع التركيبة حسب الحيوان ومرحلة التربية.', 'For sheep and goats; formulation is reviewed for the animal and rearing stage.'),
  aquaculture: pair('للأسماك والروبيان؛ تُراجع التركيبة وحجم الحبيبات حسب النوع ومرحلة النمو.', 'For fish and shrimp; formulation and pellet size are reviewed for the species and growth stage.'),
  'raw-materials': pair('مدخلات ومشتقات للاستخدام في الأعلاف فقط؛ يُراجع نوع المادة ومواصفاتها مع المورّد.', 'Ingredients and by-products for feed use only; material type and specifications require supplier review.'),
};
for (const {id, label} of categories) {
  replies[`category:${id}`] = pair(
    `${label.ar}: ${descriptions[id].ar} فئة في الكتالوج التجاري فقط. تُراجع الأصناف والمواصفات والتعبئة والتوافر مع المورّد قبل عرض سعر خاص.`,
    `${label.en}: ${descriptions[id].en} A trade catalogue category only. Products, specifications, packaging and availability are reviewed with the supplier before a private quote.`);
}
export const CUSTOMER_PUBLIC = freeze({
  version: 'customer-local-faq-3',
  scopeDate: '2026-12-09',
  languages: ['ar', 'en'],
  currencyPreferences: ['OMR', 'AED'],
  categories,
  topics: [
    {id: 'categories', label: pair('فئات المنتجات', 'Product categories')},
    {id: 'route', label: pair('مسار التوريد', 'Delivery route')},
    {id: 'quote', label: pair('عرض سعر خاص', 'Private quote')},
    {id: 'availability', label: pair('التوافر والتسليم', 'Availability & delivery')},
    {id: 'packaging', label: pair('الصور والتعبئة', 'Images & packaging')},
    {id: 'assurance', label: pair('الشهادات والاعتمادات', 'Certificates & approvals')},
    {id: 'preview', label: pair('حدود المعاينة والصوت', 'Preview & voice limits')},
    {id: 'branches', label: pair('فروع التنسيق', 'Coordination branches')},
    {id: 'manufacturers', label: pair('المصانع والأعلاف', 'Manufacturers & feed')},
    {id: 'quantity', label: pair('الكمية المطلوبة', 'Requested quantity')},
    {id: 'scope', label: pair('نطاق الخدمة', 'Service scope')},
  ],
});
freeze(replies);
export const isCustomerLanguage = language => language === 'ar' || language === 'en';

// Reject unknown keys, prototypes, accessors and symbols rather than copying an
// arbitrary owner object and attempting to remove confidential fields later.
function readRequest(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  try {
    const proto = Object.getPrototypeOf(input);
    if (proto !== Object.prototype && proto !== null) return null;
    const descriptors = Object.getOwnPropertyDescriptors(input);
    const result = Object.create(null);
    for (const key of Reflect.ownKeys(descriptors)) {
      if (!['topic', 'category', 'language', 'currency'].includes(key)) return null;
      if (!Object.hasOwn(descriptors[key], 'value')) return null;
      result[key] = descriptors[key].value;
    }
    return result;
  } catch { return null; }
}

export function approvedCustomerReply(replyId, language) {
  if (!isCustomerLanguage(language) || typeof replyId !== 'string') return null;
  if (replyId.startsWith('faq:')) {
    const ids = replyId.slice(4).split('+');
    if (ids.length < 2 || ids.length > 4 || new Set(ids).size !== ids.length || ids.some(id => id === 'fallback' || !Object.hasOwn(replies, id))) return null;
    return ids.map(id => replies[id][language]).join('\n\n');
  }
  if (!Object.hasOwn(replies, replyId)) return null;
  return replies[replyId][language];
}

/**
 * Pure read-only answer interface: {topic, language, category?, currency?}.
 * topic is a listed topic ID, or 'product' with an approved category ID.
 * Currency is preference metadata only; unsupported values reject the request.
 * Do not pass owner drafts, invoice records, arbitrary search terms or uploads.
 * Invalid input receives fixed fallback copy and never echoes any input.
 */
export function projectCustomerAnswer(input) {
  const request = readRequest(input);
  const language = isCustomerLanguage(request?.language) ? request.language : 'en';
  const currency = request?.currency;
  let valid = !!request && isCustomerLanguage(request.language)
    && (currency === undefined || CUSTOMER_PUBLIC.currencyPreferences.includes(currency));
  let replyId = 'fallback';
  if (valid && request.topic === 'product') {
    if (categories.some(item => item.id === request.category)) replyId = `category:${request.category}`;
  } else if (valid && request.category === undefined && CUSTOMER_PUBLIC.topics.some(item => item.id === request.topic)) {
    replyId = request.topic;
  }
  valid = valid && replyId !== 'fallback';
  return freeze({
    version: CUSTOMER_PUBLIC.version,
    status: valid ? 'approved' : 'fallback',
    language,
    replyId,
    text: approvedCustomerReply(replyId, language),
    category: valid && request.topic === 'product' ? request.category : null,
    currencyPreference: valid && currency !== undefined ? currency : null,
    quoteOnly: true,
    availability: 'unconfirmed',
  });
}
