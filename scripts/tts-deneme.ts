// /api/tts fonksiyonunu sahte bir ElevenLabs servisine karşı dener (gerçek anahtar ve ağ kullanılmaz).
// Çalıştırma: npm run -s tts-deneme
import assert from "node:assert/strict";
import { POST, _resetRateLimit, SAMPLE_RATE } from "../api/tts.ts";

let sonUrl = "";
let sonGovde: Record<string, unknown> | null = null;
let cevap: [number, BodyInit, string] = [200, new Uint8Array([1, 2, 3, 4]), "application/octet-stream"];

globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
  sonUrl = String(url);
  sonGovde = init?.body ? JSON.parse(String(init.body)) : null;
  return new Response(cevap[1], { status: cevap[0], headers: { "content-type": cevap[2] } });
}) as typeof fetch;

const istek = (body: unknown) =>
  new Request("http://localhost/api/tts", {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": "1.1.1.1" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

let gecen = 0;
async function deneme(ad: string, fn: () => Promise<void>) {
  _resetRateLimit();
  process.env.ELEVENLABS_API_KEY = "sahte-anahtar";
  process.env.ELEVENLABS_VOICE_ID = "ses123";
  delete process.env.ELEVENLABS_MODEL;
  cevap = [200, new Uint8Array([1, 2, 3, 4]), "application/octet-stream"];
  await fn();
  gecen++;
  console.log("✓", ad);
}

await deneme("Başarılı: PCM baytları ve örnekleme hızı başlığı", async () => {
  const res = await POST(istek({ text: "Merhaba, ben LUMA." }));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-sample-rate"), String(SAMPLE_RATE));
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()), new Uint8Array([1, 2, 3, 4]));
  assert.ok(sonUrl.includes("/v1/text-to-speech/ses123?output_format=pcm_22050"));
  assert.equal(sonGovde?.model_id, "eleven_flash_v2_5");
  assert.equal(sonGovde?.language_code, "tr");
});

await deneme("Anahtar yoksa 500", async () => {
  delete process.env.ELEVENLABS_API_KEY;
  assert.equal((await POST(istek({ text: "a" }))).status, 500);
});

await deneme("Boş ve çok uzun metin reddedilir", async () => {
  assert.equal((await POST(istek({ text: "  " }))).status, 400);
  assert.equal((await POST(istek({ text: "a".repeat(701) }))).status, 413);
  assert.equal((await POST(istek("json değil"))).status, 400);
});

await deneme("Anahtar reddi 502, kredi bitti 429 (Türkçe mesaj)", async () => {
  cevap = [401, JSON.stringify({ detail: { status: "invalid_api_key" } }), "application/json"];
  assert.equal((await POST(istek({ text: "Merhaba" }))).status, 502);
  cevap = [400, JSON.stringify({ detail: { status: "quota_exceeded" } }), "application/json"];
  const res = await POST(istek({ text: "Merhaba" }));
  assert.equal(res.status, 429);
  assert.match(((await res.json()) as { error: string }).error, /kredi/);
});

await deneme("IP başına dakikada 8 istek", async () => {
  for (let i = 0; i < 8; i++) assert.equal((await POST(istek({ text: "a" }))).status, 200);
  assert.equal((await POST(istek({ text: "a" }))).status, 429);
});

console.log(`\n${gecen} deneme geçti.`);
