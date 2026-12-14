// /api/chat fonksiyonunu sahte bir LLM servisine karşı dener (gerçek anahtar ve ağ kullanılmaz).
// Çalıştırma: npm run -s chat-deneme
import assert from "node:assert/strict";
import { POST, _resetRateLimit, _resetResolvedModel, plainText, turkceDuzelt, type ChatResponse } from "../api/chat.ts";

process.env.GROQ_API_KEY = "sahte-anahtar";
delete process.env.LLM_PROVIDER;

const state = {
  source: "mock",
  isNight: true,
  object: null,
  lamps: [0, 0, 0, 0, 0],
  powerW: 0,
  normalPowerW: 500,
  smartWh: 1.2,
  normalWh: 4.8,
  simTimeSec: 34.5,
  timeScale: 5,
  paused: false,
};

let lastLlmBody: Record<string, unknown> | null = null;
let llmReply: unknown = null;
let llmStatus = 200;
// Doluysa sıradaki cevaplar bu kuyruktan verilir: [durum, gövde]
let llmQueue: [number, unknown][] = [];
let llmCalls = 0;
let lastUrl = "";

globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
  llmCalls++;
  lastUrl = String(url);
  if (init?.body) lastLlmBody = JSON.parse(String(init.body));
  const [status, body] = llmQueue.shift() ?? [llmStatus, llmReply];
  return new Response(JSON.stringify(body), { status });
}) as typeof fetch;

function request(body: unknown, ip = "1.1.1.1"): Request {
  return new Request("http://localhost/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": ip },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

const ask = (content: string) => ({ messages: [{ role: "user", content }], state });

let passed = 0;
async function test(name: string, fn: () => Promise<void>) {
  _resetRateLimit();
  _resetResolvedModel();
  llmStatus = 200;
  llmQueue = [];
  llmCalls = 0;
  await fn();
  passed++;
  console.log("✓", name);
}

await test("İki araç çağrısı: gece + 70 km/s araç", async () => {
  llmReply = {
    choices: [
      {
        message: {
          content: null,
          tool_calls: [
            { function: { name: "simulasyonu_ayarla", arguments: '{"spawnSpeedKmh":70,"isNight":true}' } },
          ],
        },
      },
    ],
  };
  const res = await POST(request(ask("Gece yap ve 70 km/s hızla bir araç gönder")));
  assert.equal(res.status, 200);
  const body = (await res.json()) as ChatResponse;
  assert.deepEqual(body.actions, [
    { name: "set_night", args: { isNight: true } },
    { name: "spawn_object", args: { speedKmh: 70 } },
  ]);
  assert.equal(body.reply, "Geceye geçtim, saatte 70 kilometre hızla bir araç gönderdim.");
  // LLM'e araçlar, model ve güncel durum gitti mi?
  const sent = lastLlmBody as unknown as { model: string; tools: unknown[]; messages: { role: string; content: string }[] };
  assert.equal(sent.model, "llama-3.3-70b-versatile");
  assert.equal(sent.tools.length, 1);
  assert.equal(sent.messages[0].role, "system");
  assert.match(sent.messages[0].content, /"tasarrufYuzde":75/);
});

await test("Metin cevabı olduğu gibi döner", async () => {
  llmReply = { choices: [{ message: { content: "Şu ana kadar 3,6 Wh tasarruf ettik (%75)." } }] };
  const body = (await (await POST(request(ask("Ne kadar tasarruf ettik?")))).json()) as ChatResponse;
  assert.equal(body.reply, "Şu ana kadar 3,6 Wh tasarruf ettik (%75).");
  assert.deepEqual(body.actions, []);
});

await test("Tek çağrıdaki komutlar sabit sırayla çıkar, istenmeyen alanlar yok sayılır", async () => {
  llmReply = {
    choices: [
      {
        message: {
          tool_calls: [
            {
              function: {
                name: "simulasyonu_ayarla",
                arguments: '{"spawnSpeedKmh":5,"timeScale":1,"resetEnergy":false,"paused":false}',
              },
            },
          ],
        },
      },
    ],
  };
  const body = (await (await POST(request(ask("yaya gönder, 1x yap, devam et")))).json()) as ChatResponse;
  assert.deepEqual(body.actions, [
    { name: "set_paused", args: { paused: false } },
    { name: "set_time_scale", args: { scale: 1 } },
    { name: "spawn_object", args: { speedKmh: 5 } },
  ]);
});

await test("Geçersiz araç argümanları atılır, hız sınırlanır", async () => {
  llmReply = {
    choices: [
      {
        message: {
          tool_calls: [
            { function: { name: "set_time_scale", arguments: '{"scale":3}' } },
            { function: { name: "rm_rf", arguments: "{}" } },
            { function: { name: "spawn_object", arguments: '{"speedKmh":999}' } },
            { function: { name: "set_night", arguments: "bozuk json" } },
          ],
        },
      },
    ],
  };
  const body = (await (await POST(request(ask("karışık")))).json()) as ChatResponse;
  assert.deepEqual(body.actions, [{ name: "spawn_object", args: { speedKmh: 150 } }]);
});

await test("Geçersiz istekler 400", async () => {
  assert.equal((await POST(request("{bozuk"))).status, 400);
  assert.equal((await POST(request({ messages: [], state }))).status, 400);
  assert.equal((await POST(request({ messages: [{ role: "system", content: "x" }], state }))).status, 400);
  assert.equal((await POST(request(ask("x".repeat(501))))).status, 400);
  assert.equal((await POST(request({ messages: [{ role: "user", content: "selam" }] }))).status, 400);
});

await test("IP başına dakikada 10 istek sınırı", async () => {
  llmReply = { choices: [{ message: { content: "tamam" } }] };
  for (let i = 0; i < 10; i++) assert.equal((await POST(request(ask("selam"), "2.2.2.2"))).status, 200);
  assert.equal((await POST(request(ask("selam"), "2.2.2.2"))).status, 429);
  assert.equal((await POST(request(ask("selam"), "3.3.3.3"))).status, 200);
});

await test("Servis 429 verirse anlaşılır hata", async () => {
  llmStatus = 429;
  llmReply = { error: "rate limit" };
  const res = await POST(request(ask("selam")));
  assert.equal(res.status, 429);
  assert.match(((await res.json()) as { error: string }).error, /Ücretsiz kullanım sınırı/);
});

await test("tool_use_failed gelirse bir kez yeniden dener (temperature 0)", async () => {
  const failed = { error: { message: "Failed to call a function", type: "invalid_request_error", code: "tool_use_failed" } };
  llmQueue = [
    [400, failed],
    [200, { choices: [{ message: { tool_calls: [{ function: { name: "set_night", arguments: '{"isNight":false}' } }] } }] }],
  ];
  const res = await POST(request(ask("gündüze geç")));
  assert.equal(res.status, 200);
  assert.equal(llmCalls, 2);
  assert.equal((lastLlmBody as unknown as { temperature: number }).temperature, 0);
  assert.deepEqual(((await res.json()) as ChatResponse).actions, [{ name: "set_night", args: { isNight: false } }]);
});

await test("Diğer hatalarda HTTP kodu ve hata kodu mesajda, yeniden deneme yok", async () => {
  llmQueue = [[401, { error: { message: "Invalid API Key", type: "invalid_request_error", code: "invalid_api_key" } }]];
  const res = await POST(request(ask("selam")));
  assert.equal(res.status, 502);
  assert.equal(llmCalls, 1);
  assert.match(((await res.json()) as { error: string }).error, /HTTP 401, invalid_api_key/);
});

await test("model_not_found: hesabın model listesinden yedeğe geçer ve hatırlar", async () => {
  const ok = { choices: [{ message: { content: "tamam" } }] };
  llmQueue = [
    [404, { error: { message: "model not found", type: "invalid_request_error", code: "model_not_found" } }],
    [200, { data: [{ id: "whisper-large-v3" }, { id: "openai/gpt-oss-20b" }, { id: "openai/gpt-oss-120b" }] }],
    [200, ok],
  ];
  const res = await POST(request(ask("selam")));
  assert.equal(res.status, 200);
  assert.equal(llmCalls, 3);
  assert.equal(((await res.json()) as ChatResponse).model, "openai/gpt-oss-120b");
  assert.equal((lastLlmBody as unknown as { model: string }).model, "openai/gpt-oss-120b");
  // Sonraki istek doğrudan yedek modelle gider
  llmQueue = [[200, ok]];
  await POST(request(ask("selam")));
  assert.equal(llmCalls, 4);
  assert.equal((lastLlmBody as unknown as { model: string }).model, "openai/gpt-oss-120b");
});

await test("model_not_found ve uygun yedek yoksa kullanılabilir modeller listelenir", async () => {
  llmQueue = [
    [404, { error: { code: "model_not_found" } }],
    [200, { data: [{ id: "whisper-large-v3" }, { id: "yeni-model-x" }] }],
  ];
  const res = await POST(request(ask("selam")));
  assert.equal(res.status, 502);
  assert.match(lastUrl, /\/openai\/v1\/models$/);
  const msg = ((await res.json()) as { error: string }).error;
  assert.match(msg, /yeni-model-x/);
  assert.doesNotMatch(msg, /whisper/);
});

await test("Markdown işaretleri cevaptan temizlenir", async () => {
  assert.equal(plainText("Şu ana kadar **68,06 Wh** tasarruf ettik!"), "Şu ana kadar 68,06 Wh tasarruf ettik!");
  assert.equal(plainText("## Özet\n*önemli* ve __kalın__"), "Özet\nönemli ve kalın");
  assert.equal(plainText("2 * 3 = 6"), "2 * 3 = 6");
  llmReply = { choices: [{ message: { content: "**%99,1** tasarruf" } }] };
  const body = (await (await POST(request(ask("tasarruf?")))).json()) as ChatResponse;
  assert.equal(body.reply, "%99,1 tasarruf");
});

// Unity bağlamı: senaryo sonuçları istemde, startScenario aracı ve start_scenario komutu (Bütün gece başlatılamaz)
const unityContext = {
  mode: "senaryo",
  scenario: { id: "otoyol", name: "Otoyol", sent: 3, total: 10, elapsedSec: 12.5 },
  scenarioResults: [
    { id: "geceyarisi", name: "Gece yarısı", cars: 2, pedestrians: 3, carSpeedMinKmh: 40, carSpeedMaxKmh: 60, durationSec: 318, timeScale: 2, smartWh: 16.174, normalWh: 44.148 },
    { id: "otoyol", name: "Otoyol", cars: 10, pedestrians: 0, carSpeedMinKmh: 90, carSpeedMaxKmh: 130, durationSec: 30, timeScale: 1, smartWh: 3.499, normalWh: 4.197 },
    { id: "butungece", name: "Bütün gece", cars: 362, pedestrians: 76, carSpeedMinKmh: 35, carSpeedMaxKmh: 70, durationSec: 28800, timeScale: 240, smartWh: 619.872, normalWh: 4000 },
    { id: "Kötü Kimlik", name: "x", cars: 1, pedestrians: 0, carSpeedMinKmh: 1, carSpeedMaxKmh: 1, durationSec: 1, timeScale: 1, smartWh: 1, normalWh: 2 },
  ],
};

await test("Unity bağlamı: senaryo sonuçları istemde, senaryo komutu sırayla ilk", async () => {
  llmReply = {
    choices: [
      {
        message: {
          content: "Tasarrufun en düşük olduğu Otoyol senaryosunu başlattım.",
          tool_calls: [
            { function: { name: "simulasyonu_ayarla", arguments: '{"isNight":true,"startScenario":"otoyol"}' } },
          ],
        },
      },
    ],
  };
  const body = (await (
    await POST(request({ ...ask("Tasarrufun en düşük olduğu senaryoyu göster"), context: unityContext }))
  ).json()) as ChatResponse;
  assert.deepEqual(body.actions, [
    { name: "start_scenario", args: { id: "otoyol" } },
    { name: "set_night", args: { isNight: true } },
  ]);
  const sent = lastLlmBody as unknown as {
    tools: { function: { parameters: { properties: Record<string, { enum?: string[] }> } } }[];
    messages: { content: string }[];
  };
  assert.deepEqual(sent.tools[0].function.parameters.properties.startScenario.enum, ["geceyarisi", "otoyol"]);
  const sys = sent.messages[0].content;
  assert.match(sys, /SENARYOLAR \(Unity\)/);
  assert.match(sys, /"kimlik":"otoyol","ad":"Otoyol","komutlaBaslatilabilir":true,"aracSayisi":10/);
  assert.match(sys, /"tasarrufYuzde":16\.6/); // sunucu hesaplar: (4,197 − 3,499) / 4,197
  assert.match(sys, /"tasarrufYuzde":84\.5/);
  assert.match(sys, /"calisanSenaryo":\{"kimlik":"otoyol"/);
  assert.doesNotMatch(sys, /Kötü Kimlik/, "geçersiz kimlik atılır");
});

await test("Komutla gelen \".\" cevabı yerine senaryo ve referans tasarrufu söylenir", async () => {
  llmReply = {
    choices: [{ message: { content: ".", tool_calls: [{ function: { name: "simulasyonu_ayarla", arguments: '{"startScenario":"geceyarisi"}' } }] } }],
  };
  const body = (await (await POST(request({ ...ask("En çok tasarruf eden senaryoyu başlat"), context: unityContext }))).json()) as ChatResponse;
  assert.equal(body.reply, "Gece yarısı senaryosunu başlattım; bu senaryoda akıllı sistem yüzde 63,4 tasarruf ediyor.");
  const sys = (lastLlmBody as unknown as { messages: { content: string }[] }).messages[0].content;
  assert.match(sys, /"aracBasinaOndenYuzde100Lamba":\[3,4\]/); // 90 km/s → 3, 130 km/s → 4
});

await test("Bağlam yoksa (web) senaryo aracı yok; bilinmeyen ya da Bütün gece kimliği uygulanmaz", async () => {
  llmReply = {
    choices: [{ message: { content: "Tamam.", tool_calls: [{ function: { name: "simulasyonu_ayarla", arguments: '{"startScenario":"otoyol"}' } }] } }],
  };
  let body = (await (await POST(request(ask("Otoyolu başlat")))).json()) as ChatResponse;
  assert.deepEqual(body.actions, []);
  const sent = lastLlmBody as unknown as { tools: { function: { parameters: { properties: object } } }[]; messages: { content: string }[] };
  assert.equal("startScenario" in sent.tools[0].function.parameters.properties, false);
  assert.doesNotMatch(sent.messages[0].content, /SENARYOLAR/);

  llmReply = {
    choices: [{ message: { content: "Tamam.", tool_calls: [{ function: { name: "simulasyonu_ayarla", arguments: '{"startScenario":"butungece"}' } }] } }],
  };
  body = (await (await POST(request({ ...ask("Bütün geceyi başlat"), context: unityContext }))).json()) as ChatResponse;
  assert.deepEqual(body.actions, []);
});

await test("Türkçe ek hataları düzeltilir (gpt-oss: tasarrıfa, senaryısı, senaryalar)", async () => {
  const ornekler: [string, string][] = [
    ["yüzde 16,6 tasarrıfa eşdeğerdir.", "yüzde 16,6 tasarrufa eşdeğerdir."],
    ["Tasarrıfın nedeni", "Tasarrufun nedeni"],
    ["tasarrıfı, tasarrıfından", "tasarrufu, tasarrufundan"],
    ["“Bütün gece” senaryısı başlatılamaz", "“Bütün gece” senaryosu başlatılamaz"],
    ["senaryalar ve senaryanın, senaryada", "senaryolar ve senaryonun, senaryoda"],
    ["tasarruf ve senaryosu doğru kalır; ayrıca", "tasarruf ve senaryosu doğru kalır; ayrıca"],
  ];
  for (const [girdi, beklenen] of ornekler) assert.equal(turkceDuzelt(girdi), beklenen);
  llmReply = { choices: [{ message: { content: "Otoyol senaryısında yüzde 16,6 tasarrıfa eşdeğerdir." } }] };
  const body = (await (await POST(request(ask("tasarruf?")))).json()) as ChatResponse;
  assert.equal(body.reply, "Otoyol senaryosunda yüzde 16,6 tasarrufa eşdeğerdir.");
});

await test("2x zaman çarpanı yalnızca Unity bağlamında; istemde grafik bölümü", async () => {
  const cagri = { choices: [{ message: { content: "Tamam.", tool_calls: [{ function: { name: "simulasyonu_ayarla", arguments: '{"timeScale":2}' } }] } }] };
  llmReply = cagri;
  let body = (await (await POST(request({ ...ask("2 kat hızlandır"), context: unityContext }))).json()) as ChatResponse;
  assert.deepEqual(body.actions, [{ name: "set_time_scale", args: { scale: 2 } }]);
  const sent = lastLlmBody as unknown as { tools: { function: { parameters: { properties: Record<string, { enum?: number[] }> } } }[]; messages: { content: string }[] };
  assert.deepEqual(sent.tools[0].function.parameters.properties.timeScale.enum, [1, 2, 5, 10]);
  assert.match(sent.messages[0].content, /UNITY SAHNESİ VE GRAFİK/);
  assert.match(sent.messages[0].content, /yalnızca 1, 2, 5, 10 olabilir/);
  llmReply = cagri;
  body = (await (await POST(request(ask("2 kat hızlandır")))).json()) as ChatResponse;
  assert.deepEqual(body.actions, [], "web'de 2x yok");
});

await test("Ana model sınıra takılırsa (429) küçük gpt-oss modeli cevaplar; ikisi de takılırsa 429", async () => {
  // Önce bu örnekte model gpt-oss-120b'ye çözülsün (varsayılan model hesapta yok)
  llmQueue = [
    [404, { error: { code: "model_not_found" } }],
    [200, { data: [{ id: "openai/gpt-oss-120b" }, { id: "openai/gpt-oss-20b" }] }],
    [429, { error: { code: "rate_limit_exceeded" } }],
    [200, { choices: [{ message: { content: "Yedek modelden cevap." } }] }],
  ];
  let res = await POST(request(ask("merhaba")));
  const body = (await res.json()) as ChatResponse;
  assert.equal(res.status, 200);
  assert.equal(body.reply, "Yedek modelden cevap.");
  assert.equal(body.model, "openai/gpt-oss-20b");
  assert.equal((lastLlmBody as { model: string }).model, "openai/gpt-oss-20b");

  // Sonraki istek yine ana modelle başlar; ikisi de 429 ise kullanıcıya 429
  llmQueue = [
    [429, { error: { code: "rate_limit_exceeded" } }],
    [429, { error: { code: "rate_limit_exceeded" } }],
  ];
  _resetRateLimit();
  llmCalls = 0;
  res = await POST(request(ask("merhaba")));
  assert.equal(res.status, 429);
  assert.equal(llmCalls, 2, "yalnızca bir yedek denemesi");
});

await test("Anahtar yoksa 500", async () => {
  const saved = process.env.GROQ_API_KEY;
  delete process.env.GROQ_API_KEY;
  assert.equal((await POST(request(ask("selam")))).status, 500);
  process.env.GROQ_API_KEY = saved;
});

console.log(`\n${passed} deneme geçti.`);
