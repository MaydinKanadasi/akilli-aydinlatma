// LUMA'nın sesi: metni ElevenLabs ile konuşmaya çevirir (Unity istemcisi kullanır; web arayüzü kullanmaz).
// İstek:  POST /api/tts  { text }
// Cevap:  ham ses (16 bit, tek kanal, little-endian PCM), başlıkta x-sample-rate; hata durumunda { error } (Türkçe).
// API anahtarı yalnızca ortam değişkeninde (ELEVENLABS_API_KEY, Vercel'de Secret); repo açık olduğu için koda yazılmaz.
// Ücretsiz plan: ayda 10.000 kredi, ticari olmayan kullanım ve ElevenLabs'e atıf (Unity'de Hakkında ekranında).
// Ses kimliği ve model ortam değişkeniyle değiştirilebilir (ELEVENLABS_VOICE_ID, ELEVENLABS_MODEL).

const MAX_BODY_BYTES = 4_000;
const MAX_TEXT_CHARS = 700; // LUMA'nın cevabı en fazla ~5 cümle
const RATE_PER_IP_PER_MIN = 8;
const RATE_GLOBAL_PER_MIN = 20;
const TTS_TIMEOUT_MS = 20_000;

// PCM: Unity'de kod çözücü gerekmeden AudioClip'e çevrilir (MP3 masaüstü derlemesinde sorun çıkarabiliyor)
export const SAMPLE_RATE = 22050;
const OUTPUT_FORMAT = `pcm_${SAMPLE_RATE}`;
// Flash v2.5: Türkçe destekler, düşük gecikme, karakter başına yarım kredi
const DEFAULT_MODEL = "eleven_flash_v2_5";
// Seçilen ses: Alice (net, eğitmen; kullanıcı 6 Aralık'ta dört örnek arasından seçti). Kimlik gizli değildir;
// ELEVENLABS_VOICE_ID ile değiştirilebilir. Kütüphanedeki "professional" sesler (ör. Türkçe Ayça) ücretsiz planda
// API'den kullanılamıyor (402 payment_required); premade sesler çok dilli modelle Türkçe konuşur.
export const DEFAULT_VOICE_ID = "Xb7hH8MSUJpSbSDYk0k2";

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
  return false;
}

// Testler için
export function _resetRateLimit(): void {
  hitsByIp.clear();
  globalHits = [];
}

function error(message: string, status: number): Response {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

// ElevenLabs hata gövdesi: { detail: { status, message } } ya da { detail: "..." }
async function elevenError(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { detail?: { status?: string; message?: string } | string };
    if (typeof body.detail === "string") return body.detail.slice(0, 120);
    return body.detail?.status ?? body.detail?.message?.slice(0, 120) ?? "";
  } catch {
    return "";
  }
}

export async function POST(request: Request): Promise<Response> {
  const apiKey = process.env.ELEVENLABS_API_KEY;
  if (!apiKey) return error("Ses servisi yapılandırılmamış (ELEVENLABS_API_KEY yok).", 500);
  const voiceId = process.env.ELEVENLABS_VOICE_ID || DEFAULT_VOICE_ID;
  if (!voiceId) return error("Ses seçilmemiş (ELEVENLABS_VOICE_ID yok).", 500);
  const model = process.env.ELEVENLABS_MODEL || DEFAULT_MODEL;

  const ip = (request.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || "bilinmiyor";
  if (rateLimited(ip, Date.now())) return error("Çok fazla ses isteği. Lütfen biraz sonra tekrar deneyin.", 429);

  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return error("İstek çok büyük.", 413);
  let text: unknown;
  try {
    text = (JSON.parse(raw) as { text?: unknown }).text;
  } catch {
    return error("İstek JSON değil.", 400);
  }
  if (typeof text !== "string" || text.trim() === "") return error("Metin yok.", 400);
  if (text.length > MAX_TEXT_CHARS) return error(`Metin en fazla ${MAX_TEXT_CHARS} karakter olabilir.`, 413);

  let res: Response;
  try {
    res = await fetch(
      `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=${OUTPUT_FORMAT}`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "xi-api-key": apiKey },
        body: JSON.stringify({
          text: text.trim(),
          model_id: model,
          language_code: "tr",
          voice_settings: { stability: 0.5, similarity_boost: 0.75 },
        }),
        signal: AbortSignal.timeout(TTS_TIMEOUT_MS),
      },
    );
  } catch {
    return error("Ses servisine ulaşılamadı.", 502);
  }

  if (!res.ok) {
    const code = await elevenError(res);
    if (res.status === 401) return error(`Ses servisi anahtarı reddetti (${code || "401"}).`, 502);
    if (code === "quota_exceeded") return error("Bu ayın ses kredisi bitti.", 429);
    if (res.status === 429) return error("Ses servisi şu an yoğun. Lütfen biraz sonra tekrar deneyin.", 429);
    return error(`Ses servisi hata verdi (HTTP ${res.status}${code ? `, ${code}` : ""}).`, 502);
  }

  const audio = await res.arrayBuffer();
  return new Response(audio, {
    status: 200,
    headers: {
      "content-type": "application/octet-stream",
      "x-sample-rate": String(SAMPLE_RATE),
      "cache-control": "no-store",
    },
  });
}
