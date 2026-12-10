// Public, sourced animal-feed records; availability and actual loading sites are confirmed per shipment.
const pair = (ar,en) => Object.freeze({ar,en});
const product = (ar,en,category,source) => Object.freeze({ar,en,category,source});
const record = ({id,name,location,locationType,feed,note,products,locationSource,productSource}) => Object.freeze({
 id,name,location,locationType,feed,note,products:Object.freeze(products),source:productSource,locationSource,productSource,
});
const atyab='https://atyabgroup.com/animal-feed';
const national='https://onld.om/en/category/3/ruminant-feed';
const poultry='https://onld.om/en/category/4/poultry-feed';
const salalah='https://salalah-mills.com/sector/animal-feed/';
const ona='https://omannews.gov.om/topics/ar/116/show/401813';
const retailer='https://bs.b3na.com/';
export const VERIFIED_MANUFACTURERS = Object.freeze([
 record({id:'barakat',name:pair('بركات للأعلاف · المطاحن العُمانية / مجموعة أطياب','Barakat Feed · Oman Mills / Atyab Group'),
  location:pair('ص.ب. 566، روي 112، مسقط، سلطنة عُمان','PO Box 566, Ruwi 112, Muscat, Oman'),locationType:'public-contact',
  feed:pair('بركات علامة أعلاف تابعة لمجموعة أطياب.','Barakat is an animal feed brand within Atyab Group.'),
  note:pair('هذا عنوان المراسلات. عنوان بوابة التحميل يُؤكَّد مع الشحنة.','This is the postal address. The loading gate is confirmed for each shipment.'),
  locationSource:'https://atyabgroup.com/contact-us',productSource:atyab,
  products:[product('علف تربية العجول','Calf Rearer','cattle'),product('مكعبات أعلاف الأغنام','Sheep Cubes','sheep-goats'),product('علف بادئ دجاج اللحم','Broiler Starter','poultry'),product('علف ناهي دجاج اللحم','Broiler Finisher','poultry'),product('علف الدجاج البيّاض','Layer Feed','poultry'),product('رقائق الشعير','Flaked Barley','raw-materials')]}),
 record({id:'national',name:pair('الوطنية للأعلاف · الشركة الوطنية العمانية لتنمية الثروة الحيوانية','National Feed · Omani National Livestock Development Co.'),
  location:pair('مصنع الأعلاف والأعلاف الخشنة، ريسوت، صلالة، سلطنة عُمان','Feed mill and roughage plant, Raysut, Salalah, Oman'),locationType:'factory',
  feed:pair('أعلاف المجترات والدواجن.','Ruminant and poultry feed.'),
  locationSource:'https://yellowpages.om/yp/listing/omani-national-livestock-development-co-saoc',productSource:national,
  products:[product('علف شامل للإبل','Shamil Camel Feed','camels'),product('علف إدرار الحليب 18% أو 21%','Dairy Feed, 18% or 21%','cattle','https://onld.om/en/product/21/dairy-feed'),product('علف الأغنام','Sheep Feed','sheep-goats'),product('علف دجاج بادي','Broiler Starter','poultry',poultry),product('علف دجاج بيّاض','Layer Feed','poultry',poultry),product('علف دجاج ناهي','Broiler Finisher','poultry',poultry)]}),
 record({id:'raseed',name:pair('أعلاف الرصيد','Al Raseed Feeds'),
  location:pair('منطقة ريسوت الصناعية، صلالة، ظفار','Raysut Industrial City, Salalah, Dhofar'),locationType:'region-only',
  feed:pair('نخالة قمح وأعلاف للمجترات والأغنام.','Wheat bran and feed for ruminants and sheep.'),
  note:pair('الموقع للمنطقة الصناعية. المنتجات كما تظهر في إعلانات بائع وصور العبوات، وليست قائمة المصنع.','The location is the industrial area. Products are listed by a retailer and shown on packaging, not in a factory catalogue.'),
  locationSource:'https://www.icpcredit.com/Report/ReportRequest?companyID=544814',productSource:retailer+'Products/681029e834b75',
  products:[product('نخالة قمح الرصيد','Al Raseed wheat bran','raw-materials',retailer+'ProductDetails/6914863b236de'),product('الصافي — علف مجترات عام','Al Safi general ruminant feed','cattle',retailer+'ProductDetails/68102bcf5b1da'),product('علف الرصيد للأغنام','Al Raseed sheep feed','sheep-goats',retailer+'ProductDetails/68102af8f1f9f')]}),
 record({id:'najd',name:pair('شركة النجد للتنمية الزراعية','Al Najd Agriculture Development Company'),
  location:pair('حنفيت، ولاية ثمريت، محافظة ظفار','Hanfeet, Thumrait, Dhofar Governorate'),locationType:'region-only',
  feed:pair('إنتاج أعلاف حيوانية من المزرعة.','Animal fodder produced at the farm.'),
  note:pair('هذا موقع الإنتاج الزراعي؛ لم يُنشر عنوان مصنع خلط أعلاف مرتبط بهذا السجل.','This is the agricultural production site. A compound feed plant address is not documented for this listing.'),
  locationSource:ona,productSource:ona,
  products:[product('أعلاف حيوانية / دريس — فئة إنتاج','Animal fodder and hay — product family','raw-materials')]}),
 record({id:'reem',name:pair('مصنع ريم الأوطان للأعلاف','Reem Al Awtan Feed Factory'),
  location:pair('عنوان الإنتاج غير موثق علنًا','Production address not publicly verified'),locationType:'unknown',
  feed:pair('أعلاف الدواجن البيّاضة واللاحمة.','Layer and broiler feed.'),
  note:pair('أسماء الصنفين من صور عبوات منشورة.','Both product names are from publicly listed packaging.'),
  locationSource:null,productSource:retailer+'Products/6802db3ced347',
  products:[product('علف بيض طبيعي — 25 كجم','Natural layer feed — 25 kg','poultry',retailer+'ProductDetails/680dedaadb64a'),product('علف لحم طبيعي — 25 كجم','Natural broiler feed — 25 kg','poultry',retailer+'ProductDetails/680ded42735ff')]}),
 record({id:'salalah',name:pair('مطاحن صلالة · صلالة للأعلاف الحيوانية','Salalah Mills · Salalah Animal Feeds (SAF)'),
  location:pair('مصنع صلالة للأعلاف الحيوانية، المنطقة الصناعية بريسوت، صلالة، سلطنة عُمان','Salalah Animal Feeds factory, Raysut Industrial Estate, Salalah, Oman'),locationType:'factory',
  feed:pair('تركيبات أعلاف للدواجن والأبقار والإبل والأغنام والماعز.','Feed formulations for poultry, cattle, camels, sheep and goats.'),
  note:pair('الأسماء فئات تركيبات إنتاج؛ لا تشير إلى عبوات بعينها.','These are production categories, not individual packaged items.'),
  locationSource:salalah,productSource:salalah,
  products:[product('تركيبات أعلاف الدواجن اللاحمة','Broiler feed formulations','poultry'),product('تركيبات أعلاف الدواجن البيّاضة','Layer feed formulations','poultry'),product('تركيبات أعلاف الأبقار','Cattle feed formulations','cattle'),product('تركيبات أعلاف الإبل','Camel feed formulations','camels'),product('تركيبات أعلاف الأغنام','Sheep feed formulations','sheep-goats'),product('تركيبات أعلاف الماعز','Goat feed formulations','sheep-goats')]}),
]);
