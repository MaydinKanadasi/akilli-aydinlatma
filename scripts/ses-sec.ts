// LUMA'nın sesini seçmek için: hesabın seslerini listeler ve seçilen seslerle örnek WAV dosyaları üretir.
// Anahtar .env.local'den okunur (git'e girmez); ekrana ya da dosyaya yazılmaz.
//   npm run -s ses-sec -- listele
//   npm run -s ses-sec -- ornek <cikti-klasoru> <sesKimligi> [<sesKimligi> ...]
// Her örnek ~170 karakter (Flash modelinde ~85 kredi).
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { POST, SAMPLE_RATE } from "../api/tts.ts";

const ORNEK =
  "Merhaba, ben LUMA. Akıllı sokak aydınlatması simülasyonuna hoş geldiniz. " +
  "Saatte yetmiş kilometre hızla bir araç gönderdim; önündeki iki lamba yüzde yüz yanıyor.";

const anahtar = process.env.ELEVENLABS_API_KEY;
if (!anahtar) {
  console.error("ELEVENLABS_API_KEY yok: .env.local dosyasını kontrol et.");
  process.exit(1);
}

const [komut, ...arg] = process.argv.slice(2);

if (komut === "listele") {
  const res = await fetch("https://api.elevenlabs.io/v1/voices", { headers: { "xi-api-key": anahtar } });
  if (!res.ok) {
    console.error(`Sesler alınamadı (HTTP ${res.status}): ${(await res.text()).slice(0, 200)}`);
    process.exit(1);
  }
  const { voices } = (await res.json()) as {
    voices: { voice_id: string; name: string; category?: string; labels?: Record<string, string> }[];
  };
  for (const v of voices) {
    const l = v.labels ?? {};
    console.log(`${v.voice_id}  ${v.name}  [${v.category ?? ""}] ${[l.gender, l.age, l.accent, l.use_case, l.descriptive ?? l.description].filter(Boolean).join(", ")}`);
  }
} else if (komut === "ornek") {
  const [klasor, ...sesler] = arg;
  mkdirSync(klasor, { recursive: true });
  for (const ses of sesler) {
    process.env.ELEVENLABS_VOICE_ID = ses;
    const res = await POST(
      new Request("http://localhost/api/tts", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "127.0.0.1" },
        body: JSON.stringify({ text: ORNEK }),
      }),
    );
    if (!res.ok) {
      console.error(`${ses}: ${((await res.json()) as { error: string }).error}`);
      continue;
    }
    const pcm = Buffer.from(await res.arrayBuffer());
    // 16 bit tek kanal PCM → WAV (dinlemek için)
    const wav = Buffer.alloc(44);
    wav.write("RIFF", 0);
    wav.writeUInt32LE(36 + pcm.length, 4);
    wav.write("WAVEfmt ", 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(SAMPLE_RATE, 24);
    wav.writeUInt32LE(SAMPLE_RATE * 2, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write("data", 36);
    wav.writeUInt32LE(pcm.length, 40);
    const dosya = join(klasor, `luma_${ses}.wav`);
    writeFileSync(dosya, Buffer.concat([wav, pcm]));
    console.log(`${ses}: ${dosya} (${(pcm.length / 2 / SAMPLE_RATE).toFixed(1)} sn)`);
  }
} else {
  console.error("Kullanım: ses-sec listele | ses-sec ornek <klasor> <sesKimligi>...");
  process.exit(1);
}
