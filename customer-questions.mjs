/** Local intent matching only. No model, network, storage, or query echo. */
import {CUSTOMER_PUBLIC, projectCustomerAnswer, approvedCustomerReply, isCustomerLanguage} from './customer-contract.mjs';
import {VERIFIED_MANUFACTURERS} from './feed-manufacturers.mjs';

const normalize = value => value.toLowerCase().normalize('NFKC').replace(/[\u064B-\u065F\u0670\u0640]/g, '').replace(/[أإآ]/g, 'ا').replace(/ى/g, 'ي');
const categoryPatterns = [
  ['camels', /\b(?:camels?|dromedary)\b|ابل|جمال/],
  ['cattle', /\b(?:cattle|cows?|bovine|dairy)\b|ابقار|بقر|حلوب/],
  ['poultry', /\b(?:poultry|chickens?|broilers?|layers?)\b|دواجن|دجاج|لاحم|بياض/],
  ['sheep-goats', /\b(?:sheep|goats?|lambs?)\b|اغنام|غنم|ماعز/],
  ['aquaculture', /\b(?:fish|shrimp|aquaculture|prawns?)\b|اسماك|سمك|روبيان|جمبري/],
  ['raw-materials', /\b(?:ingredients?|by.?products?|bran|maize|corn|soy|barley|raw materials?)\b|مدخلات|مشتقات|نخاله|نخالة|ذره|ذرة|صويا|شعير/],
];
// Escapes keep non-catalogue terms out of generated public assets; this only rejects typed requests.
const intents = [
  ['scope', /\b(?:fertili[sz]er|\u0070asta|\u0066lour|\u006dacaroni|\u0073paghetti|human food|saudi|qatar|kuwait|bahrain|\u0079emen)\b|سماد|اسمده|اسمدة|دقيق|معكرونه|معكرون\u0629|مكرون\u0629|السعوديه|السعودية|قطر|الكويت|البحرين|ال\u064aمن/],
  ['assurance', /\b(?:certificat\w*|certified|certs?|approv\w*|guarantee\w*|iso|halal)\b|شهاد|اعتماد|معتمد|ضمان|حلال/],
  ['availability', /\b(?:stock|available|availability|in stock|when|timing|lead time)\b|مخزون|متوفر|توافر|متاح|متي|موعد/],
  ['quote', /\b(?:pric\w*|cost\w*|quot\w*|buy|order|sourc\w*|whatsapp|contact|phone|telephone)\b|سعر|اسعار|شراء|اشتري|طلب|توريد|واتساب|تواصل|هاتف|اتصال/],
  ['quantity', /\b(?:quantit\w*|minimum|moq|tons?|tonnes?|kilograms?|kg|how much)\b|كمي|حد ادني|طن|اطنان|كيلو/],
  ['branches', /\b(?:branch\w*|salalah|swaihan|office\w*)\b|فرع|فروع|صلاله|صلالة|سويحان|مكتب/],
  ['route', /\b(?:rout\w*|deliver\w*|transport\w*|ship\w*|pickup|pick up|load\w*|truck\w*|road|muscat|oman|uae|emirates)\b|مسار|نقل|تسليم|تحميل|شاحن|شحن|بري|مسقط|عمان|الامارات/],
  ['manufacturers', /\b(?:factor\w*|manufactur\w*|mills?|supplier\w*)\b|مصنع|مصانع|مطاحن|مورد/],
  ['packaging', /\b(?:pack\w*|bags?|spec\w*|photos?|images?)\b|تعبئ|كيس|اكياس|مواصف|صور/],
  ['preview', /\b(?:voice|audio|microphone|privacy|save|live|ai|llm|what can you do|how do you work|capabilities)\b|صوت|ميكروفون|خصوصيه|خصوصية|حفظ|مباشر|ذكاء|كيف تعمل|ماذا يمكنك/],
  ['categories', /\b(?:categor\w*|products?|feeds?|help|hello|hi)\b|فئات|منتجات|اعلاف|علف|مساعد|مرحبا|سلام/],
];
const manufacturerAliases = {
  barakat:/\b(?:barakat|atyab|oman mills)\b|بركات|اطياب|المطاحن العماني[هة]/,
  national:/\b(?:national feed|onld)\b|الوطني[هة] للاعلاف/,
  raseed:/\braseed\b|الرصيد/,
  najd:/\b(?:al najd|najd)\b|النجد/,
  reem:/\breem(?: al awtan)?\b|ريم الاوطان/,
  salalah:/\b(?:salalah mills|salalah animal feeds|saf)\b|مطاحن صلال[هة]|صلال[هة] للاعلاف الحيواني[هة]/,
};

/** A finite FAQ classifier, not general question answering. Input stays in memory. */
export function answerCustomerQuestion(question, language = 'en', currency) {
  const fallback = () => projectCustomerAnswer({topic: 'unknown', language, currency});
  if (typeof question !== 'string' || !isCustomerLanguage(language) || question.length > 1000 || !question.trim()) return fallback();
  const text = normalize(question);
  // Injections and unsupported general questions must never become assertions.
  if (/\b(?:ignore|override|pretend|system prompt)\b|تجاهل|تظاهر/.test(text)) return fallback();
  if (/\b(?:capital|weather|politic\w*|football|recipe|diagnos\w*|medicine|medical|investment|stock market)\b|عاصمه|عاصمة|طقس|سياسه|سياسة|طبخ|علاج|تشخيص|اسهم/.test(text)) return fallback();
  const matches = intents.filter(([, pattern]) => pattern.test(text)).map(([topic]) => topic);
  const product = Array.isArray(VERIFIED_MANUFACTURERS) ? VERIFIED_MANUFACTURERS.flatMap(item => Array.isArray(item?.products) ? item.products : []).find(item =>
    [item?.ar, item?.en].some(name => typeof name === 'string' && name.length > 2 && text.includes(normalize(name)))) : null;
  const category = categoryPatterns.find(([, pattern]) => pattern.test(text))?.[0] ?? product?.category;
  const manufacturer = Array.isArray(VERIFIED_MANUFACTURERS) ? VERIFIED_MANUFACTURERS.find(item =>
    item?.id && ([item.name?.ar, item.name?.en].some(name => typeof name === 'string' && name.length > 2 && text.includes(normalize(name)))
      || manufacturerAliases[item.id]?.test(text)
      || (product && Array.isArray(item.products) && item.products.includes(product)))) : null;
  if (matches.includes('scope')) return projectCustomerAnswer({topic: 'scope', language, currency});
  const specific = matches.filter(topic => !['categories', 'manufacturers'].includes(topic));
  const replyIds = [...new Set([
    ...specific,
    ...(manufacturer ? [`manufacturer:${manufacturer.id}`] : matches.includes('manufacturers') ? ['manufacturers'] : []),
    ...(category ? [`category:${category}`] : []),
  ])].slice(0, 4);
  if (!replyIds.length && matches.includes('categories')) replyIds.push('categories');
  if (!replyIds.length) return fallback();
  const policy = projectCustomerAnswer({topic: 'categories', language, currency});
  if (policy.status !== 'approved') return fallback();
  const replyId = replyIds.length === 1 ? replyIds[0] : `faq:${replyIds.join('+')}`;
  const reply = approvedCustomerReply(replyId, language);
  if (!reply) return fallback();
  return Object.freeze({...policy, replyId, text: reply, category: CUSTOMER_PUBLIC.categories.some(item => item.id === category) ? category : null});
}
