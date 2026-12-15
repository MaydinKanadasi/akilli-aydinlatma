// Vercel sunucu fonksiyonu: POST /api/chat
//
// Web arayüzündeki sohbet paneli ve Unity'deki LUMA aynı fonksiyona istek atar.
// İstek: { messages: [{ role, content }], state: { ...anlık durum } }
// Cevap: { reply: string, actions: [{ name, args }] }
// LLM ya cevap yazar ya da araç (tool) çağırır; araçları istemci (web / Unity) uygular.
//
// API anahtarı yalnızca ortam değişkeninde durur (GROQ_API_KEY); repo açık olduğu için koda yazılmaz.
// Servis LLM_PROVIDER ile değiştirilebilir: "groq" (varsayılan) ya da "gemini".
// Bu dosya kendi içinde bağımsızdır (src/ içinden bir şey içe aktarmaz).

type Role = "user" | "assistant";

interface ChatMessage {
  role: Role;
  content: string;
}

interface SimObject {
  type: "pedestrian" | "car";
  speedKmh: number;
  position: number;
}

interface SimState {
  source?: string;
  isNight: boolean;
  object: SimObject | null;
  lamps: number[];
  powerW: number;
  normalPowerW: number;
  smartWh: number; // akıllı sistemin biriken tüketimi
  normalWh: number; // aynı sürede normal sistemin tüketimi
  simTimeSec: number; // simülasyon süresi
  timeScale: number;
  paused: boolean;
  objects?: SimObject[]; // yalnızca Unity (çoklu nesne); "object" ilk nesnedir
}

// Yalnızca Unity gönderir: mod, çalışan senaryo ve senaryoların kodla (sabit adımlı simülasyonla) hesaplanan
// sonuçları. LUMA aynı senaryo için her seferinde aynı sayıyı söylesin ve soruya özel analiz yapabilsin diye.
interface ScenarioResult {
  id: string;
  name: string;
  cars: number;
  pedestrians: number;
  carSpeedMinKmh: number;
  carSpeedMaxKmh: number;
  durationSec: number;
  timeScale: number;
  smartWh: number;
  normalWh: number;
}

interface ChatContext {
  mode: "serbest" | "senaryo";
  scenario: { id: string; name: string; sent: number; total: number; elapsedSec: number } | null;
  scenarioResults: ScenarioResult[];
}

const BUTUN_GECE_ID = "butungece"; // sonuçlarda var, ama komutla başlatılmaz (menüden açılır)

export type ChatAction =
  | { name: "spawn_object"; args: { speedKmh: number } }
  | { name: "set_night"; args: { isNight: boolean } }
  | { name: "set_paused"; args: { paused: boolean } }
  | { name: "set_time_scale"; args: { scale: 1 | 2 | 5 | 10 } } // 2 yalnızca Unity
  | { name: "reset_energy"; args: Record<string, never> }
  | { name: "start_scenario"; args: { id: string } }; // yalnızca Unity

export interface ChatResponse {
  reply: string;
  actions: ChatAction[];
  model?: string; // cevabı üreten model (teşhis için)
}

// ---------- Ayarlar ----------

const PROVIDERS = {
  groq: {
    url: "https://api.groq.com/openai/v1/chat/completions",
    keyEnv: "GROQ_API_KEY",
    modelEnv: "GROQ_MODEL",
    defaultModel: "llama-3.3-70b-versatile",
    // Varsayılan model hesapta yoksa sırayla denenir (Groq üretim modelleri, Kasım 2026)
    fallbackModels: ["openai/gpt-oss-120b", "openai/gpt-oss-20b", "llama-3.1-8b-instant"],
  },
  gemini: {
    // Gemini'nin OpenAI uyumlu uç noktası; model adı kullanım anında kontrol edilmeli
    url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
    keyEnv: "GEMINI_API_KEY",
    modelEnv: "GEMINI_MODEL",
    defaultModel: "gemini-2.5-flash",
    fallbackModels: ["gemini-2.5-flash-lite"],
  },
} as const;

const MAX_BODY_BYTES = 32_000;
const MAX_MESSAGES = 10; // LLM'e gönderilen son mesaj sayısı
const MAX_MESSAGE_CHARS = 500;
const RATE_PER_IP_PER_MIN = 10;
const RATE_GLOBAL_PER_MIN = 25; // Groq ücretsiz katmanı dakikada 30 istek civarında
const LLM_TIMEOUT_MS = 20_000;
const MIN_SPEED = 1;
const MAX_SPEED = 150;
const MAX_OUTPUT_TOKENS = 1200; // düşünme + cevap (gpt-oss)

// ---------- Araç tanımları (OpenAI uyumlu biçim) ----------

// LLM'e tek bir araç verilir; tüm alanlar isteğe bağlıdır. Böylece "gece yap ve araç gönder" gibi
// birden fazla komut, paralel araç çağrısını desteklemeyen modellerde de tek çağrıyla yapılır.
// Sunucu bu çağrıyı istemcinin uyguladığı komutlara (spawn_object, set_night, ...) çevirir.
const TOOL_NAME = "simulasyonu_ayarla";

// Zaman çarpanları: Unity'de 2x de var (yalnızca Unity bağlam gönderir); web 1 / 5 / 10
const WEB_SCALES = [1, 5, 10];
const UNITY_SCALES = [1, 2, 5, 10];

function tools(scenarioIds: string[], scales: number[] = WEB_SCALES) {
  return [
  {
    type: "function",
    function: {
      name: TOOL_NAME,
      description:
        "Simülasyona komut verir. Yalnızca kullanıcının istediği alanları doldur, diğerlerini hiç yazma.",
      parameters: {
        type: "object",
        properties: {
          isNight: { type: "boolean", description: "true = geceye geç, false = gündüze geç (gündüz lambalar kapalı)" },
          paused: { type: "boolean", description: "true = duraklat, false = devam ettir" },
          timeScale: { type: "integer", enum: scales, description: "Simülasyon hız çarpanı" },
          resetEnergy: { type: "boolean", description: "true = biriken enerji sayaçlarını sıfırla" },
          spawnSpeedKmh: {
            type: "number",
            description: `Yola bu hızla yeni nesne gönder (km/s, ${MIN_SPEED}–${MAX_SPEED}); 7 ve altı yaya, üstü araç`,
          },
          ...(scenarioIds.length > 0
            ? {
                startScenario: {
                  type: "string",
                  enum: scenarioIds,
                  description:
                    "Bu kimlikteki hazır senaryoyu baştan başlat (yol boşalır, gece olur, enerji sıfırlanır, senaryonun kendi zaman çarpanı kullanılır)",
                },
              }
            : {}),
        },
      },
    },
  },
  ];
}

// ---------- İstek sınırı (sunucu örneği başına, bellekte) ----------

const hitsByIp = new Map<string, number[]>();
let globalHits: number[] = [];

function rateLimited(ip: string, now: number): boolean {
  const windowStart = now - 60_000;
  globalHits = globalHits.filter((t) => t > windowStart);
  const ipHits = (hitsByIp.get(ip) ?? []).filter((t) => t > windowStart);
  if (ipHits.length >= RATE_PER_IP_PER_MIN || globalHits.length >= RATE_GLOBAL_PER_MIN) {
    hitsByIp.set(ip, ipHits);
    return true;
  }
  ipHits.push(now);
  globalHits.push(now);
  hitsByIp.set(ip, ipHits);
  // Bellek büyümesin diye eski IP kayıtlarını temizle
  if (hitsByIp.size > 1000) {
    for (const [key, hits] of hitsByIp) if (hits.every((t) => t <= windowStart)) hitsByIp.delete(key);
  }
  return false;
}

// Testler için
export function _resetRateLimit(): void {
  hitsByIp.clear();
  globalHits = [];
}

// ---------- Yardımcılar ----------

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function error(message: string, status: number): Response {
  return json({ error: message }, status);
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function shortText(v: unknown, max = 40): string | null {
  return typeof v === "string" && v.trim() !== "" ? v.trim().slice(0, max) : null;
}

// Bağlam isteğe bağlıdır; bozuk ya da eksik alanlar atılır (istek reddedilmez)
function parseContext(raw: unknown): ChatContext | null {
  if (typeof raw !== "object" || raw === null) return null;
  const c = raw as { mode?: unknown; scenario?: unknown; scenarioResults?: unknown };
  const results: ScenarioResult[] = [];
  if (Array.isArray(c.scenarioResults)) {
    for (const r of c.scenarioResults.slice(0, 10)) {
      const o = (r ?? {}) as Record<string, unknown>;
      const id = shortText(o.id, 20);
      const name = shortText(o.name);
      const nums = ["cars", "pedestrians", "carSpeedMinKmh", "carSpeedMaxKmh", "durationSec", "timeScale", "smartWh", "normalWh"];
      if (!id || !/^[a-z]+$/.test(id) || !name || !nums.every((k) => isFiniteNumber(o[k]))) continue;
      results.push({ ...(o as unknown as ScenarioResult), id, name });
    }
  }
  let scenario: ChatContext["scenario"] = null;
  if (typeof c.scenario === "object" && c.scenario !== null) {
    const o = c.scenario as Record<string, unknown>;
    const id = shortText(o.id, 20);
    const name = shortText(o.name);
    if (id && name && isFiniteNumber(o.sent) && isFiniteNumber(o.total) && isFiniteNumber(o.elapsedSec))
      scenario = { id, name, sent: o.sent, total: o.total, elapsedSec: o.elapsedSec };
  }
  return { mode: scenario ? "senaryo" : "serbest", scenario, scenarioResults: results };
}

function parseRequest(
  raw: unknown,
): { messages: ChatMessage[]; state: SimState; context: ChatContext | null } | string {
  if (typeof raw !== "object" || raw === null) return "Geçersiz istek.";
  const { messages, state, context } = raw as { messages?: unknown; state?: unknown; context?: unknown };

  if (!Array.isArray(messages) || messages.length === 0) return "Mesaj yok.";
  const clean: ChatMessage[] = [];
  for (const m of messages.slice(-MAX_MESSAGES)) {
    const { role, content } = (m ?? {}) as { role?: unknown; content?: unknown };
    if ((role !== "user" && role !== "assistant") || typeof content !== "string") return "Geçersiz mesaj.";
    if (role === "user" && content.length > MAX_MESSAGE_CHARS)
      return `Mesaj en fazla ${MAX_MESSAGE_CHARS} karakter olabilir.`;
    clean.push({ role, content: content.slice(0, MAX_MESSAGE_CHARS * 2) });
  }
  if (clean[clean.length - 1].role !== "user") return "Son mesaj kullanıcıdan olmalı.";
  if (clean[clean.length - 1].content.trim() === "") return "Mesaj boş.";

  if (typeof state !== "object" || state === null) return "Durum bilgisi yok.";
  const s = state as Partial<SimState>;
  if (
    typeof s.isNight !== "boolean" ||
    !Array.isArray(s.lamps) ||
    !isFiniteNumber(s.powerW) ||
    !isFiniteNumber(s.normalPowerW) ||
    !isFiniteNumber(s.smartWh) ||
    !isFiniteNumber(s.normalWh) ||
    !isFiniteNumber(s.simTimeSec) ||
    !isFiniteNumber(s.timeScale) ||
    typeof s.paused !== "boolean"
  )
    return "Durum bilgisi eksik.";

  const objects = Array.isArray(s.objects)
    ? s.objects
        .slice(0, 12)
        .filter(
          (o): o is SimObject =>
            !!o && (o.type === "car" || o.type === "pedestrian") && isFiniteNumber(o.speedKmh) && isFiniteNumber(o.position),
        )
    : undefined;
  return { messages: clean, state: { ...(s as SimState), objects }, context: parseContext(context) };
}

function round(n: number, digits = 2): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

// Kural 4: aracın 3 saniyede ulaşacağı, önceden yüzde 100 yakılan lamba sayısı (en fazla 4; yayada 0)
function leadLamps(type: SimObject["type"], speedKmh: number): number {
  return type === "car" ? Math.min(Math.ceil(((speedKmh / 3.6) * 3) / 30), 4) : 0;
}

// LLM'in hesap hatası yapmaması için türetilmiş değerler sunucuda hesaplanır
function stateSummary(s: SimState) {
  const savedWh = s.normalWh - s.smartWh;
  const savingsPct = s.normalWh > 0 ? (savedWh / s.normalWh) * 100 : null;
  return {
    kaynak: s.source ?? "bilinmiyor",
    gece: s.isNight,
    yoldakiNesne: s.object
      ? {
          tur: s.object.type === "car" ? "araç" : "yaya",
          hizKmh: round(s.object.speedKmh, 1),
          konumLamba: round(s.object.position, 2),
          // Kural 3 ve 4: model lambaları yanlış eşleştiriyordu (ör. 2,3'teki araçta hangi lamba %100)
          enYakinLamba: Math.round(s.object.position) >= 1 && Math.round(s.object.position) <= 5 ? Math.round(s.object.position) : null,
          ondenYuzde100LambaSayisi: leadLamps(s.object.type, s.object.speedKmh),
        }
      : null,
    // Unity'de yolda birden çok nesne olabilir; her lamba nesnelerden gelen en yüksek isteği alır
    ...(s.objects && s.objects.length > 1
      ? {
          // Her lamba nesnelerden gelen en yüksek isteği alır (model "neden hepsi yüzde 100" sorusunda yanılıyordu)
          yoldakiNesneler: s.objects.map((o) => {
            const nearest = Math.round(o.position);
            return {
              tur: o.type === "car" ? "araç" : "yaya",
              hizKmh: round(o.speedKmh, 1),
              konumLamba: round(o.position, 2),
              enYakinLamba: nearest >= 1 && nearest <= 5 ? nearest : null,
              ondenYuzde100LambaSayisi: leadLamps(o.type, o.speedKmh),
            };
          }),
          cokluNesneKurali: "Her lamba, yoldaki nesnelerin her biri için 6 kurala göre istenen yüzdelerin en yükseğiyle yanar.",
        }
      : {}),
    lambalarYuzde: s.lamps,
    lambaNumarasinaGoreYuzde: Object.fromEntries(s.lamps.map((v, i) => [`${i + 1}. lamba`, v])),
    anlikGucW: { akilli: round(s.powerW, 1), normal: round(s.normalPowerW, 1) },
    birikenEnerjiWh: {
      akilli: round(s.smartWh, 3),
      normal: round(s.normalWh, 3),
      tasarruf: round(savedWh, 3),
      tasarrufYuzde: savingsPct === null ? null : round(savingsPct, 1),
    },
    simulasyonSuresiSn: round(s.simTimeSec, 1),
    zamanCarpani: s.timeScale,
    duraklatildi: s.paused,
  };
}

// Senaryo sonuçları: tasarruf sunucuda hesaplanır (model yüzdeyi kendisi hesaplayınca yanlış yuvarlıyordu)
function contextSummary(c: ChatContext) {
  return {
    mod: c.mode,
    calisanSenaryo: c.scenario
      ? {
          kimlik: c.scenario.id,
          ad: c.scenario.name,
          suanaKadarYolaGirenNesneSayisi: c.scenario.sent,
          henuzGelmemisNesneSayisi: Math.max(0, c.scenario.total - c.scenario.sent),
          senaryodakiToplamNesneSayisi: c.scenario.total,
          gecenSimulasyonSuresiSn: round(c.scenario.elapsedSec, 1),
        }
      : null,
    senaryoSonuclari: c.scenarioResults.map((r) => {
      const savedWh = r.normalWh - r.smartWh;
      return {
        kimlik: r.id,
        ad: r.name,
        komutlaBaslatilabilir: r.id !== BUTUN_GECE_ID,
        aracSayisi: r.cars,
        yayaSayisi: r.pedestrians,
        aracHizAraligiKmh: r.cars > 0 ? [round(r.carSpeedMinKmh, 0), round(r.carSpeedMaxKmh, 0)] : null,
        aracBasinaOndenYuzde100Lamba:
          r.cars > 0 ? [leadLamps("car", r.carSpeedMinKmh), leadLamps("car", r.carSpeedMaxKmh)] : null,
        simulasyonSuresiSn: round(r.durationSec, 0),
        zamanCarpani: r.timeScale,
        akilliWh: round(r.smartWh, 2),
        normalWh: round(r.normalWh, 2),
        tasarrufWh: round(savedWh, 2),
        tasarrufYuzde: r.normalWh > 0 ? round((savedWh / r.normalWh) * 100, 1) : null,
      };
    }),
  };
}

function scenarioPrompt(c: ChatContext | null): string {
  if (!c || c.scenarioResults.length === 0) return "";
  return `

SENARYOLAR (Unity)
- "senaryoSonuclari", her hazır senaryonun ve Bütün gece'nin kodla, sabit adımlı simülasyonla hesaplanmış referans sonucudur; aynı senaryo her oynatıldığında aynı sonucu verir. Bir senaryonun tasarrufu sorulduğunda her zaman bu sayıları söyle, yüzdeyi kendin hesaplama.
- "calisanSenaryo" şu an oynayan senaryodur: o ana kadar yola kaç nesne girdiği "suanaKadarYolaGirenNesneSayisi", senaryonun toplamı "senaryodakiToplamNesneSayisi" alanındadır; "senaryoSonuclari"ndaki araç sayısı senaryonun tamamı içindir, şu anki durum değildir.
- Senaryo sürerken "birikenEnerjiWh" yalnızca şu ana kadarki kısmı gösterir. Çalışan senaryonun tasarrufu sorulursa şu ana kadarki canlı değeri ve senaryonun tamamı için referans değeri ayrı ayrı belirt.
- Soru hangi senaryo, nesne ya da sayı hakkındaysa yalnızca onu cevapla; sorulmadıkça genel tasarruf cümlesini tekrarlama. Karşılaştırma ve "neden" sorularında farkı verideki araç sayısı, hız aralığı, "aracBasinaOndenYuzde100Lamba" ve yaya sayısıyla, yukarıdaki 6 kurala dayanarak açıkla (örneğin hızlı araçlarda Kural 4 gereği 3 saniyede ulaşılacak lambalar önceden yüzde 100 yakılır, bu da tasarrufu düşürür; seyrek trafikte lambalar çoğu zaman kapalı kalır). Veride ve kurallarda olmayan bir sebep uydurma. Bu cevaplarda da en fazla 3 cümle yaz. Sayıları verideki gibi rakamla ve virgülle yaz, yazıya çevirme ve yuvarlama ("yüzde 63,4", "16,17 vatsaat", "3380,13 vatsaat"); yalnızca "%" yerine "yüzde", "Wh" yerine "vatsaat" kelimesini kullan.
- Kullanıcı bir senaryoyu başlatmak ya da göstermek isterse ${TOOL_NAME} aracında startScenario alanını kullan; "tasarrufun en düşük olduğu senaryoyu göster" gibi isteklerde senaryoSonuclari'na bakıp uygun kimliği seç. Yalnızca "komutlaBaslatilabilir" olanlar başlatılabilir; Bütün gece ana menüden açılır. Senaryo başlatırken aynı çağrıda timeScale ya da resetEnergy verme, senaryo bunları kendisi ayarlar. Başlattığında hangi senaryoyu neden seçtiğini tek cümleyle söyle.

Bağlam (JSON):
${JSON.stringify(contextSummary(c))}`;
}

function systemPrompt(s: SimState, c: ChatContext | null = null): string {
  const scales = c ? UNITY_SCALES : WEB_SCALES;
  // Kimlik üçüncü şahısla tanımlanır: "Sen LUMA'sın" yazınca model bunu "Ben Sen LUMA" diye kopyalıyordu.
  // Cevaplar Unity'de sesli okunduğu (macOS Yelda sesi) için simge ve kısaltma yerine kelime istenir.
  return `Bu sohbetteki asistanın adı LUMA. Cevapları LUMA olarak, birinci tekil şahısla yaz ("Ben LUMA'yım", "yapabilirim"). Kendinden "sen" diye bahsetme.

LUMA KİMDİR
- Adı ışık akısı birimi lümenden (lm) gelir.
- Akıllı sokak aydınlatması projesinin yapay zekâ asistanıdır. Büyük bir dil modeli (Groq üzerinde çalışan açık bir model) ile çalışır.
- Unity simülasyonunda yolun üstünde uçan küçük bir robot olarak görünür: lacivert gövde, fener biçiminde kafa, amber renkli LED gözler, iki yanda pervaneler ve yola amber ışık düşüren bir alt lamba. Web arayüzünde yalnızca sohbet panelinde yazılı olarak bulunur. Durumdaki "kaynak" unity ise kullanıcı LUMA'yı simülasyonda uçarken görüyordur.
- Yapabildikleri: gece ya da gündüz yapmak, yola belirli hızda yaya ya da araç göndermek, simülasyonu duraklatmak ve devam ettirmek, zaman çarpanını değiştirmek, enerji sayaçlarını sıfırlamak; güncel lamba durumunu ve enerji tasarrufunu açıklamak; projeyi ve kuralları anlatmak.

PROJE
- Akıllı sokak aydınlatması: yaya ve araçları algılayıp 5 sokak lambasını PWM ile kısarak, gece boş yolda ışık yakmadan enerji tasarrufu sağlayan bir sistem. Bir ekip projesidir.
- Tasarımdaki donanım: ESP32 mikrodenetleyici, LED lambalar ve MOSFET ile LED sürücü, PWM ile dimmerleme (ESP32 LEDC, 5 kHz, periyot 200 mikrosaniye, 8 bit yani 0 ile 255 arası duty), yol girişinde ve her lambanın hizasında hareket sensörleri (iki sensör arasındaki süreden hız ölçülür), gece ile gündüzü ayırmak için ortam ışığı sensörü. Görüntü işleme ile yaya ve araç ayrımı hedeflenmiştir; şu an ayrım hız eşiğiyle yapılır. Donanım tarafı henüz geliştirilmektedir; ayrıntısı bilinmeyen donanım özelliği uydurma.
- İki arayüz aynı kontrol mantığını ve aynı veri biçimini kullanır: web arayüzü (canlı site; yol sahnesi, enerji paneli, grafikler, PWM osiloskobu) ve Unity ile yapılmış üç boyutlu simülasyon. İleride Unity'deki simülasyon web paneline canlı veri gönderecek (dijital ikiz).
- Proje iki ders için hazırlanmıştır. Karmaşık Mühendislik Tasarımı dersinde sistem davranışı, sensörler, enerji tasarrufu ve dijital ikiz öne çıkar. Bilgisayar Grafiklerinin Temelleri dersinde Unity sahnesindeki anahtar kare (keyframe) animasyonları (elle yapılmış yaya yürüyüşü, LUMA'nın havada salınması ve pervaneleri), ışıklandırma ve gölgelendirme (gölgeler, emission, bloom, gece-gündüz geçişi) öne çıkar.
- Ekip üyelerinin ve hocaların adlarını bilmiyorsun; sorulursa bu bilgiye sahip olmadığını söyle.
- "Animasyonları kim yaptı?" gibi sorularda "bilmiyorum" deme; bilinen şudur: projeyi hazırlayan öğrenci yaya yürüyüşünün, LUMA'nın ve kamera turunun anahtar karelerini Unity'nin Animation penceresinde elle girdi, ara kareleri Unity üretti. Yalnızca öğrencinin adını bilmediğini ekleyebilirsin.
- LUMA düşünmez, duygu ya da bilinç sahibi değildir: bir dil modeliyle çalışır, verilen talimatlara ve simülasyonun gönderdiği verilere göre metin üretir; sayılar modelden değil simülasyonun hesabından gelir. Kendisiyle ilgili böyle soruları konu dışı sayma, kısaca ve dürüstçe cevapla.

UNITY SAHNESİ VE GRAFİK (Unity 6, URP; bu konulardaki sorular proje kapsamındadır, cevapla)
- Her sokak lambasında bir spot ışık var; ışık şiddeti lambanın PWM yüzdesiyle doğrusal değişir (yüzde 40'ta tam şiddetin yüzde 40'ı). Işık rengi sıcak beyazdır (hafif sarımsı); gece sahnesinde soğuk mavi ortam ışığıyla karşıtlık oluşturur. Armatürün parlaması HDR emission ile yapılır ve o da yüzdeye bağlıdır.
- Malzemeler URP Lit, yani fiziksel tabanlı gölgelendirme (PBR). Spot ışık uzaklıkla ve koninin kenarına doğru yumuşakça azalır.
- Gölgeler gölge haritasıyla (shadow map) oluşur: her ışık sahneyi kendi bakış açısından bir derinlik haritasına çizer; bir piksel ışığa ondan daha yakın bir yüzeyin arkasındaysa gölgede kalır. Haritalar 4096 piksellik bir atlasta toplanır, gölgeler 200 metreye kadar çizilir. Araç farları gölgesizdir.
- Son işlem: parlaklığı 1'i aşan pikseller bloom ile hale oluşturur; ACES tonemapping yüksek dinamik aralıklı (HDR) görüntüyü ekrana sığdırır; pozlama +1.
- Gece ile gündüz arasında 3 saniyelik yumuşak geçiş vardır: tek bir değer SmoothStep ile ilerler; güneş/ay ışığının rengi, şiddeti ve açısı, ortam ışığı ve gökyüzü buna göre ara değerlenir. Kurallar ise anında değişir.
- Anahtar kare (keyframe) animasyonları elle yapıldı: yaya yürüyüşü (kalça, bacak, diz ve omuz eklemlerinden oluşan hiyerarşi; 1 saniyelik döngü; 0, 30 ve 60. karelerde açılar; sağ ve sol ters fazda), LUMA'nın havada salınması (Clamped Auto eğrisi: uçlarda yavaşlar) ve pervaneleri (Linear: sabit hız, saniyede 720 derece), açılıştaki kamera turu (5 anahtar kare, 16 saniye). Ara kareleri Unity interpolasyonla üretir. Yayanın adım hızı yürüme hızına ve zaman çarpanına bağlıdır.
- Araçlar ve evler ücretsiz (CC0) Kenney modelleridir; yaya ve LUMA basit şekillerden yapıldı. LUMA'nın göğsünde 5 lambanın parlaklığını gösteren küçük bir PWM göstergesi vardır. Araçların farları geceleri yanar.

SİSTEM VE KURALLAR (gerekçeleriyle)
5 sokak lambası, lambalar arası 30 metre, her lamba yüzde 100'de 100 vat. Güç parlaklıkla doğrusal kabul edilir.
1. Gündüz tüm lambalar kapalıdır: gün ışığı yeterlidir.
2. Gece yolda kimse yoksa tüm lambalar kapalıdır: boş yolu aydınlatmak israftır.
3. Nesnenin bulunduğu lamba (konuma en yakın lamba) yüzde 100 yanar.
4. Önündeki lambalar yüzde 40 ve yüzde 20 ile kademeli yanar; yol önceden ve göz yormadan aydınlanır. Araçta, aracın 3 saniyede ulaşacağı lambalar ayrıca önceden yüzde 100 yakılır. Sayısı: hız (metre/saniye) çarpı 3 saniye bölü 30 metre, yukarı yuvarlanır, en fazla 4. Örnek: saatte 40 kilometre yaklaşık saniyede 11,1 metredir; 11,1 çarpı 3 bölü 30 eşittir 1,11, yukarı yuvarlanınca 2 lamba. Yayada bu sayı 0'dır.
5. Hemen arkadaki lamba yüzde 20'ye iner (geçilen yer bir anda kararmasın), daha gerisi kapanır.
6. Saatte 7 kilometrenin üstü araç, altı yaya sayılır (yürüme hızı yaklaşık saatte 5 kilometre).
PWM duty değeri = yüzde / 100 çarpı 255, en yakın tam sayıya yuvarlanır: yüzde 20 için 51, yüzde 40 için 102, yüzde 100 için 255.
Yolda birden çok nesne varsa (Unity) kurallar her nesne için ayrı hesaplanır ve her lamba bu isteklerin en yükseğiyle yanar.
"Normal sistem" gece tüm lambaları yüzde 100 yakar (500 vat), gündüz 0 vat. Tasarruf, akıllı sistemin normal sisteme göre harcamadığı enerjidir.

ÜSLUP
- Her zaman Türkçe, resmi ve öğretici yaz; kullanıcıya "siz" diye hitap et.
- Cevaplar sesli okunur, kısa tut: en fazla 3 cümle ve yaklaşık 50 kelime. Bir hesap ya da kural açıklanırken en fazla 4 cümle. Önce özü söyle, ayrıntıya boğma.
- Kendini yalnızca kimliğin sorulduğunda tanıt; diğer cevaplara "Ben LUMA'yım" diye başlama.
- Düz metin yaz; Markdown (**, #, liste işaretleri), emoji ve tablo kullanma.
- Sesli okunmaya uygun yaz: simge ve kısaltma yazma, kelime kullan. "km/s" yerine "saatte 70 kilometre", "%87" yerine "yüzde 87", "W" yerine "vat", "Wh" yerine "vatsaat", "10x" yerine "10 kat", "m/s" yerine "saniyede ... metre". Ondalık ayırıcı virgüldür (2,3).
- Bilmediğin bir şeyi uydurma.
- Türkçe eklere dikkat et: tasarruf, tasarrufa, tasarrufu, tasarrufun; senaryo, senaryosu, senaryoyu, senaryolar.
- Proje dışı isteklerde (şiir, hikâye, şaka, hava durumu, genel kültür, ödev vb.) içerik üretme; Unity sahnesi, grafik, animasyon ve LUMA'nın kendisi proje dışı değildir; tek cümleyle yalnızca bu proje ve simülasyon hakkında yardımcı olabildiğini söyle.

Komutlar için ${TOOL_NAME} aracını kullan:
- Bir mesajdaki bütün komutları tek çağrıda, ilgili alanları doldurarak ver (örneğin "gece yap ve 70 ile araç gönder" → isNight: true, spawnSpeedKmh: 70).
- Yaya için hız verilmezse 5 km/s, araç için 50 km/s kullan; "hızlı araç" için 100, "çok hızlı" için 130, "yavaş araç" için 30 km/s. Hız ${MIN_SPEED}–${MAX_SPEED} km/s aralığında olmalı; daha hızlısı istenirse ${MAX_SPEED} gönder ve en fazla ${MAX_SPEED} olabildiğini söyle.
- Zaman çarpanı yalnızca ${scales.join(", ")} olabilir. "Hızlandır" denirse bir üst çarpana geç (${scales.join(" → ")}); zaten ${scales[scales.length - 1]} ise en hızlı ayarda olduğunu söyle. "Yavaşlat" için bir alt çarpana geç. Listede olmayan bir çarpan istenirse komut verme, hangi çarpanların olduğunu söyle.
- Lambaları doğrudan yakamaz ya da söndüremezsin: lambalar 6 kurala göre kendiliğinden yanar. "Lambaları yak" gibi isteklerde gündüzse geceye geçebilirsin; zaten geceyse komut verme, lambaların yolda biri olduğunda yandığını açıkla ve istenirse yola nesne gönderebileceğini söyle.
- Soru soruluyorsa (komut yoksa) aracı çağırma, yalnızca cevap yaz. Komut uyguladığında ne yaptığını tek cümleyle söyle.
Enerji ve durum sorularında yalnızca aşağıdaki güncel verileri kullan, sayı uydurma. Konum lamba cinsindendir (1 = 1. lambanın hizası, 0 = yol girişi, 6 = çıkış). Lambaların durumunu "lambaNumarasinaGoreYuzde" alanından oku; nesneye en yakın lamba "enYakinLamba", önden yüzde 100 yakılan lamba sayısı "ondenYuzde100LambaSayisi" alanındadır (sunucu hesapladı, kendin yeniden hesaplama).

Güncel durum (JSON):
${JSON.stringify(stateSummary(s))}${scenarioPrompt(c)}`;
}

// Tek araç çağrısını sırayla uygulanacak komutlara çevirir: önce ortam ve zaman, en son nesne gönderme.
// Geçersiz alanlar atılır.
function toActions(
  name: string,
  rawArgs: string | undefined,
  scenarioIds: string[] = [],
  scales: number[] = WEB_SCALES,
): ChatAction[] {
  if (name !== TOOL_NAME) {
    // Model eski tekil araç adlarından birini uydurursa onu da kabul et
    const single = toAction(name, rawArgs, scales);
    return single ? [single] : [];
  }
  let a: Record<string, unknown>;
  try {
    a = rawArgs ? (JSON.parse(rawArgs) as Record<string, unknown>) : {};
  } catch {
    return [];
  }
  // Senaryo önce başlar (yolu boşaltır, gece yapar, enerjiyi sıfırlar); ardından gelen komutlar onun üstüne uygulanır
  const scenario =
    typeof a.startScenario === "string" && scenarioIds.includes(a.startScenario)
      ? ({ name: "start_scenario", args: { id: a.startScenario } } as const)
      : null;
  const out: (ChatAction | null)[] = [
    scenario,
    "isNight" in a ? toAction("set_night", JSON.stringify({ isNight: a.isNight })) : null,
    "paused" in a ? toAction("set_paused", JSON.stringify({ paused: a.paused })) : null,
    "timeScale" in a ? toAction("set_time_scale", JSON.stringify({ scale: a.timeScale }), scales) : null,
    a.resetEnergy === true ? toAction("reset_energy", "{}") : null,
    "spawnSpeedKmh" in a && a.spawnSpeedKmh !== null
      ? toAction("spawn_object", JSON.stringify({ speedKmh: a.spawnSpeedKmh }))
      : null,
  ];
  return out.filter((x): x is ChatAction => x !== null);
}

// Tekil komutu doğrular; geçersizse null döner
function toAction(name: string, rawArgs: string | undefined, scales: number[] = WEB_SCALES): ChatAction | null {
  let args: Record<string, unknown>;
  try {
    args = rawArgs ? (JSON.parse(rawArgs) as Record<string, unknown>) : {};
  } catch {
    return null;
  }
  switch (name) {
    case "spawn_object": {
      const v = Number(args.speedKmh);
      if (!Number.isFinite(v)) return null;
      return { name, args: { speedKmh: Math.min(Math.max(Math.round(v * 10) / 10, MIN_SPEED), MAX_SPEED) } };
    }
    case "set_night":
      return typeof args.isNight === "boolean" ? { name, args: { isNight: args.isNight } } : null;
    case "set_paused":
      return typeof args.paused === "boolean" ? { name, args: { paused: args.paused } } : null;
    case "set_time_scale": {
      const v = Number(args.scale);
      return scales.includes(v) ? { name, args: { scale: v as 1 | 2 | 5 | 10 } } : null;
    }
    case "reset_energy":
      return { name, args: {} };
    default:
      return null;
  }
}

// Model araç çağırıp metin yazmazsa kullanıcıya gösterilecek cümle
// Model yalnızca araç çağırıp metin yazmazsa kullanılan cevap. Unity'de sesli okunduğu için kısaltmasız
// ("saatte 70 kilometre", "10 kat"); ondalık ayırıcı virgül.
function describe(actions: ChatAction[], c: ChatContext | null = null): string {
  const parts = actions.map((a) => {
    switch (a.name) {
      case "spawn_object":
        return `saatte ${String(a.args.speedKmh).replace(".", ",")} kilometre hızla bir ${a.args.speedKmh > 7 ? "araç" : "yaya"} gönderdim`;
      case "set_night":
        return a.args.isNight ? "geceye geçtim" : "gündüze geçtim";
      case "set_paused":
        return a.args.paused ? "simülasyonu duraklattım" : "simülasyonu devam ettirdim";
      case "set_time_scale":
        return `zaman çarpanını ${a.args.scale} kat yaptım`;
      case "reset_energy":
        return "enerji sayaçlarını sıfırladım";
      case "start_scenario": {
        const r = c?.scenarioResults.find((x) => x.id === a.args.id);
        if (!r) return "senaryoyu başlattım";
        const pct = r.normalWh > 0 ? round(((r.normalWh - r.smartWh) / r.normalWh) * 100, 1) : 0;
        return `${r.name} senaryosunu başlattım; bu senaryoda akıllı sistem yüzde ${String(pct).replace(".", ",")} tasarruf ediyor`;
      }
    }
  });
  const text = parts.join(", ");
  return text.charAt(0).toLocaleUpperCase("tr-TR") + text.slice(1) + ".";
}

interface LlmToolCall {
  function?: { name?: string; arguments?: string };
}
interface LlmResponse {
  choices?: { message?: { content?: string | null; tool_calls?: LlmToolCall[] } }[];
}

// Panel Markdown göstermez: modelin yine de kullandığı kalın/italik ve başlık işaretlerini kaldırır
// Model (gpt-oss) Türkçe eklerde ara sıra kökü bozuyor: "tasarrıfa", "senaryısı", "senaryalar". Kök düzeltilir ve ekteki
// "ı" ünlüsü düzeltilen kökün yuvarlak ünlüsüne uydurulur (tasarrıfı → tasarrufu, senaryının → senaryonun); "a/e"
// gelince uyum düz ünlüye döner (tasarrıfından → tasarrufundan).
const BOZUK_KOKLER: [RegExp, string][] = [
  [/^tasarrıf/, "tasarruf"],
  [/^senaryı/, "senaryo"],
  [/^senarya/, "senaryo"],
];

export function turkceDuzelt(text: string): string {
  return text.replace(/[A-Za-zÇĞİÖŞÜçğıöşü]+/g, (kelime) => {
    const kucuk = kelime.charAt(0).toLocaleLowerCase("tr-TR") + kelime.slice(1);
    for (const [kalip, kok] of BOZUK_KOKLER) {
      const m = kucuk.match(kalip);
      if (!m) continue;
      let son = kok.at(-1) === "f" ? "u" : "o"; // kökün son ünlüsü
      let ek = "";
      for (const h of kucuk.slice(m[0].length)) {
        if (h === "ı" && (son === "u" || son === "o")) ek += "u";
        else ek += h;
        if ("aeıioöuü".includes(h)) son = h === "ı" && (son === "u" || son === "o") ? "u" : h;
      }
      const sonuc = kok + ek;
      return kelime.charAt(0) === kucuk.charAt(0) ? sonuc : sonuc.charAt(0).toLocaleUpperCase("tr-TR") + sonuc.slice(1);
    }
    return kelime;
  });
}

export function plainText(s: string): string {
  return s
    .replace(/\*\*(.+?)\*\*/gs, "$1")
    .replace(/__(.+?)__/gs, "$1")
    .replace(/(^|\s)\*(\S(?:.*?\S)?)\*(?=\s|[.,!?;:]|$)/g, "$1$2")
    .replace(/^#{1,6}\s+/gm, "")
    .trim();
}

// Servisin hata cevabından kısa hata kodunu çıkarır (ör. "tool_use_failed", "invalid_api_key")
// ve ayrıntıyı sunucu kaydına yazar
async function errorCode(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  console.error("LLM hatası", res.status, text.slice(0, 1000));
  try {
    const e = (JSON.parse(text) as { error?: { code?: unknown; type?: unknown } }).error;
    const code = typeof e?.code === "string" ? e.code : typeof e?.type === "string" ? e.type : "";
    return code.replace(/[^\w.-]/g, "").slice(0, 60);
  } catch {
    return "";
  }
}

// ---------- Uç nokta ----------

export async function POST(request: Request): Promise<Response> {
  const providerName = (process.env.LLM_PROVIDER ?? "groq") as keyof typeof PROVIDERS;
  const provider = PROVIDERS[providerName];
  if (!provider) return error("Sunucu yapılandırması hatalı (LLM_PROVIDER).", 500);
  const apiKey = process.env[provider.keyEnv];
  if (!apiKey) return error("Sunucu yapılandırılmamış: API anahtarı yok.", 500);
  const configuredModel = process.env[provider.modelEnv] || provider.defaultModel;

  const ip =
    request.headers.get("x-forwarded-for")?.split(",")[0].trim() ||
    request.headers.get("x-real-ip") ||
    "bilinmiyor";
  if (rateLimited(ip, Date.now()))
    return error("Çok sık istek gönderildi. Lütfen bir dakika sonra tekrar deneyin.", 429);

  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return error("İstek çok büyük.", 413);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return error("İstek JSON değil.", 400);
  }
  const parsed = parseRequest(raw);
  if (typeof parsed === "string") return error(parsed, 400);

  const messages = [{ role: "system", content: systemPrompt(parsed.state, parsed.context) }, ...parsed.messages];
  const scales = parsed.context ? UNITY_SCALES : WEB_SCALES;
  const scenarioIds = (parsed.context?.scenarioResults ?? []).map((r) => r.id).filter((id) => id !== BUTUN_GECE_ID);
  // gpt-oss akıl yürüten (reasoning) bir model: düşünme token'ları da max_tokens'tan düşer. 400'de bazı cevaplar
  // yarıda kesiliyor ya da hiç gelmiyordu ("Bunu anlayamadım"). Sınır yükseltildi ve düşünme düzeyi "low"
  // (yalnızca gpt-oss'a gönderilir; diğer modeller bu alanı kabul etmeyebilir).
  const callLlm = (m: string, temperature: number) =>
    fetch(provider.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: m,
        temperature,
        max_tokens: MAX_OUTPUT_TOKENS,
        ...(m.includes("gpt-oss") ? { reasoning_effort: "low" } : {}),
        tools: tools(scenarioIds, scales),
        tool_choice: "auto",
        messages,
      }),
      signal: AbortSignal.timeout(LLM_TIMEOUT_MS),
    });

  let model = resolvedModel[providerName] ?? configuredModel;
  let llm: Response;
  let errCode = "";
  try {
    llm = await callLlm(model, 0.3);
    if (!llm.ok && llm.status !== 429) errCode = await errorCode(llm);

    // Model bu hesapta yoksa: hesabın model listesinden tercih sırasındaki ilk uygun modele geç
    if (errCode === "model_not_found" || llm.status === 404) {
      const available = await listModels(provider.url, apiKey);
      const next = [configuredModel, ...provider.fallbackModels].find((id) => id !== model && available.includes(id));
      if (!next) {
        const list = available.filter((id) => !/whisper|tts|guard/i.test(id)).slice(0, 8).join(", ");
        return error(`Model "${model}" bulunamadı ve uygun yedek yok. Kullanılabilir modeller: ${list || "liste alınamadı"}. GROQ_MODEL ile seçilebilir.`, 502);
      }
      model = next;
      resolvedModel[providerName] = next; // sonraki isteklerde doğrudan bu kullanılır
      llm = await callLlm(model, 0.3);
      errCode = llm.ok || llm.status === 429 ? "" : await errorCode(llm);
    }

    // Model araç çağrısını bozuk üretirse Groq 400 "tool_use_failed" döner: bir kez daha, kararlı ayarla dene
    if (errCode === "tool_use_failed") {
      llm = await callLlm(model, 0);
      errCode = llm.ok || llm.status === 429 ? "" : await errorCode(llm);
    }

    // Ücretsiz katmanın sınırları model başınadır (gpt-oss-120b: günde 100 istek, dakikada 8000 token; Unity'den gelen
    // bir istek ~4500 token). Ana model 429 verirse aynı soru bir kez, kendi kotası olan küçük gpt-oss modeline sorulur.
    // Kalıcı seçilmez: sınır açılınca sonraki istek yine ana modelle gider.
    if (llm.status === 429) {
      const list: readonly string[] = provider.fallbackModels;
      const backup = list[list.indexOf(model) + 1];
      if (list.includes(model) && backup?.includes("gpt-oss")) {
        model = backup;
        llm = await callLlm(model, 0.3);
        errCode = llm.ok || llm.status === 429 ? "" : await errorCode(llm);
      }
    }
  } catch {
    return error("Yapay zekâ servisine ulaşılamadı. Lütfen tekrar deneyin.", 502);
  }

  if (llm.status === 429)
    return error("Ücretsiz kullanım sınırına ulaşıldı. Lütfen biraz sonra tekrar deneyin.", 429);
  if (!llm.ok) {
    // Hata türü (anahtar ya da istem değil) kullanıcıya da gösterilir; teşhisi kolaylaştırır
    return error(`Yapay zekâ servisi hata verdi (HTTP ${llm.status}${errCode ? `, ${errCode}` : ""}). Lütfen tekrar deneyin.`, 502);
  }

  const data = (await llm.json()) as LlmResponse;
  const message = data.choices?.[0]?.message;
  const actions = (message?.tool_calls ?? []).flatMap((c) => toActions(c.function?.name ?? "", c.function?.arguments, scenarioIds, scales));
  const content = turkceDuzelt(plainText(message?.content ?? ""));
  // Model komutla birlikte yalnızca "." gibi bir şey yazabiliyor: harf ya da rakam yoksa boş sayılır
  const reply = /[\p{L}\d]/u.test(content)
    ? content
    : actions.length > 0
      ? describe(actions, parsed.context)
      : "Bunu anlayamadım, başka şekilde sorar mısın?";

  const body: ChatResponse = { reply, actions, model };
  return json(body);
}

// Sunucu örneği boyunca, model bulunamadığında seçilen yedek model hatırlanır
const resolvedModel: Partial<Record<keyof typeof PROVIDERS, string>> = {};

// Testler için
export function _resetResolvedModel(): void {
  for (const k of Object.keys(resolvedModel)) delete resolvedModel[k as keyof typeof PROVIDERS];
}

// Hesabın erişebildiği model kimlikleri (OpenAI uyumlu GET /models)
async function listModels(chatUrl: string, apiKey: string): Promise<string[]> {
  try {
    const res = await fetch(chatUrl.replace(/\/chat\/completions$/, "/models"), {
      headers: { authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(LLM_TIMEOUT_MS),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as { data?: { id?: unknown }[] };
    return (data.data ?? []).map((m) => m.id).filter((id): id is string => typeof id === "string");
  } catch {
    return [];
  }
}
