import {FEED_CATEGORIES} from './feed-scope.mjs';

// Main business telephone previously supplied by the owner; its WhatsApp link was checked.
const WHATSAPP = '96899088000';
export function quoteWhatsappUrl(lang, category) {
  const ar = lang === 'ar';
  const id = typeof category === 'string' ? category : category?.id;
  const match = FEED_CATEGORIES.find(([key]) => key === id);
  const message = match
    ? (ar ? `مرحبًا، أود الاستفسار عن توريد ${match[1]} والحصول على عرض سعر للتسليم داخل الإمارات.` : `Hello, I would like a quote for ${match[2].toLowerCase()} delivered within the UAE.`)
    : (ar ? 'مرحبًا، أود الاستفسار عن توريد الأعلاف والحصول على عرض سعر للتسليم داخل الإمارات.' : 'Hello, I would like an animal feed quote for delivery within the UAE.');
  return `https://wa.me/${WHATSAPP}?text=${encodeURIComponent(message)}`;
}
