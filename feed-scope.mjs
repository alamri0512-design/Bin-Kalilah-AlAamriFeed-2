// The public scope is feed and feed ingredients only. No inventory or price data.
export const FEED_CATEGORIES = Object.freeze([
  Object.freeze(['camels', 'أعلاف الإبل', 'Camel feed']),
  Object.freeze(['cattle', 'أعلاف الأبقار', 'Cattle feed']),
  Object.freeze(['poultry', 'أعلاف الدواجن', 'Poultry feed']),
  Object.freeze(['sheep-goats', 'أعلاف الأغنام والماعز', 'Sheep & goat feed']),
  Object.freeze(['aquaculture', 'أعلاف الأسماك والروبيان', 'Fish & shrimp feed']),
  Object.freeze(['raw-materials', 'مدخلات الأعلاف ومشتقاتها', 'Feed ingredients & by-products']),
]);
export const FEED_CATEGORY_IDS = Object.freeze(FEED_CATEGORIES.map(([id]) => id));
export const PREVIEW_MEDIA_SLOTS = Object.freeze(['hero', 'feed', 'salalah', 'swaihan']);
export const LOADING_ORIGIN = Object.freeze([
  'المطاحن العُمانية في مسقط أو المصنع العُماني المعتمد الذي يحمّل الشحنة فعليًا.',
  'Oman Mills in Muscat or the approved Omani factory that actually loads the shipment.',
]);
