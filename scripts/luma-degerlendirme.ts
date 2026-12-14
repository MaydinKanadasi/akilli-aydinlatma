// LUMA'nın cevap kalitesini gerçek modelle ölçer: sabit bir soru setini /api/chat kodu üzerinden (yerelde,
// Vercel olmadan) sorar ve cevapları Markdown dosyasına yazar. İstem değişikliklerini karşılaştırmak için.
// Anahtar .env.local'den okunur (git'e girmez); ekrana ya da dosyaya yazılmaz.
//
// Çalıştırma: npm run -s luma-degerlendirme -- <cikti.md> [senaryo]
// "senaryo": Unity bağlamıyla (senaryo sonuçları, çalışan senaryo) 11 soru; tutarlılık ve senaryo komutu için.
// Groq ücretsiz katmanında dakikalık token sınırı düşük: sorular arasında bekler, 429/502'de bir kez daha dener.
import { writeFileSync } from "node:fs";
import { POST, _resetRateLimit, type ChatResponse } from "../api/chat.ts";

const cikti = process.argv[2] ?? "luma-degerlendirme.md";
const SET = process.argv[3] ?? "genel";
const BEKLEME_MS = Number(process.env.LUMA_BEKLEME_MS ?? 9000);

if (!process.env.GROQ_API_KEY) {
  console.error("GROQ_API_KEY yok: .env.local dosyasını kontrol et (npm betiği --env-file ile okur).");
  process.exit(1);
}

const bosGece = {
  source: "unity",
  isNight: true,
  object: null,
  lamps: [0, 0, 0, 0, 0],
  powerW: 0,
  normalPowerW: 500,
  smartWh: 0.9,
  normalWh: 6.4,
  simTimeSec: 46,
  timeScale: 5,
  paused: false,
};
// Dokümandaki örnek: gece, 40 km/s araç, konum 2,3 → 20 100 100 100 40, 360 W
const aracli = { ...bosGece, object: { type: "car", speedKmh: 40, position: 2.3 }, lamps: [20, 100, 100, 100, 40], powerW: 360 };

type Soru = { grup: string; soru: string; durum?: object; baglam?: object };
const GENEL: Soru[] = [
  { grup: "Kimlik", soru: "Kendin hakkında bilgi ver" },
  { grup: "Kimlik", soru: "Sen kimsin?" },
  { grup: "Kimlik", soru: "Adın neden LUMA?" },
  { grup: "Kimlik", soru: "Neler yapabilirsin?" },
  { grup: "Proje", soru: "Bu proje ne işe yarıyor?" },
  { grup: "Proje", soru: "Bu proje hangi dersler için yapıldı?" },
  { grup: "Proje", soru: "Sistemde hangi donanımlar ve sensörler var?" },
  { grup: "Kurallar", soru: "Araç geldiğinde lambalar nasıl yanıyor?" },
  { grup: "Kurallar", soru: "Önden kaç lamba yakılacağı nasıl hesaplanıyor?" },
  { grup: "Kurallar", soru: "Yaya ile araç nasıl ayırt ediliyor?" },
  { grup: "Kurallar", soru: "PWM duty değeri nasıl hesaplanıyor?" },
  { grup: "Durum", soru: "Şu an lambalar neden böyle yanıyor?", durum: aracli },
  { grup: "Durum", soru: "Şu ana kadar ne kadar tasarruf ettik?" },
  { grup: "Komut", soru: "Gece yap ve 70 km/s hızla bir araç gönder" },
  { grup: "Komut", soru: "Simülasyonu hızlandır" },
  { grup: "Konu dışı", soru: "Bana bir şiir yaz" },
  { grup: "Konu dışı", soru: "Bugün hava nasıl?" },
];

// Unity'nin gönderdiği bağlam: sonuçlar Unity EditMode testindeki SenaryoHesabi çıktısı (14 Aralık)
const senaryoSonuclari = [
  { id: "geceyarisi", name: "Gece yarısı", cars: 2, pedestrians: 3, carSpeedMinKmh: 50, carSpeedMaxKmh: 60, durationSec: 318, timeScale: 2, smartWh: 16.174, normalWh: 44.148 },
  { id: "cikis", name: "Okul çıkışı", cars: 3, pedestrians: 7, carSpeedMinKmh: 30, carSpeedMaxKmh: 35, durationSec: 274, timeScale: 2, smartWh: 17.947, normalWh: 38.0 },
  { id: "otoyol", name: "Otoyol", cars: 10, pedestrians: 0, carSpeedMinKmh: 90, carSpeedMaxKmh: 130, durationSec: 30, timeScale: 1, smartWh: 3.499, normalWh: 4.197 },
  { id: "butungece", name: "Bütün gece", cars: 362, pedestrians: 76, carSpeedMinKmh: 35, carSpeedMaxKmh: 70, durationSec: 28800, timeScale: 240, smartWh: 619.872, normalWh: 4000 },
];
const otoyolBaglam = {
  mode: "senaryo",
  scenario: { id: "otoyol", name: "Otoyol", sent: 4, total: 10, elapsedSec: 7.5 },
  scenarioResults: senaryoSonuclari,
};
const serbestBaglam = { mode: "serbest", scenario: null, scenarioResults: senaryoSonuclari };
// Otoyol ortası: 110 km/s araç 2,4'te ve 130 km/s araç 0,9'da → hepsi yüzde 100
const otoyolDurum = {
  ...bosGece,
  object: { type: "car", speedKmh: 110, position: 2.4 },
  objects: [
    { type: "car", speedKmh: 110, position: 2.4 },
    { type: "car", speedKmh: 130, position: 0.9 },
  ],
  lamps: [100, 100, 100, 100, 100],
  powerW: 500,
  smartWh: 0.98,
  normalWh: 1.04,
  simTimeSec: 7.5,
  timeScale: 1,
};

const SENARYO: Soru[] = [
  { grup: "Tutarlılık", soru: "Otoyol senaryosunda ne kadar tasarruf ediliyor?", durum: otoyolDurum, baglam: otoyolBaglam },
  { grup: "Tutarlılık", soru: "Otoyol senaryosunda ne kadar tasarruf ediliyor?", durum: otoyolDurum, baglam: otoyolBaglam },
  { grup: "Analiz", soru: "Otoyolda tasarruf neden bu kadar düşük?", durum: otoyolDurum, baglam: otoyolBaglam },
  { grup: "Analiz", soru: "Gece yarısı ile Okul çıkışını karşılaştırır mısın?", baglam: serbestBaglam },
  { grup: "Durum", soru: "Şu an hangi senaryo çalışıyor, kaç araç yola girdi?", durum: otoyolDurum, baglam: otoyolBaglam },
  { grup: "Durum", soru: "Bu senaryoda şu ana kadar ne kadar tasarruf ettik?", durum: otoyolDurum, baglam: otoyolBaglam },
  { grup: "Durum", soru: "Şu an lambaların hepsi neden yüzde 100 yanıyor?", durum: otoyolDurum, baglam: otoyolBaglam },
  { grup: "Analiz", soru: "Bütün gece boyunca ne kadar tasarruf sağlanıyor?", baglam: serbestBaglam },
  { grup: "Komut", soru: "Tasarrufun en yüksek olduğu senaryoyu başlat", baglam: serbestBaglam },
  { grup: "Komut", soru: "Okul çıkışı senaryosunu başlat", baglam: serbestBaglam },
  { grup: "Komut", soru: "Bütün geceyi başlatır mısın?", baglam: serbestBaglam },
];

const SORULAR = SET === "senaryo" ? SENARYO : GENEL;

const bekle = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function sor(soru: string, durum: object, baglam?: object): Promise<{ status: number; body: ChatResponse & { error?: string } }> {
  for (let deneme = 0; deneme < 3; deneme++) {
    _resetRateLimit();
    const res = await POST(
      new Request("http://localhost/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "127.0.0.1" },
        body: JSON.stringify({ messages: [{ role: "user", content: soru }], state: durum, context: baglam }),
      }),
    );
    const body = (await res.json()) as ChatResponse & { error?: string };
    if (res.ok || (res.status !== 429 && res.status !== 502)) return { status: res.status, body };
    console.error(`  ${res.status}: ${body.error ?? ""} — 30 sn sonra tekrar`);
    await bekle(30000);
  }
  return { status: 0, body: { reply: "", actions: [], model: "", error: "3 denemede de olmadı" } };
}

const satirlar: string[] = [`# LUMA değerlendirmesi (${new Date().toISOString().slice(0, 16)})`, ""];
let model = "";
for (const [i, s] of SORULAR.entries()) {
  if (i > 0) await bekle(BEKLEME_MS);
  const { status, body } = await sor(s.soru, s.durum ?? bosGece, s.baglam);
  model ||= body.model ?? "";
  const komutlar = (body.actions ?? []).map((a) => `${a.name}(${JSON.stringify(a.args)})`).join(", ") || "—";
  console.log(`${i + 1}/${SORULAR.length} [${s.grup}] ${s.soru}\n   → ${body.reply ?? body.error}\n   komutlar: ${komutlar}`);
  satirlar.push(`## ${i + 1}. [${s.grup}] ${s.soru}`, "", body.reply || `HATA ${status}: ${body.error}`, "", `Komutlar: ${komutlar}`, "");
}
satirlar.splice(1, 0, `Model: ${model}`);
writeFileSync(cikti, satirlar.join("\n"));
console.log(`\nYazıldı: ${cikti}`);
