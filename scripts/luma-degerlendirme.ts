// LUMA'nın cevap kalitesini gerçek modelle ölçer: sabit bir soru setini /api/chat kodu üzerinden (yerelde,
// Vercel olmadan) sorar ve cevapları Markdown dosyasına yazar. İstem değişikliklerini karşılaştırmak için.
// Anahtar .env.local'den okunur (git'e girmez); ekrana ya da dosyaya yazılmaz.
//
// Çalıştırma: npm run -s luma-degerlendirme -- <cikti.md>
// Groq ücretsiz katmanında dakikalık token sınırı düşük: sorular arasında bekler, 429/502'de bir kez daha dener.
import { writeFileSync } from "node:fs";
import { POST, _resetRateLimit, type ChatResponse } from "../api/chat.ts";

const cikti = process.argv[2] ?? "luma-degerlendirme.md";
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

const SORULAR: { grup: string; soru: string; durum?: typeof bosGece | typeof aracli }[] = [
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

const bekle = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function sor(soru: string, durum: object): Promise<{ status: number; body: ChatResponse & { error?: string } }> {
  for (let deneme = 0; deneme < 3; deneme++) {
    _resetRateLimit();
    const res = await POST(
      new Request("http://localhost/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "127.0.0.1" },
        body: JSON.stringify({ messages: [{ role: "user", content: soru }], state: durum }),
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
  const { status, body } = await sor(s.soru, s.durum ?? bosGece);
  model ||= body.model ?? "";
  const komutlar = (body.actions ?? []).map((a) => `${a.name}(${JSON.stringify(a.args)})`).join(", ") || "—";
  console.log(`${i + 1}/${SORULAR.length} [${s.grup}] ${s.soru}\n   → ${body.reply ?? body.error}\n   komutlar: ${komutlar}`);
  satirlar.push(`## ${i + 1}. [${s.grup}] ${s.soru}`, "", body.reply || `HATA ${status}: ${body.error}`, "", `Komutlar: ${komutlar}`, "");
}
satirlar.splice(1, 0, `Model: ${model}`);
writeFileSync(cikti, satirlar.join("\n"));
console.log(`\nYazıldı: ${cikti}`);
