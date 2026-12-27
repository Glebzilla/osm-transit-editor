import type { LonLat, OsmData, OsmMember, OsmNode, OsmRelation, OsmWay } from '../osm/types';
import type { CreatedStop, RouteDraft, RouteStop } from './drive';

export interface RouteMeta {
  ref: string;
  name: string;
  from: string;
  to: string;
  route: string;
  operator: string;
  network: string;
  /** Язык автоназвания маршрута (ru, en, fr, …); не задан — русский. */
  nameLanguage?: string;
  /** Дополнительные теги из редактора: дополняют стандартные и переопределяют их. */
  tags?: Record<string, string>;
}

function esc(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const MODE_TAG: Record<string, string> = { bus: 'bus', tram: 'tram', trolleybus: 'trolleybus', rail: 'train' };

interface RouteNameWords {
  bus: string;
  tram: string;
  trolleybus: string;
  /** Дополнительные виды транспорта (если не заданы — используется слово для автобуса). */
  ebus?: string;
  rail?: string;
  subway?: string;
  colon: string;
  /** Пометка кольцевого маршрута в автоназвании, например «кольцевой» / «circular». */
  circular: string;
}

export type RouteNameKind = 'bus' | 'ebus' | 'trolleybus' | 'tram' | 'rail' | 'subway';

/** Слова автоназвания маршрута по языкам (OSM-названия в стране/регионе). */
const ROUTE_NAME_WORDS: Record<string, RouteNameWords> = {
  ru: { bus: 'Автобус', tram: 'Трамвай', trolleybus: 'Троллейбус', ebus: 'Электробус', rail: 'Поезд', subway: 'Метро', colon: ': ', circular: 'кольцевой' },
  uk: { bus: 'Автобус', tram: 'Трамвай', trolleybus: 'Тролейбус', ebus: 'Електробус', rail: 'Потяг', subway: 'Метро', colon: ': ', circular: 'кільцевий' },
  be: { bus: 'Аўтобус', tram: 'Трамвай', trolleybus: 'Тралейбус', ebus: 'Электробус', rail: 'Цягнік', subway: 'Метро', colon: ': ', circular: 'кальцавы' },
  pl: { bus: 'Autobus', tram: 'Tramwaj', trolleybus: 'Trolejbus', ebus: 'Autobus elektryczny', rail: 'Pociąg', subway: 'Metro', colon: ': ', circular: 'okrężny' },
  cs: { bus: 'Autobus', tram: 'Tramvaj', trolleybus: 'Trolejbus', ebus: 'Elektrobus', rail: 'Vlak', subway: 'Metro', colon: ': ', circular: 'okružní' },
  sk: { bus: 'Autobus', tram: 'Električka', trolleybus: 'Trolejbus', ebus: 'Elektrobus', rail: 'Vlak', subway: 'Metro', colon: ': ', circular: 'okružná' },
  hu: { bus: 'Autóbusz', tram: 'Villamos', trolleybus: 'Trolibusz', ebus: 'Elektromos autóbusz', rail: 'Vonat', subway: 'Metró', colon: ': ', circular: 'körjárat' },
  ro: { bus: 'Autobuz', tram: 'Tramvai', trolleybus: 'Troleibuz', ebus: 'Autobuz electric', rail: 'Tren', subway: 'Metrou', colon: ': ', circular: 'circular' },
  bg: { bus: 'Автобус', tram: 'Трамвай', trolleybus: 'Тролейбус', ebus: 'Електробус', rail: 'Влак', subway: 'Метро', colon: ': ', circular: 'кръгов' },
  el: { bus: 'Λεωφορείο', tram: 'Τραμ', trolleybus: 'Τρόλεϊ', ebus: 'Ηλεκτρικό λεωφορείο', rail: 'Τρένο', subway: 'Μετρό', colon: ': ', circular: 'κυκλικό' },
  tr: { bus: 'Otobüs', tram: 'Tramvay', trolleybus: 'Troleybüs', ebus: 'Elektrikli otobüs', rail: 'Tren', subway: 'Metro', colon: ': ', circular: 'dairesel' },
  de: { bus: 'Bus', tram: 'Straßenbahn', trolleybus: 'Trolleybus', ebus: 'Elektrobus', rail: 'Zug', subway: 'U-Bahn', colon: ': ', circular: 'Ringlinie' },
  fr: { bus: 'Bus', tram: 'Tramway', trolleybus: 'Trolleybus', ebus: 'Bus électrique', rail: 'Train', subway: 'Métro', colon: ' : ', circular: 'circulaire' },
  es: { bus: 'Autobús', tram: 'Tranvía', trolleybus: 'Trolebús', ebus: 'Autobús eléctrico', rail: 'Tren', subway: 'Metro', colon: ': ', circular: 'circular' },
  pt: { bus: 'Autocarro', tram: 'Elétrico', trolleybus: 'Trólei', ebus: 'Autocarro elétrico', rail: 'Comboio', subway: 'Metro', colon: ': ', circular: 'circular' },
  'pt-br': { bus: 'Ônibus', tram: 'Bonde', trolleybus: 'Trólebus', ebus: 'Ônibus elétrico', rail: 'Trem', subway: 'Metrô', colon: ': ', circular: 'circular' },
  it: { bus: 'Autobus', tram: 'Tram', trolleybus: 'Filobus', ebus: 'Autobus elettrico', rail: 'Treno', subway: 'Metropolitana', colon: ': ', circular: 'circolare' },
  nl: { bus: 'Bus', tram: 'Tram', trolleybus: 'Trolleybus', ebus: 'Elektrische bus', rail: 'Trein', subway: 'Metro', colon: ': ', circular: 'cirkellijn' },
  sv: { bus: 'Buss', tram: 'Spårvagn', trolleybus: 'Trådbuss', ebus: 'Elbuss', rail: 'Tåg', subway: 'Tunnelbana', colon: ': ', circular: 'cirkulär' },
  no: { bus: 'Buss', tram: 'Trikk', trolleybus: 'Trolleybuss', ebus: 'Elbuss', rail: 'Tog', subway: 'T-bane', colon: ': ', circular: 'ringlinje' },
  da: { bus: 'Bus', tram: 'Sporvogn', trolleybus: 'Trolleybus', ebus: 'Elbus', rail: 'Tog', subway: 'Metro', colon: ': ', circular: 'ringlinje' },
  fi: { bus: 'Bussi', tram: 'Raitiovaunu', trolleybus: 'Johdinauto', ebus: 'Sähköbussi', rail: 'Juna', subway: 'Metro', colon: ': ', circular: 'rengaslinja' },
  is: { bus: 'Strætó', tram: 'Sporvagn', trolleybus: 'Trolleybuss', ebus: 'Rafmagnsstrætó', rail: 'Lest', subway: 'Metro', colon: ': ', circular: 'hringlaga' },
  et: { bus: 'Buss', tram: 'Tramm', trolleybus: 'Troll', ebus: 'Elektribuss', rail: 'Rong', subway: 'Metro', colon: ': ', circular: 'ringliin' },
  lv: { bus: 'Autobuss', tram: 'Tramvajs', trolleybus: 'Trolejbuss', ebus: 'Elektrobuss', rail: 'Vilciens', subway: 'Metro', colon: ': ', circular: 'apļveida' },
  lt: { bus: 'Autobusas', tram: 'Tramvajus', trolleybus: 'Troleibusas', ebus: 'Elektrobusas', rail: 'Traukinys', subway: 'Metro', colon: ': ', circular: 'žiedinis' },
  hr: { bus: 'Autobus', tram: 'Tramvaj', trolleybus: 'Trolejbus', ebus: 'Električni autobus', rail: 'Vlak', subway: 'Metro', colon: ': ', circular: 'kružni' },
  sr: { bus: 'Аутобус', tram: 'Трамвај', trolleybus: 'Тролејбус', ebus: 'Електрични аутобус', rail: 'Воз', subway: 'Метро', colon: ': ', circular: 'кружни' },
  bs: { bus: 'Autobus', tram: 'Tramvaj', trolleybus: 'Trolejbus', ebus: 'Električni autobus', rail: 'Voz', subway: 'Metro', colon: ': ', circular: 'kružni' },
  sl: { bus: 'Avtobus', tram: 'Tramvaj', trolleybus: 'Trolejbus', ebus: 'Električni avtobus', rail: 'Vlak', subway: 'Metro', colon: ': ', circular: 'krožni' },
  mk: { bus: 'Автобус', tram: 'Трамвај', trolleybus: 'Тролејбус', ebus: 'Електробус', rail: 'Воз', subway: 'Метро', colon: ': ', circular: 'кружен' },
  sq: { bus: 'Autobuz', tram: 'Tramvaj', trolleybus: 'Trolejbus', ebus: 'Autobus elektrik', rail: 'Tren', subway: 'Metro', colon: ': ', circular: 'rrethor' },
  mt: { bus: 'Xarabank', tram: 'Tram', trolleybus: 'Trolleybus', ebus: 'Xarabank elettriku', rail: 'Ferrovija', subway: 'Metro', colon: ': ', circular: 'ċirkolari' },
  ga: { bus: 'Bus', tram: 'Tram', trolleybus: 'Trolleybus', ebus: 'Bus leictreach', rail: 'Traein', subway: 'Meitreo', colon: ': ', circular: 'ciorclach' },
  ca: { bus: 'Autobús', tram: 'Tramvia', trolleybus: 'Troleybús', ebus: 'Autobús elèctric', rail: 'Tren', subway: 'Metro', colon: ': ', circular: 'circular' },
  lb: { bus: 'Bus', tram: 'Tram', trolleybus: 'Trolleybus', ebus: 'Elektresche Bus', rail: 'Zuch', subway: 'Metro', colon: ': ', circular: 'Ronn' },
  hy: { bus: 'Ավտոբուս', tram: 'Տրամվայ', trolleybus: 'Տրոլեյբուս', ebus: 'Էլեկտրոավտոբուս', rail: 'Գնացք', subway: 'Մետրո', colon: ': ', circular: 'շրջանաձև' },
  ka: { bus: 'ავტობუსი', tram: 'ტრამვაი', trolleybus: 'ტროლეიბუსი', ebus: 'ელექტროავტობუსი', rail: 'მატარებელი', subway: 'მეტრო', colon: ': ', circular: 'წრიული' },
  az: { bus: 'Avtobus', tram: 'Tramvay', trolleybus: 'Trolleybus', ebus: 'Elektrik avtobus', rail: 'Qatar', subway: 'Metro', colon: ': ', circular: 'dairəvi' },
  kk: { bus: 'Автобус', tram: 'Трамвай', trolleybus: 'Троллейбус', ebus: 'Электробус', rail: 'Пойыз', subway: 'Метро', colon: ': ', circular: 'айналмалы' },
  ky: { bus: 'Автобус', tram: 'Трамвай', trolleybus: 'Троллейбус', ebus: 'Электробус', rail: 'Поезд', subway: 'Метро', colon: ': ', circular: 'тегерек' },
  uz: { bus: 'Avtobus', tram: 'Tramvay', trolleybus: 'Trolleybus', ebus: 'Elektrobus', rail: 'Poyezd', subway: 'Metro', colon: ': ', circular: 'aylanma' },
  tg: { bus: 'Автобус', tram: 'Трамвай', trolleybus: 'Троллейбус', ebus: 'Электробус', rail: 'Қатора', subway: 'Метро', colon: ': ', circular: 'даврагӣ' },
  tk: { bus: 'Awtobus', tram: 'Tramwaý', trolleybus: 'Trolleýbus', ebus: 'Elektrobus', rail: 'Otly', subway: 'Metro', colon: ': ', circular: 'tegelek' },
  mn: { bus: 'Автобус', tram: 'Трамвай', trolleybus: 'Троллейбус', ebus: 'Цахилгаан автобус', rail: 'Галт тэрэг', subway: 'Метро', colon: ': ', circular: 'цагираг' },
  he: { bus: 'אוטובוס', tram: 'חשמלית', trolleybus: 'טרוליבוס', ebus: 'אוטובוס חשמלי', rail: 'רכבת', subway: 'מטרו', colon: ': ', circular: 'מעגלי' },
  ar: { bus: 'حافلة', tram: 'ترام', trolleybus: 'ترولي باص', ebus: 'حافلة كهربائية', rail: 'قطار', subway: 'مترو', colon: ': ', circular: 'دائري' },
  fa: { bus: 'اتوبوس', tram: 'تراموا', trolleybus: 'ترولی‌باس', ebus: 'اتوبوس برقی', rail: 'قطار', subway: 'مترو', colon: ': ', circular: 'دایره‌ای' },
  ps: { bus: 'بس', tram: 'ټرام', trolleybus: 'ټرولی‌بس', ebus: 'بریښنایی بس', rail: 'ریل', subway: 'میټرو', colon: ': ', circular: 'ګرد' },
  ur: { bus: 'بس', tram: 'ٹرام', trolleybus: 'ٹرالی بس', ebus: 'الیکٹرک بس', rail: 'ٹرین', subway: 'میٹرو', colon: ': ', circular: 'دائرہ دار' },
  hi: { bus: 'बस', tram: 'ट्राम', trolleybus: 'ट्रॉलीबस', ebus: 'इलेक्ट्रिक बस', rail: 'ट्रेन', subway: 'मेट्रो', colon: ': ', circular: 'गोलाकार' },
  bn: { bus: 'বাস', tram: 'ট্রাম', trolleybus: 'ট্রলিবাস', ebus: 'বৈদ্যুতিক বাস', rail: 'ট্রেন', subway: 'মেট্রো', colon: ': ', circular: 'বৃত্তাকার' },
  ne: { bus: 'बस', tram: 'ट्राम', trolleybus: 'ट्रलीबस', ebus: 'विद्युतीय बस', rail: 'रेल', subway: 'मेट्रो', colon: ': ', circular: 'गोलाकार' },
  si: { bus: 'බස් රථය', tram: 'ට්‍රෑම්', trolleybus: 'ට්‍රොලිබස්', ebus: 'විදුලි බස්', rail: 'දුම්රිය', subway: 'මෙට්‍රෝ', colon: ': ', circular: 'වෘත්තාකාර' },
  ta: { bus: 'பேருந்து', tram: 'டிராம்', trolleybus: 'ட்ரோலிபஸ்', ebus: 'மின்சார பேருந்து', rail: 'ரயில்', subway: 'மெட்ரோ', colon: ': ', circular: 'வட்டமான' },
  zh: { bus: '公交车', tram: '有轨电车', trolleybus: '无轨电车', ebus: '电动公交车', rail: '列车', subway: '地铁', colon: ': ', circular: '环线' },
  ja: { bus: 'バス', tram: '路面電車', trolleybus: 'トロリーバス', ebus: '電気バス', rail: '列車', subway: '地下鉄', colon: ': ', circular: '循環' },
  ko: { bus: '버스', tram: '트램', trolleybus: '트롤리버스', ebus: '전기버스', rail: '기차', subway: '지하철', colon: ': ', circular: '순환' },
  vi: { bus: 'Xe buýt', tram: 'Tàu điện', trolleybus: 'Xe điện bánh hơi', ebus: 'Xe buýt điện', rail: 'Tàu hỏa', subway: 'Tàu điện ngầm', colon: ': ', circular: 'vòng tròn' },
  th: { bus: 'รถประจำทาง', tram: 'รถราง', trolleybus: 'รถโทรลลี่บัส', ebus: 'รถบัสไฟฟ้า', rail: 'รถไฟ', subway: 'รถไฟใต้ดิน', colon: ': ', circular: 'วงกลม' },
  lo: { bus: 'ລົດເມ', tram: 'ລົດລາງ', trolleybus: 'ລົດເມໄຟຟ້າ', ebus: 'ລົດເມໄຟຟ້າ', rail: 'ລົດໄຟ', subway: 'ລົດໄຟໃຕ້ດິນ', colon: ': ', circular: 'ວົງກົມ' },
  km: { bus: 'រថយន្តក្រុង', tram: 'រថភ្លើងក្រុង', trolleybus: 'រថយន្តក្រុងអគ្គិសនី', ebus: 'រថយន្តក្រុងអគ្គិសនី', rail: 'រថភ្លើង', subway: 'រថភ្លើងក្រោមដី', colon: ': ', circular: 'វិលជុំ' },
  my: { bus: 'ဘတ်စ်ကား', tram: 'ထရမ်း', trolleybus: 'ထရိုလီဘတ်စ်', ebus: 'လျှပ်စစ်ဘတ်စ်ကား', rail: 'ရထား', subway: 'မြေအောက်ရထား', colon: ': ', circular: 'ပတ်လမ်း' },
  id: { bus: 'Bus', tram: 'Trem', trolleybus: 'Bus troli', ebus: 'Bus listrik', rail: 'Kereta api', subway: 'Kereta bawah tanah', colon: ': ', circular: 'melingkar' },
  ms: { bus: 'Bas', tram: 'Trem', trolleybus: 'Bas troli', ebus: 'Bas elektrik', rail: 'Kereta api', subway: 'Metro', colon: ': ', circular: 'bulat' },
  tl: { bus: 'Bus', tram: 'Tram', trolleybus: 'Trolleybus', ebus: 'Electric bus', rail: 'Tren', subway: 'Metro', colon: ': ', circular: 'pabilog' },
  sw: { bus: 'Basi', tram: 'Tramu', trolleybus: 'Trolibasi', ebus: 'Basi la umeme', rail: 'Treni', subway: 'Metro', colon: ': ', circular: 'mviringo' },
  am: { bus: 'አውቶቡስ', tram: 'ትራም', trolleybus: 'ትሮሊባስ', ebus: 'ኤሌክትሪክ አውቶቡስ', rail: 'ባቡር', subway: 'ሜትሮ', colon: ': ', circular: 'ክብ' },
  so: { bus: 'Bas', tram: 'Tram', trolleybus: 'Trolleybus', ebus: 'Bas koronto', rail: 'Tareen', subway: 'Metro', colon: ': ', circular: 'wareeg' },
  ha: { bus: 'Bas', tram: 'Tram', trolleybus: 'Trolleybus', ebus: 'Bas na lantarki', rail: 'Jirgin ƙasa', subway: 'Metro', colon: ': ', circular: "da'ira" },
  rw: { bus: 'Bisi', tram: 'Tramu', trolleybus: 'Trolibisi', ebus: "Bisi y'amashanyarazi", rail: 'Gari ya moshi', subway: 'Metro', colon: ': ', circular: 'uruziga' },
  mg: { bus: 'Bus', tram: 'Tram', trolleybus: 'Trolleybus', ebus: 'Bus elektrika', rail: 'Fiaran-dalamby', subway: 'Metro', colon: ': ', circular: 'boribory' },
  af: { bus: 'Bus', tram: 'Trem', trolleybus: 'Trolleybus', ebus: 'Elektriese bus', rail: 'Trein', subway: 'Metro', colon: ': ', circular: 'sirkelvormig' },
  ht: { bus: 'Bis', tram: 'Tram', trolleybus: 'Trolibis', ebus: 'Bis elektrik', rail: 'Tren', subway: 'Metro', colon: ': ', circular: 'sikilè' },
  en: { bus: 'Bus', tram: 'Tram', trolleybus: 'Trolleybus', ebus: 'E-bus', rail: 'Train', subway: 'Subway', colon: ': ', circular: 'circular' },
};

/**
 * Страна (ISO 3166-1 alpha-2) → язык местного автоназвания маршрута.
 * Для многоязычных стран выбран основной/наиболее распространённый местный язык.
 */
const COUNTRY_ROUTE_LANG: Record<string, string> = {
  // СНГ и постсоветское пространство
  ru: 'ru', by: 'be', kz: 'kk', kg: 'ky', uz: 'uz', tj: 'tg', tm: 'tk', md: 'ro', ua: 'uk',
  am: 'hy', ge: 'ka', az: 'az',
  ee: 'et', lv: 'lv', lt: 'lt',
  // Европа
  pl: 'pl', cz: 'cs', sk: 'sk', hu: 'hu', ro: 'ro', bg: 'bg', gr: 'el', cy: 'el', tr: 'tr',
  de: 'de', at: 'de', ch: 'de', li: 'de', lu: 'lb',
  fr: 'fr', mc: 'fr', be: 'nl', nl: 'nl',
  gb: 'en', ie: 'ga', im: 'en', je: 'en', gg: 'en', gi: 'en',
  se: 'sv', no: 'no', sj: 'no', dk: 'da', fi: 'fi', is: 'is', ax: 'sv', fo: 'da', gl: 'da',
  es: 'es', pt: 'pt', ad: 'ca', it: 'it', sm: 'it', va: 'it', mt: 'mt',
  al: 'sq', mk: 'mk', me: 'sr', rs: 'sr', ba: 'bs', hr: 'hr', si: 'sl', xk: 'sq',
  // Азия
  cn: 'zh', tw: 'zh', hk: 'zh', mo: 'zh', sg: 'zh',
  jp: 'ja', kp: 'ko', kr: 'ko',
  mn: 'mn', in: 'hi', pk: 'ur', bd: 'bn', lk: 'si', np: 'ne', bt: 'en', mv: 'en',
  af: 'fa', ir: 'fa', iq: 'ar', sy: 'ar', lb: 'ar', jo: 'ar', il: 'he', ps: 'ar',
  sa: 'ar', ae: 'ar', qa: 'ar', bh: 'ar', kw: 'ar', om: 'ar', ye: 'ar',
  th: 'th', la: 'lo', kh: 'km', mm: 'my', my: 'ms', bn: 'ms',
  id: 'id', ph: 'tl', tl: 'pt', vn: 'vi',
  // Африка
  ma: 'ar', dz: 'ar', tn: 'ar', ly: 'ar', eg: 'ar', sd: 'ar', mr: 'ar', ss: 'en', eh: 'ar',
  et: 'am', er: 'en', dj: 'fr', so: 'so', ke: 'sw', ug: 'sw', tz: 'sw',
  rw: 'rw', bi: 'fr', cd: 'fr', cg: 'fr', ga: 'fr', cm: 'fr', cf: 'fr', td: 'fr',
  ne: 'fr', ng: 'ha', gh: 'en', ci: 'fr', lr: 'en', sl: 'en', gn: 'fr', gw: 'pt',
  sn: 'fr', gm: 'en', cv: 'pt', ml: 'fr', bf: 'fr', bj: 'fr', tg: 'fr', gq: 'es',
  re: 'fr', yt: 'fr', mq: 'fr', gp: 'fr', mf: 'fr', bl: 'fr', pm: 'fr', wf: 'fr', tf: 'fr',
  ao: 'pt', mz: 'pt', zm: 'en', zw: 'en', mw: 'en', na: 'en', bw: 'en', za: 'en',
  ls: 'en', sz: 'en', mg: 'mg', mu: 'en', sc: 'fr', km: 'fr', st: 'pt',
  // Америка
  us: 'en', ca: 'en', mx: 'es', gt: 'es', bz: 'en', sv: 'es', hn: 'es', ni: 'es',
  cr: 'es', pa: 'es', cu: 'es', jm: 'en', ht: 'ht', do: 'es', pr: 'es',
  bs: 'en', bb: 'en', tt: 'en', gd: 'en', lc: 'en', vc: 'en', dm: 'en', ag: 'en', kn: 'en',
  ai: 'en', bm: 'en', io: 'en', ky: 'en', ms: 'en', tc: 'en', vg: 'en', vi: 'en',
  aw: 'nl', bq: 'nl', cw: 'nl', sx: 'nl',
  co: 'es', ve: 'es', gy: 'en', sr: 'nl', gf: 'fr', ec: 'es', pe: 'es',
  bo: 'es', py: 'es', uy: 'es', ar: 'es', cl: 'es', fk: 'en', br: 'pt-br',
  // Океания
  au: 'en', nz: 'en', pg: 'en', fj: 'en', sb: 'en', vu: 'en', nc: 'fr', pf: 'fr',
  ws: 'en', to: 'en', ki: 'en', tv: 'en', nr: 'en', pw: 'en', fm: 'en', mh: 'en',
  ck: 'en', nu: 'en', tk: 'en', as: 'en', gu: 'en', mp: 'en',
  aq: 'en', cc: 'en', cx: 'en', hm: 'en', nf: 'en', pn: 'en', sh: 'en', um: 'en', gs: 'en', bv: 'no',
};

/** Язык автоназвания по коду страны; без страны — русский (прежнее поведение), для незнакомых стран — английский. */
export function routeNameLanguageForCountry(countryCode: string | null | undefined): string {
  if (!countryCode || !countryCode.trim()) return 'ru';
  const lang = COUNTRY_ROUTE_LANG[countryCode.trim().toLowerCase()];
  return lang && ROUTE_NAME_WORDS[lang] ? lang : 'en';
}

/** Название вида транспорта для автоназвания маршрута на заданном языке. */
export function routeKindNameForLanguage(kind: RouteNameKind, language?: string): string {
  const lang = language && ROUTE_NAME_WORDS[language] ? language : 'ru';
  const words = ROUTE_NAME_WORDS[lang];
  if (kind === 'tram') return words.tram;
  if (kind === 'trolleybus') return words.trolleybus;
  if (kind === 'subway') return words.subway ?? words.bus;
  if (kind === 'rail') return words.rail ?? words.bus;
  if (kind === 'ebus') return words.ebus ?? words.bus;
  return words.bus;
}

/** Название по умолчанию: «Трамвай 5: откуда → куда» (или «Bus 5 : …» для подходящего языка/страны). */
export function defaultRouteName(
  meta: RouteMeta,
  language?: string,
  options?: { includeKind?: boolean },
): string {
  const lang = language && ROUTE_NAME_WORDS[language] ? language : 'ru';
  const words = ROUTE_NAME_WORDS[lang];
  const routeTag = (meta.route ?? '').trim().toLowerCase();
  const eb = (meta.tags?.electric_bus ?? '').trim().toLowerCase();
  const kind = routeTag === 'tram' || routeTag === 'light_rail'
    ? words.tram
    : routeTag === 'trolleybus'
      ? words.trolleybus
      : routeTag === 'subway' || routeTag === 'metro'
        ? (words.subway ?? words.bus)
        : routeTag === 'train' || routeTag === 'rail' || routeTag === 'narrow_gauge'
          ? (words.rail ?? words.bus)
          : (eb === 'yes' || (meta.tags?.bus ?? '').trim().toLowerCase() === 'electric')
            ? (words.ebus ?? words.bus)
            : words.bus;
  const rt = (meta.tags?.roundtrip ?? '').trim().toLowerCase();
  const circular = rt === 'yes' || rt === 'true' || rt === '1';
  const ref = (meta.ref ?? '').trim();
  const includeKind = options?.includeKind !== false;
  const head = [includeKind ? kind : '', ref].filter(Boolean).join(' ');
  const colon = head ? words.colon : '';
  const place = meta.from || meta.to ? colon + meta.from + ' → ' + meta.to : '';
  if (circular) {
    const mark = '(' + words.circular + ')';
    // У кольцевого маршрута from и to часто совпадают — не дублируем одну остановку.
    if (meta.from && meta.to && meta.from === meta.to) {
      return head + (head ? words.colon : '') + meta.from + ' ' + mark;
    }
    return head + place + (head || place ? ' ' : '') + mark;
  }
  return head + place;
}

/** Роль члена отношения: stop / platform плюс «_только вход/выход». */
function relationRole(member: RouteStop, base: 'stop' | 'platform'): string {
  const access = member.access;
  return base + (access === 'entry' ? '_entry_only' : access === 'exit' ? '_exit_only' : '');
}

/** Теги новой остановки по умолчанию; правка в редакторе кладёт полный набор в stop.tags. */
export function defaultStopTags(stop: CreatedStop): Record<string, string> {
  const tags: Record<string, string> = {
    public_transport: 'stop_position',
    name: stop.name,
    [MODE_TAG[stop.mode] ?? 'bus']: 'yes',
  };
  // Трамвайная остановка/stop_position в OSM обязательно дополняется railway=tram_stop;
  // для ЖД-остановки — railway=halt (как в PTv3-схеме refinedStopTags).
  if (stop.mode === 'tram') tags.railway = 'tram_stop';
  else if (stop.mode === 'rail') tags.railway = 'halt';
  return tags;
}

/**
 * Теги новой платформы-узла: современная PTv2-схема + старый тег для совместимости
 * с рендерами (highway=bus_stop для автобуса/троллейбуса, railway=platform для рельсового).
 * Вид транспорта (bus=yes/tram=yes/...) на платформе не ставится.
 */
export function defaultPlatformTags(name: string, mode?: string): Record<string, string> {
  const tags: Record<string, string> = {
    public_transport: 'platform',
    name,
  };
  if (mode === 'tram' || mode === 'rail') tags.railway = 'platform';
  else tags.highway = 'bus_stop';
  return tags;
}

/**
 * Refined Public Transport (PTv3): главный объект остановки — одна нода.
 * Автобус/троллейбус — highway=bus_stop, трамвай — railway=tram_stop,
 * ЖД/электричка — railway=halt.
 */
export function refinedStopTags(name: string, mode?: string): Record<string, string> {
  const modeKey = MODE_TAG[mode ?? 'bus'] ?? 'bus';
  if (mode === 'tram') return { railway: 'tram_stop', name, [modeKey]: 'yes' };
  if (mode === 'rail') return { railway: 'halt', name, [modeKey]: 'yes' };
  return { highway: 'bus_stop', name, [modeKey]: 'yes' };
}

/** Refined Public Transport: отдельная платформа (если она вообще есть). */
export function refinedPlatformTags(name: string, mode?: string): Record<string, string> {
  if (mode === 'tram' || mode === 'rail') return { railway: 'platform', name };
  return { highway: 'platform', name };
}

/** Теги нового отношения stop_area по умолчанию. */
export function defaultAreaTags(name: string): Record<string, string> {
  return { type: 'public_transport', public_transport: 'stop_area', name };
}

function tagsXml(tags: Record<string, string>, indent = '   '): string {
  let out = '';
  for (const [key, value] of Object.entries(tags)) {
    if (value === undefined || value === null) continue;
    const text = String(value);
    if (!text) continue;
    out += indent + '<tag k="' + esc(String(key)) + '" v="' + esc(text) + '"/>\n';
  }
  return out;
}

/**
 * Порядок членов маршрута для читаемости: каждая остановка идёт со своей
 * платформой парой (stop → platform), пары — в порядке следования остановок.
 */
interface StopPairGroup {
  stop: RouteStop;
  platform: RouteStop | null;
}

/** Разбить членов-остановки на пары «остановка + её платформа» (порядок остановок сохраняется). */
function groupRouteStops(stops: RouteStop[]): { pairs: StopPairGroup[]; leftovers: RouteStop[] } {
  const stopsOnly = stops.filter((m) => (m.role ?? 'stop') !== 'platform');
  const platforms = stops.filter((m) => (m.role ?? 'stop') === 'platform');
  if (platforms.length === 0) return { pairs: stopsOnly.map((stop) => ({ stop, platform: null })), leftovers: [] };
  const originalIndex = new Map<RouteStop, number>();
  stops.forEach((m, i) => originalIndex.set(m, i));
  const norm = (s: string): string => s.trim().toLowerCase().replace(/ё/g, 'е');
  const used = new Set<RouteStop>();
  const pairs: StopPairGroup[] = [];
  for (const stop of stopsOnly) {
    let match = platforms.find((p) => !used.has(p) && norm(p.label) === norm(stop.label));
    if (!match && stop.platform) {
      const ref = stop.platform;
      match = platforms.find((p) => {
        if (used.has(p)) return false;
        const pr = p.platform ?? { type: 'node' as const, id: p.stopId };
        return pr.type === ref.type && pr.id === ref.id;
      });
    }
    if (!match) {
      // Имя платформы может отличаться — берём ближайшую по порядку записи.
      const stopIdx = originalIndex.get(stop) ?? 0;
      let bestDist = Infinity;
      for (const p of platforms) {
        if (used.has(p)) continue;
        const d = Math.abs((originalIndex.get(p) ?? 0) - stopIdx);
        if (d < bestDist) {
          bestDist = d;
          match = p;
        }
      }
    }
    if (match) used.add(match);
    pairs.push({ stop, platform: match ?? null });
  }
  const leftovers = platforms.filter((p) => !used.has(p));
  return { pairs, leftovers };
}

/** Группы «остановка + её платформа» в порядке PTv2 (для авто-ролей входа/выхода). */
export function groupedRouteStopsForAccess(stops: RouteStop[]): RouteStop[][] {
  const { pairs, leftovers } = groupRouteStops(stops);
  const groups: RouteStop[][] = pairs.map((pair) => (pair.platform ? [pair.stop, pair.platform] : [pair.stop]));
  for (const leftover of leftovers) groups.push([leftover]);
  return groups;
}

/** PTv2-порядок: stop → platform, пары идут по порядку остановок. */
export function orderRouteStops(stops: RouteStop[]): RouteStop[] {
  const { pairs, leftovers } = groupRouteStops(stops);
  const ordered: RouteStop[] = [];
  for (const pair of pairs) {
    ordered.push(pair.stop);
    if (pair.platform) ordered.push(pair.platform);
  }
  ordered.push(...leftovers);
  return ordered;
}

/**
 * Убрать двойные члены одной стоянки, случайно попавшие в черновик:
 * stop → [platform] → тот же stop или повтор той же платформы подряд.
 * Настоящее повторное посещение остановки на кольцевом маршруте (между ними есть
 * другие остановки) сохраняется.
 */
function dedupeConsecutiveStops(stops: RouteStop[]): RouteStop[] {
  const keyOf = (member: RouteStop): string => {
    if ((member.role ?? 'stop') === 'platform') {
      const ref = member.platform ?? { type: 'node' as const, id: member.stopId };
      return 'p:' + ref.type + ':' + ref.id;
    }
    return 's:' + (member.created ? 'c:' + member.created.tempId : 'n:' + member.stopId);
  };
  const out: RouteStop[] = [];
  for (const member of stops) {
    const key = keyOf(member);
    const isPlatform = (member.role ?? 'stop') === 'platform';
    if (out.length > 0 && keyOf(out[out.length - 1]) === key) continue;
    if (isPlatform) {
      let j = out.length - 1;
      let duplicate = false;
      while (j >= 0 && (out[j].role ?? 'stop') === 'platform') {
        if (keyOf(out[j]) === key) { duplicate = true; break; }
        j--;
      }
      if (duplicate) continue;
    } else {
      let j = out.length - 1;
      while (j >= 0 && (out[j].role ?? 'stop') === 'platform') j--;
      if (j >= 0 && keyOf(out[j]) === key) continue;
    }
    out.push(member);
  }
  return out;
}

interface RouteMemberOut {
  type: 'node' | 'way';
  ref: number;
  role: string;
}

/**
 * Refined Public Transport: в отношении маршрута — по одному объекту на остановку
 * (платформа, если она есть, иначе сама остановка); без дублирования stop_position+platform.
 */
function refinedRouteMembers(stops: RouteStop[]): RouteMemberOut[] {
  const { pairs, leftovers } = groupRouteStops(dedupeConsecutiveStops(stops));
  const out: RouteMemberOut[] = [];
  for (const { stop, platform } of pairs) {
    if (platform) {
      const ref = platform.platform ?? { type: 'node' as const, id: platform.stopId };
      out.push({ type: ref.type, ref: ref.id, role: relationRole(platform, 'platform') });
    } else if (stop.platform) {
      out.push({ type: stop.platform.type, ref: stop.platform.id, role: relationRole(stop, 'platform') });
    } else if ((stop.role ?? 'stop') === 'platform') {
      const ref = stop.platform ?? { type: 'node' as const, id: stop.stopId };
      out.push({ type: ref.type, ref: ref.id, role: relationRole(stop, 'platform') });
    } else {
      const ref = stop.created ? stop.created.tempId : stop.stopId;
      out.push({ type: 'node', ref, role: relationRole(stop, 'stop') });
    }
  }
  for (const platform of leftovers) {
    const ref = platform.platform ?? { type: 'node' as const, id: platform.stopId };
    out.push({ type: ref.type, ref: ref.id, role: relationRole(platform, 'platform') });
  }
  return out;
}


/** Доля проекции точки на отрезке узлов a→b (0..1) — для порядка вставки остановок в way. */
function waySegmentFraction(nodes: Map<number, OsmNode>, aId: number, bId: number, point: LonLat): number {
  const a = nodes.get(aId);
  const b = nodes.get(bId);
  if (!a || !b) return 0.5;
  const kx = 111320 * Math.cos((((a.lat + b.lat) / 2) * Math.PI) / 180);
  const ky = 110540;
  const px = (point[0] - a.lon) * kx;
  const py = (point[1] - a.lat) * ky;
  const bx = (b.lon - a.lon) * kx;
  const by = (b.lat - a.lat) * ky;
  const len2 = bx * bx + by * by;
  if (len2 < 1e-9) return 0.5;
  return Math.max(0, Math.min(1, (px * bx + py * by) / len2));
}

/** Вставить узлы остановок в список узлов way (между соседними nodeA и nodeB или в ближайший сегмент way). */
function insertStopsIntoWayNodes(
  baseNodes: number[],
  nodes: Map<number, OsmNode>,
  items: Array<{ stop: CreatedStop; nodeA: number; nodeB: number }>,
): number[] | null {
  const bySegment = new Map<number, Array<{ t: number; stop: CreatedStop }>>();
  const nearestSegmentFor = (point: LonLat): { segIndex: number; t: number; dist: number } | null => {
    const kx = 111320 * Math.cos((point[1] * Math.PI) / 180);
    const ky = 110540;
    let best: { segIndex: number; t: number; dist: number } | null = null;
    for (let i = 0; i < baseNodes.length - 1; i++) {
      const a = nodes.get(baseNodes[i]);
      const b = nodes.get(baseNodes[i + 1]);
      if (!a || !b) continue;
      const ax = (a.lon - point[0]) * kx;
      const ay = (a.lat - point[1]) * ky;
      const bx = (b.lon - point[0]) * kx;
      const by = (b.lat - point[1]) * ky;
      const dx = bx - ax;
      const dy = by - ay;
      const len2 = dx * dx + dy * dy;
      const t = len2 > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
      const dist = Math.hypot(ax + t * dx, ay + t * dy);
      if (!best || dist < best.dist) best = { segIndex: i, t, dist };
    }
    return best;
  };
  for (const item of items) {
    if (baseNodes.includes(item.stop.tempId)) continue;
    let segIndex = -1;
    for (let i = 0; i < baseNodes.length - 1; i++) {
      const n1 = baseNodes[i];
      const n2 = baseNodes[i + 1];
      if ((n1 === item.nodeA && n2 === item.nodeB) || (n1 === item.nodeB && n2 === item.nodeA)) {
        segIndex = i;
        break;
      }
    }
    // Если way уже разрезан (например, виртуальным пересечением или другой остановкой),
    // исходной пары nodeA-nodeB может не быть — вставляем в ближайший сегмент этого way.
    if (segIndex < 0) {
      const near = nearestSegmentFor([item.stop.lon, item.stop.lat]);
      if (near && near.dist <= 20) segIndex = near.segIndex;
    }
    if (segIndex < 0) continue;
    // Пропускаем только почти точное совпадение с концом сегмента (< 5 см). Раньше порог
    // был 0,75 м, и новая stop_position рядом со старой вершиной (например, замена старой
    // остановки, которую затем удаляют) не вставлялась в way и оставалась висеть вне линии.
    const a = nodes.get(baseNodes[segIndex]);
    const b = nodes.get(baseNodes[segIndex + 1]);
    if (a && b) {
      const kx = 111320 * Math.cos((item.stop.lat * Math.PI) / 180);
      const ky = 110540;
      const dA = Math.hypot((a.lon - item.stop.lon) * kx, (a.lat - item.stop.lat) * ky);
      const dB = Math.hypot((b.lon - item.stop.lon) * kx, (b.lat - item.stop.lat) * ky);
      if (Math.min(dA, dB) < 0.05) continue;
    }
    const t = waySegmentFraction(nodes, baseNodes[segIndex], baseNodes[segIndex + 1], [item.stop.lon, item.stop.lat]);
    let list = bySegment.get(segIndex);
    if (!list) { list = []; bySegment.set(segIndex, list); }
    list.push({ t, stop: item.stop });
  }
  if (bySegment.size === 0) return null;
  const out: number[] = [];
  for (let i = 0; i < baseNodes.length; i++) {
    out.push(baseNodes[i]);
    if (i >= baseNodes.length - 1) continue;
    const list = bySegment.get(i);
    if (!list) continue;
    list.sort((a, b) => a.t - b.t);
    for (const item of list) out.push(item.stop.tempId);
  }
  return out;
}

/**
 * Привязать автосозданные остановки к дороге: вставить их узлы в way между
 * соседними узлами ребра (включая кусок разрезанного way, если он найден).
 * Если attachWay потерялся/устарел после резки way, остановка всё равно вставляется
 * в ближайший подходящий way, если лежит на его линии (в пределах 2,5 м).
 * Мутирует переданные maps (вызывающий передаёт копию, если нельзя менять оригинал).
 */
export function attachCreatedStopsToWays(target: OsmData, stops: CreatedStop[]): Set<number> {
  const changed = new Set<number>();
  const adjacent = (way: OsmWay, a: number, b: number): boolean => {
    for (let i = 0; i < way.nodes.length - 1; i++) {
      if ((way.nodes[i] === a && way.nodes[i + 1] === b) || (way.nodes[i] === b && way.nodes[i + 1] === a)) return true;
    }
    return false;
  };
  const distanceToWay = (way: OsmWay, point: LonLat): number => {
    const kx = 111320 * Math.cos((point[1] * Math.PI) / 180);
    const ky = 110540;
    let best = Infinity;
    for (let i = 0; i < way.nodes.length - 1; i++) {
      const na = target.nodes.get(way.nodes[i]);
      const nb = target.nodes.get(way.nodes[i + 1]);
      if (!na || !nb) continue;
      const ax = (na.lon - point[0]) * kx;
      const ay = (na.lat - point[1]) * ky;
      const bx = (nb.lon - point[0]) * kx;
      const by = (nb.lat - point[1]) * ky;
      const dx = bx - ax;
      const dy = by - ay;
      const len2 = dx * dx + dy * dy;
      const t = len2 > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
      const d = Math.hypot(ax + t * dx, ay + t * dy);
      if (d < best) best = d;
    }
    return best;
  };
  const snapshot = [...target.ways.values()];
  const byWay = new Map<number, Array<{ stop: CreatedStop; nodeA: number; nodeB: number }>>();
  for (const stop of stops) {
    const att = stop.attachWay;
    const point: LonLat = [stop.lon, stop.lat];
    let targetWay: OsmWay | undefined;
    let nodeA = att?.nodeA ?? NaN;
    let nodeB = att?.nodeB ?? NaN;
    if (att) {
      const direct = target.ways.get(att.wayId);
      if (direct && adjacent(direct, att.nodeA, att.nodeB)) targetWay = direct;
      else targetWay = snapshot.find((way) => adjacent(way, att.nodeA, att.nodeB));
    }
    if (!targetWay) {
      // Кандидаты: исходный way и куски разрезанного way, содержащие узлы исходного ребра.
      const candidates: Array<{ way: OsmWay; limit: number }> = [];
      if (att) {
        const direct = target.ways.get(att.wayId);
        if (direct) candidates.push({ way: direct, limit: 25 });
        if (Number.isFinite(att.nodeA) && Number.isFinite(att.nodeB)) {
          for (const way of snapshot) {
            if (way === direct) continue;
            if (way.nodes.includes(att.nodeA) || way.nodes.includes(att.nodeB)) candidates.push({ way, limit: 25 });
          }
        }
      }
      let best: { way: OsmWay; dist: number } | null = null;
      for (const cand of candidates) {
        const dist = distanceToWay(cand.way, point);
        if (dist <= cand.limit && (!best || dist < best.dist)) best = { way: cand.way, dist };
      }
      // Если привязка была потеряна/битая — ищем way, на линии которого остановка лежит почти точно.
      if (!best) {
        for (const way of snapshot) {
          if (!way.tags || way.nodes.length < 2) continue;
          if (!way.tags.highway && !way.tags.railway) continue;
          const dist = distanceToWay(way, point);
          if (dist <= 2.5 && (!best || dist < best.dist)) best = { way, dist };
        }
      }
      if (best) {
        targetWay = best.way;
        if (att) {
          // Для ближайшего сегмента nodeA/nodeB будут найдены по проекции внутри insertStopsIntoWayNodes.
          nodeA = NaN;
          nodeB = NaN;
        }
      }
    }
    if (!targetWay) continue;
    if (!target.nodes.has(stop.tempId)) {
      target.nodes.set(stop.tempId, {
        type: 'node',
        id: stop.tempId,
        version: 0,
        lon: stop.lon,
        lat: stop.lat,
        tags: stop.tags ?? defaultStopTags(stop),
      } as OsmNode);
    }
    let list = byWay.get(targetWay.id);
    if (!list) { list = []; byWay.set(targetWay.id, list); }
    list.push({ stop, nodeA, nodeB });
  }
  for (const [wayId, list] of byWay) {
    const way = target.ways.get(wayId);
    if (!way) continue;
    const newNodes = insertStopsIntoWayNodes(way.nodes, target.nodes, list);
    if (!newNodes) continue;
    target.ways.set(wayId, { ...way, nodes: newNodes });
    changed.add(wayId);
  }
  return changed;
}

/** Члены отношения маршрута из черновика: остановки/платформы в PTv2-порядке + дороги. */
export function buildRouteDraftMembers(draft: RouteDraft, data: OsmData, refined = false): OsmMember[] {
  const out: OsmMember[] = [];
  const stopsForRelation = dedupeConsecutiveStops(draft.stops);
  if (refined) {
    for (const member of refinedRouteMembers(stopsForRelation)) {
      out.push({ type: member.type, ref: member.ref, role: member.role });
    }
  } else {
    let lastMemberKey = '';
    const emitMember = (type: OsmMember['type'], ref: number, role: string): void => {
      const key = type + ':' + ref + ':' + role;
      if (key === lastMemberKey) return;
      lastMemberKey = key;
      out.push({ type, ref, role });
    };
    for (const member of orderRouteStops(stopsForRelation)) {
      if ((member.role ?? 'stop') === 'platform') {
        const ref = member.platform ?? { type: 'node' as const, id: member.stopId };
        emitMember(ref.type, ref.id, relationRole(member, 'platform'));
        continue;
      }
      const stopRef = member.created ? member.created.tempId : member.stopId;
      emitMember('node', stopRef, relationRole(member, 'stop'));
      if (member.platform) {
        emitMember(member.platform.type, member.platform.id, relationRole(member, 'platform'));
      }
    }
  }
  for (const wayId of draft.ways) {
    if (data.ways.has(wayId)) out.push({ type: 'way', ref: wayId, role: '' });
  }
  return out;
}

export function buildRouteOsm(
  draft: RouteDraft,
  data: OsmData,
  meta: RouteMeta,
  extraWayIds?: Iterable<number>,
  options?: { refined?: boolean; modifiedWayIds?: Iterable<number> },
): string {
  const refined = !!options?.refined;
  // Исходные way, урезанные при резке: им обязательно нужен action="modify",
  // даже если новых (отрицательных) узлов в них нет — иначе изменения геометрии
  // не попадут в osmChange и улица останется неразрезанной.
  const modifiedWayIds = new Set<number>(options?.modifiedWayIds ?? []);
  // Если автосозданные остановки привязаны к дороге — вставляем их узлы в копию данных,
  // чтобы way выгрузился с узлом остановки внутри.
  const attachedCreated = draft.stops
    .map((member) => member.created)
    .filter((item): item is CreatedStop => !!item && !!item.attachWay);
  if (attachedCreated.length > 0) {
    const copy: OsmData = {
      nodes: new Map(data.nodes),
      ways: new Map(data.ways),
      relations: new Map(data.relations),
    };
    attachCreatedStopsToWays(copy, attachedCreated);
    data = copy;
  }
  const nodeIds = new Set<number>();
  const wayIds = new Set<number>();

  for (const wayId of draft.ways) {
    const way = data.ways.get(wayId);
    if (!way) continue;
    wayIds.add(wayId);
    for (const nodeId of way.nodes) nodeIds.add(nodeId);
  }
  // При резке way в файл нужны и все остальные куски (в т. ч. неизменённый
  // кусок исходного way и новые way), иначе изменённые отношения и JOSM
  // получат ссылки на несуществующие объекты.
  for (const wayId of extraWayIds ?? []) {
    if (wayIds.has(wayId)) continue;
    const way = data.ways.get(wayId);
    if (!way) continue;
    wayIds.add(wayId);
    for (const nodeId of way.nodes) nodeIds.add(nodeId);
  }
  const createdStops: CreatedStop[] = [];
  for (const member of draft.stops) {
    if (member.created) {
      createdStops.push(member.created);
      continue;
    }
    const isPlatformMember = (member.role ?? 'stop') === 'platform';
    if (isPlatformMember) {
      const ref = member.platform ?? { type: 'node' as const, id: member.stopId };
      if (ref.type === 'node') nodeIds.add(ref.id);
      else {
        wayIds.add(ref.id);
        const way = data.ways.get(ref.id);
        if (way) for (const nodeId of way.nodes) nodeIds.add(nodeId);
      }
      continue;
    }
    nodeIds.add(member.stopId);
    if (member.platform) {
      if (member.platform.type === 'node') nodeIds.add(member.platform.id);
      else {
        wayIds.add(member.platform.id);
        const way = data.ways.get(member.platform.id);
        if (way) for (const nodeId of way.nodes) nodeIds.add(nodeId);
      }
    }
  }

  let xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
  xml += '<osm version="0.6" generator="osm-transit-editor">\n';

  const createdStopIds = new Set(createdStops.map((stop) => stop.tempId));
  for (const id of nodeIds) {
    if (createdStopIds.has(id)) continue;
    const node = data.nodes.get(id);
    if (!node) continue;
    xml += '  <node id="' + id + '" version="' + node.version + '" lat="'
      + node.lat.toFixed(7) + '" lon="' + node.lon.toFixed(7) + '">\n';
    xml += tagsXml(node.tags);
    xml += '  </node>\n';
  }

  for (const stop of createdStops) {
    xml += '  <node id="' + stop.tempId + '" version="0" lat="'
      + stop.lat.toFixed(7) + '" lon="' + stop.lon.toFixed(7) + '">\n';
    xml += tagsXml(stop.tags ?? defaultStopTags(stop));
    xml += '  </node>\n';
    if (stop.platform) {
      xml += nodeXml(stop.platform.tempId, 0, stop.platform.lat, stop.platform.lon,
        stop.platform.tags ?? defaultPlatformTags(stop.name, stop.mode));
    }
  }

  for (const id of wayIds) {
    const way = data.ways.get(id);
    if (!way) continue;
    const wayModified = id > 0 && (way.nodes.some((nodeId) => nodeId < 0) || modifiedWayIds.has(id));
    xml += '  <way id="' + id + '" version="' + way.version + '"' + (wayModified ? ' action="modify"' : '') + '>\n';
    for (const nodeId of way.nodes) xml += '    <nd ref="' + nodeId + '"/>\n';
    xml += tagsXml(way.tags);
    xml += '  </way>\n';
  }

  xml += '  <relation id="-1" version="0">\n';
  for (const member of buildRouteDraftMembers(draft, data, refined)) {
    xml += '    <member type="' + member.type + '" ref="' + member.ref + '" role="'
      + esc(member.role) + '"/>\n';
  }
  const tags: Record<string, string> = {
    type: 'route',
    route: meta.route || 'bus',
    ref: meta.ref,
    name: meta.name || defaultRouteName(meta, meta.nameLanguage),
    from: meta.from,
    to: meta.to,
    operator: meta.operator,
    network: meta.network,
    'public_transport:version': '2',
  };
  // пользовательские теги идут после стандартных; существующие ключи меняют значение на месте
  for (const [key, value] of Object.entries(meta.tags ?? {})) {
    const name = key.trim();
    if (!name || !value || !value.trim()) continue;
    tags[name] = value;
  }
  // В Refined PT тег public_transport:version не используется.
  if (refined) delete tags['public_transport:version'];
  xml += tagsXml(tags, '    ');
  xml += '  </relation>\n</osm>\n';
  return xml;
}

const OSM_ELEMENT_RE = /<(node|way|relation)\b[^>]*?(?:\/>|>[\s\S]*?<\/\1>)/g;

/**
 * Склеить части changes.osm. Повторный объект (тот же id) второй раз не
 * пишется: остановки и маршрут могут ссылаться на один узел, а двойные
 * элементы ломают загрузку в JOSM. Побеждает первая часть — она свежее.
 */
export function mergeOsm(parts: string[]): string {
  const seen = new Set<string>();
  let body = '';
  for (const xml of parts) {
    for (const match of xml.matchAll(OSM_ELEMENT_RE)) {
      const block = match[0];
      const id = /\bid="(-?\d+)"/.exec(block);
      const key = match[1] + ':' + (id ? id[1] : block);
      if (seen.has(key)) continue;
      seen.add(key);
      body += '  ' + block + '\n';
    }
  }
  return '<?xml version="1.0" encoding="UTF-8"?>\n'
    + '<osm version="0.6" generator="osm-transit-editor">\n'
    + body
    + '</osm>\n';
}

export function downloadOsm(xml: string, filename: string): void {
  const blob = new Blob([xml], { type: 'application/xml' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export interface StopAreaDraft {
  id: number;
  name: string;
  stopId: number;
  platformType: 'node' | 'way';
  platformId: number;
  /** Дополнительные stop_position (tempId) в этом же новом stop_area. */
  extraStopIds?: number[];
  /** Правленые теги нового отношения: полный набор вместо defaultAreaTags. */
  tags?: Record<string, string>;
}

export interface CreatedPlatformNode {
  tempId: number;
  lon: number;
  lat: number;
  name: string;
  /** Вид транспорта владельца — нужен только чтобы выбрать highway=bus_stop или railway=platform. */
  mode?: string;
  /** Правленые теги новой платформы: полный набор вместо defaultPlatformTags. */
  tags?: Record<string, string>;
}

export interface StopChanges {
  created: CreatedStop[];
  platforms: CreatedPlatformNode[];
  areas: StopAreaDraft[];
  moved: { id: number; lat: number; lon: number }[];
  deleted: number[];
  /**
   * Правленые теги существующих объектов (полный набор, id → теги).
   * Удалённый из набора ключ = удалённый в OSM тег, поэтому объект пишется
   * целиком, с прежними id и version.
   */
  editedNodes?: Map<number, Record<string, string>>;
  editedWays?: Map<number, Record<string, string>>;
  editedRelations?: Map<number, Record<string, string>>;
  /** Новые узлы-вершины дорог (отрицательные id). */
  createdRoadNodes?: OsmNode[];
  /** Удалённые вершины дорог (существующие id). */
  deletedRoadNodes?: number[];
  /** Изменённая геометрия существующих way: id → актуальный список узлов. */
  editedWayNodes?: Map<number, number[]>;
  /** Удалённые отношения (например, stop_area). */
  deletedRelations?: number[];
  /** Новые stop_position (tempId), добавленные в существующие stop_area: id отношения → tempId. */
  areaAddedStops?: Map<number, number[]>;
}

function nodeXml(
  id: number,
  version: number,
  lat: number,
  lon: number,
  tags: Record<string, string>,
  action?: 'modify',
): string {
  let xml = '  <node id="' + id + '" version="' + version + '"'
    + (action && id > 0 ? ' action="' + action + '"' : '')
    + ' lat="' + lat.toFixed(7) + '" lon="' + lon.toFixed(7) + '">\n';
  xml += tagsXml(tags);
  xml += '  </node>\n';
  return xml;
}

/** Отношение целиком: полный список членов и тегов (для stop_area и правленых отношений). */
function relationXml(
  id: number,
  version: number,
  members: OsmMember[],
  tags: Record<string, string>,
  modified = false,
): string {
  let xml = '  <relation id="' + id + '" version="' + version + '"'
    + (modified && id > 0 ? ' action="modify"' : '') + '>\n';
  for (const member of members) {
    xml += '    <member type="' + member.type + '" ref="' + member.ref
      + '" role="' + esc(member.role) + '"/>\n';
  }
  xml += tagsXml(tags, '    ');
  xml += '  </relation>\n';
  return xml;
}

export function buildStopsOsm(changes: StopChanges, data: OsmData): string {
  let xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
  xml += '<osm version="0.6" generator="osm-transit-editor">\n';

  const deleted = new Set(changes.deleted);
  const deletedRoadNodes = new Set(changes.deletedRoadNodes ?? []);
  const deletedRelations = new Set(changes.deletedRelations ?? []);
  const editedNodes = changes.editedNodes ?? new Map<number, Record<string, string>>();
  const editedWays = changes.editedWays ?? new Map<number, Record<string, string>>();
  const editedRelations = changes.editedRelations ?? new Map<number, Record<string, string>>();

  // существующие узлы: перенос и/или правка тегов; один id — один элемент
  const nodes = new Map<number, { lat: number; lon: number; tags: Record<string, string> }>();
  const modifiedExistingNodes = new Set<number>();
  for (const move of changes.moved) {
    if (deleted.has(move.id) || deletedRoadNodes.has(move.id) || nodes.has(move.id)) continue;
    const node = data.nodes.get(move.id);
    if (!node) continue;
    nodes.set(move.id, {
      lat: move.lat,
      lon: move.lon,
      tags: editedNodes.get(move.id) ?? node.tags,
    });
    if (move.id > 0) modifiedExistingNodes.add(move.id);
  }
  for (const [id, tags] of editedNodes) {
    if (deleted.has(id) || deletedRoadNodes.has(id) || nodes.has(id)) continue;
    const node = data.nodes.get(id);
    if (!node) continue;
    nodes.set(id, { lat: node.lat, lon: node.lon, tags });
    if (id > 0) modifiedExistingNodes.add(id);
  }

  for (const id of changes.deleted) {
    const node = data.nodes.get(id);
    if (!node) continue;
    xml += '  <node id="' + id + '" version="' + node.version + '" action="delete"/>\n';
  }
  for (const id of deletedRoadNodes) {
    if (deleted.has(id)) continue;
    const node = data.nodes.get(id);
    if (!node) continue;
    xml += '  <node id="' + id + '" version="' + node.version + '" action="delete"/>\n';
  }
  for (const node of changes.createdRoadNodes ?? []) {
    xml += nodeXml(node.id, 0, node.lat, node.lon, node.tags);
  }

  for (const stop of changes.created) {
    xml += nodeXml(stop.tempId, 0, stop.lat, stop.lon, stop.tags ?? defaultStopTags(stop));
    if (stop.platform) {
      xml += nodeXml(stop.platform.tempId, 0, stop.platform.lat, stop.platform.lon,
        stop.platform.tags ?? defaultPlatformTags(stop.name, stop.mode));
    }
  }

  for (const platform of changes.platforms) {
    xml += nodeXml(platform.tempId, 0, platform.lat, platform.lon,
      platform.tags ?? defaultPlatformTags(platform.name, platform.mode));
  }

  // Автосозданные остановки привязываем к их way: вставляем узел остановки в линию.
  const attachedWayNodes = new Map<number, number[]>();
  const attachedStops = changes.created;
  if (attachedStops.length > 0) {
    const tempData: OsmData = {
      nodes: new Map(data.nodes),
      ways: new Map(data.ways),
      relations: new Map(data.relations),
    };
    const changedWays = attachCreatedStopsToWays(tempData, attachedStops);
    for (const wayId of changedWays) {
      const way = tempData.ways.get(wayId);
      if (!way) continue;
      attachedWayNodes.set(wayId, way.nodes);
      for (const nodeId of way.nodes) {
        if (nodeId < 0 || nodes.has(nodeId)) continue;
        const node = data.nodes.get(nodeId);
        if (node) nodes.set(nodeId, { lat: node.lat, lon: node.lon, tags: editedNodes.get(nodeId) ?? node.tags });
      }
    }
  }

  for (const [id, out] of nodes) {
    const node = data.nodes.get(id);
    if (!node) continue;
    xml += nodeXml(id, node.version, out.lat, out.lon, out.tags,
      modifiedExistingNodes.has(id) ? 'modify' : undefined);
  }

  // существующие way: правленые теги и/или геометрия (nd), один раз на id
  const editedWayNodes = changes.editedWayNodes ?? new Map<number, number[]>();
  const wayNodesMap = new Map<number, number[]>(editedWayNodes);
  for (const [wayId, wayNodes] of attachedWayNodes) wayNodesMap.set(wayId, wayNodes);
  const wayIds = new Set<number>([...editedWays.keys(), ...wayNodesMap.keys()]);
  for (const id of wayIds) {
    const way = data.ways.get(id);
    if (!way) continue;
    const nodes = wayNodesMap.get(id) ?? way.nodes;
    const tags = editedWays.get(id) ?? way.tags;
    xml += '  <way id="' + id + '" version="' + way.version + '"' + (id > 0 ? ' action="modify"' : '') + '>\n';
    for (const nodeId of nodes) xml += '    <nd ref="' + nodeId + '"/>\n';
    xml += tagsXml(tags);
    xml += '  </way>\n';
  }

  // отношения: новые stop_area и правленые существующие; id не повторяется
  const emittedRelations = new Set<number>();
  for (const area of changes.areas) {
    if (emittedRelations.has(area.id)) continue;
    emittedRelations.add(area.id);
    const members: OsmMember[] = [{ type: 'node', ref: area.stopId, role: 'stop' }];
    for (const extraId of area.extraStopIds ?? []) {
      if (extraId !== area.stopId) members.push({ type: 'node', ref: extraId, role: 'stop' });
    }
    members.push({ type: area.platformType, ref: area.platformId, role: 'platform' });
    xml += relationXml(area.id, data.relations.get(area.id)?.version ?? 0, members, area.tags ?? defaultAreaTags(area.name));
  }
  const areaAddedStops = changes.areaAddedStops ?? new Map<number, number[]>();
  const existingRelationIds = new Set<number>([...editedRelations.keys(), ...areaAddedStops.keys()]);
  for (const id of existingRelationIds) {
    if (emittedRelations.has(id) || deletedRelations.has(id)) continue;
    const relation = data.relations.get(id);
    if (!relation) continue;
    const extraMembers: OsmMember[] = [];
    const present = new Set(relation.members.map((member) => member.type + ':' + member.ref));
    for (const stopId of areaAddedStops.get(id) ?? []) {
      const key = 'node:' + stopId;
      if (present.has(key)) continue;
      present.add(key);
      extraMembers.push({ type: 'node', ref: stopId, role: 'stop' });
    }
    const tags = editedRelations.get(id) ?? relation.tags;
    if (extraMembers.length === 0 && !editedRelations.has(id)) continue;
    emittedRelations.add(id);
    xml += relationXml(id, relation.version, [...relation.members, ...extraMembers], tags, true);
  }
  for (const id of deletedRelations) {
    const relation = data.relations.get(id);
    if (!relation) continue;
    xml += '  <relation id="' + id + '" version="' + relation.version + '" action="delete"/>\n';
  }

  xml += '</osm>\n';
  return xml;
}

/**
 * Теги выключенного маршрута: lifecycle-префикс disused: на ключи, которые перестают быть
 * актуальными — type=route → disused:type=route, route=bus → disused:route=bus
 * (для route_master: type=route_master → disused:type, route_master=bus → disused:route_master).
 */
export function disabledRouteTags(tags: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(tags)) {
    if (key === 'route' || key === 'type' || key === 'route_master') {
      if (!Object.prototype.hasOwnProperty.call(tags, 'disused:' + key)) out['disused:' + key] = value;
    } else if (!key.startsWith('disused:')) {
      out[key] = value;
    }
  }
  return out;
}

/** Изменённые отношения выключенных маршрутов (полный состав и теги с префиксом disused:). */
export interface MasterCreateSpec {
  tempId: number;
  /** Значение тега route_master: bus / tram / trolleybus / … */
  routeMaster: string;
  ref: string;
  name: string;
  routeIds: number[];
}

export interface MasterUpdateSpec {
  relation: OsmRelation;
  addRouteIds: number[];
  removeRouteIds: number[];
  /** Изменены только теги мастера (состав мог не меняться). */
  tagsChanged?: boolean;
}

/** Изменения route_master: новые мастера и добавление маршрутов в существующие. */
export function buildMastersOsm(creates: MasterCreateSpec[], updates: MasterUpdateSpec[]): string {
  if (creates.length === 0 && updates.length === 0) return '';
  let xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
  xml += '<osm version="0.6" generator="osm-transit-editor">\n';
  for (const create of creates) {
    if (create.routeIds.length === 0) continue;
    const members: OsmMember[] = create.routeIds.map((ref) => ({ type: 'relation', ref, role: '' }));
    const tags: Record<string, string> = {
      type: 'route_master',
      route_master: create.routeMaster,
      ref: create.ref,
      name: create.name,
    };
    xml += relationXml(create.tempId, 0, members, tags);
  }
  for (const update of updates) {
    const removeSet = new Set(update.removeRouteIds);
    const kept = update.relation.members.filter((member) =>
      !(member.type === 'relation' && removeSet.has(member.ref)));
    const add = update.addRouteIds.filter((ref) =>
      !kept.some((member) => member.type === 'relation' && member.ref === ref));
    if (add.length === 0 && kept.length === update.relation.members.length && !update.tagsChanged) continue;
    const members: OsmMember[] = kept.slice();
    for (const ref of add) members.push({ type: 'relation', ref, role: '' });
    xml += relationXml(update.relation.id, update.relation.version, members, update.relation.tags, true);
  }
  xml += '</osm>\n';
  return xml;
}

export function buildDisabledRoutesOsm(relations: OsmRelation[]): string {
  if (relations.length === 0) return '';
  let xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
  xml += '<osm version="0.6" generator="osm-transit-editor">\n';
  for (const relation of relations) {
    xml += relationXml(relation.id, relation.version, relation.members, disabledRouteTags(relation.tags), true);
  }
  xml += '</osm>\n';
  return xml;
}

/**
 * Изменение существующего маршрута: новое отношение целиком + новые/изменённые
 * узлы и way из плана резки граничных way.
 */
export function buildRouteModificationOsm(
  relation: OsmRelation,
  splitData: OsmData | null,
  originalData: OsmData | null,
  otherRelations: OsmRelation[] = [],
): string {
  let xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
  xml += '<osm version="0.6" generator="osm-transit-editor">\n';
  if (splitData && originalData) {
    // Выгружаем изменённые/новые way, а также все неизменённые way-члены отношения,
    // чтобы JOSM видел маршрут целиком (включая соединители вроде 209347647) и мог рисовать его без пропусков.
    const memberWayIds = new Set<number>();
    for (const member of relation.members) {
      if (member.type === 'way') memberWayIds.add(member.ref);
    }
    const emittedWays: OsmWay[] = [];
    const emittedWayIds = new Set<number>();
    for (const way of splitData.ways.values()) {
      const before = originalData.ways.get(way.id);
      const changed = !before
        || before.nodes.length !== way.nodes.length
        || before.nodes.some((id, idx) => id !== way.nodes[idx]);
      if ((changed || memberWayIds.has(way.id)) && !emittedWayIds.has(way.id)) {
        emittedWays.push(way);
        emittedWayIds.add(way.id);
      }
    }
    // Для JOSM в файле нужны все узлы этих way с координатами (иначе линии не рисуются),
    // новые узлы разрезов/соединителей и узлы-остановки из изменённых отношений.
    const nodeIds = new Set<number>();
    for (const way of emittedWays) for (const id of way.nodes) nodeIds.add(id);
    for (const node of splitData.nodes.values()) {
      if (!originalData.nodes.has(node.id)) nodeIds.add(node.id);
    }
    for (const member of relation.members) if (member.type === 'node') nodeIds.add(member.ref);
    for (const other of otherRelations) {
      for (const member of other.members) if (member.type === 'node') nodeIds.add(member.ref);
    }
    for (const id of nodeIds) {
      const node = splitData.nodes.get(id) ?? originalData.nodes.get(id);
      if (!node) continue;
      const before = originalData.nodes.get(id);
      const changed = !!before && (before.lat !== node.lat || before.lon !== node.lon
        || JSON.stringify(before.tags) !== JSON.stringify(node.tags));
      xml += nodeXml(id, before ? before.version : 0, node.lat, node.lon, node.tags, changed ? 'modify' : undefined);
    }
    for (const way of emittedWays) {
      const before = originalData.ways.get(way.id);
      const changed = !!before && (before.nodes.length !== way.nodes.length
        || before.nodes.some((nodeId, idx) => nodeId !== way.nodes[idx])
        || JSON.stringify(before.tags) !== JSON.stringify(way.tags));
      xml += '  <way id="' + way.id + '" version="' + (before ? before.version : 0) + '"' + (changed ? ' action="modify"' : '') + '>\n';
      for (const nodeId of way.nodes) xml += '    <nd ref="' + nodeId + '"/>\n';
      xml += tagsXml(way.tags);
      xml += '  </way>\n';
    }
  }
  for (const other of otherRelations) {
    if (other.id === relation.id) continue;
    xml += relationXml(other.id, other.version, other.members, other.tags, true);
  }
  xml += relationXml(relation.id, relation.version, relation.members, relation.tags, true);
  xml += '</osm>\n';
  return xml;
}

/** Новые отдельные узлы (например, новогодние 3D-объекты) для экспорта/загрузки в OSM. */
export function buildCreatedNodesOsm(nodes: OsmNode[]): string {
  if (nodes.length === 0) return '';
  let xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
  xml += '<osm version="0.6" generator="osm-transit-editor">\n';
  for (const node of nodes) {
    xml += nodeXml(node.id, 0, node.lat, node.lon, node.tags ?? {});
  }
  xml += '</osm>\n';
  return xml;
}
