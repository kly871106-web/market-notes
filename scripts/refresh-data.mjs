import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outputDir = resolve(root, "public/data/snapshots");
const apiOrigin = (process.env.MARKET_DATA_ORIGIN || "https://market-notes-c2605.sugarytulip8192.chatgpt.site").replace(/\/$/, "");
const headers = { "user-agent": "MarketNotesSnapshot/1.0 (+public market dashboard)" };

await mkdir(outputDir, { recursive: true });

async function readPrevious(name) {
  try { return JSON.parse(await readFile(resolve(outputDir, `${name}.json`), "utf8")); }
  catch { return null; }
}

async function fetchJson(path) {
  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetch(new URL(path, `${apiOrigin}/`), { headers, signal: AbortSignal.timeout(20000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.json();
    } catch (error) {
      lastError = error;
      if (attempt < 2) await new Promise((resolveDelay) => setTimeout(resolveDelay, 1200 * (attempt + 1)));
    }
  }
  throw lastError || new Error("fetch failed");
}

function translateResearchTitles(payload) {
  if (!Array.isArray(payload?.items)) return payload;
  const translations = [
    [/^Research Consumers Write a New Prescription for Healthcare\b/i, "消费者正在重新定义医疗保健：美国人更主动参与医疗选择并承担费用"],
    [/^Outlooks?\s+US Stocks Are Predicted to Extend Their Historic Rally as Gains Moderate\b/i, "市场展望：美股历史性涨势预计延续，但上涨速度趋于温和"],
    [/Talks at GS.*Jimmy Pitaro.*New Playbook for Sports Fans/i, "高盛对话：ESPN负责人吉米·皮塔罗谈体育迷体验新玩法"],
    [/^Europe, Middle East, and Africa$/i, "欧洲、中东和非洲"],
    [/^Investment Banking\s*&\s*Global Capital Markets$/i, "投资银行与全球资本市场"],
    [/What.s Driving Healthcare Growth/i, "什么因素正在推动医疗健康行业增长？"],
    [/^Products\s*&\s*Solutions$/i, "产品与解决方案"],
    [/^All Investment Management$/i, "全部投资管理服务"],
    [/^Global Investment Research$/i, "全球投资研究"],
    [/^Artificial Intelligence$/i, "人工智能"],
    [/^Alternative and Private Markets$/i, "另类投资与私募市场"],
    [/^Skip to main content$/i, "跳转至正文"],
    [/^Global Corporate Banking$/i, "全球企业银行业务"],
    [/^Financial Sponsors$/i, "财务投资机构"],
    [/^Investment Banking$/i, "投资银行业务"],
  ];
  return {
    ...payload,
    items: payload.items.map((item) => {
      const title = String(item.title || "").replace(/\s+/g, " ").trim();
      const translated = translations.find(([pattern]) => pattern.test(title));
      return translated ? { ...item, title: translated[1] } : item;
    }),
  };
}

async function update(name, path, fallback = {}) {
  try {
    const fetched = await fetchJson(path);
    const payload = name === "research" ? translateResearchTitles(fetched) : fetched;
    await writeFile(resolve(outputDir, `${name}.json`), `${JSON.stringify(payload, null, 2)}\n`);
    console.log(`${name}: refreshed`);
    return payload;
  } catch (error) {
    const previous = await readPrevious(name);
    if (previous) {
      console.warn(`${name}: keeping previous snapshot (${error.message})`);
      return previous;
    }
    const payload = { ...fallback, fetchedAt: null, stale: true, error: "公开数据源暂时无法读取" };
    await writeFile(resolve(outputDir, `${name}.json`), `${JSON.stringify(payload, null, 2)}\n`);
    console.warn(`${name}: wrote empty fallback (${error.message})`);
    return payload;
  }
}

const jobs = [
  ["news", "/api/news?batch=0", { items: [], sources: [] }],
  ["research", "/api/research", { items: [], sources: [] }],
  ["world-signals", "/api/world-signals", { items: [], sources: [] }],
  ["us-quotes", "/api/us/quotes?codes=usNDX,usINX,usDJI", { items: [] }],
  ["a-stock-quotes", "/api/a-stock/quotes?codes=sh000001,sh000300,sz399001,sz399006", { items: [] }],
  ["industry-trends", "/api/a-stock/industry-trends", { rows: [] }],
  ["turnover-top", "/api/a-stock/turnover-top", { items: [] }],
  ["verification-results", "/api/verification-results", { items: [] }],
];
const data = Object.fromEntries(await Promise.all(jobs.map(async ([name, path, fallback]) => [name, await update(name, path, fallback)])));

// Keep the curated five global-event themes focused. Each scheduled snapshot
// attaches only closely matching headlines from the latest six-hour window;
// never rewrite the editorial analysis from a single-source headline.
const now = new Date();
const eventUpdatesPath = resolve(root, "public/data/world-event-updates.json");
const topics = {
    hormuz: /伊朗|霍尔木兹|海峡|油轮|触雷|原油供应|OPEC|中东冲突|美军.*西亚/i,
    fed: /美联储|FOMC|联邦基金|美国.{0,8}(加息|降息)|加息.{0,8}概率|降息.{0,8}概率|点阵图|鲍威尔|核心PCE/i,
    "ust-yields": /美债|美国国债|国债收益率|10年期美债|30年期美债|美债收益率曲线|美债拍卖|美国债券市场/i,
    ainarrative: /纳指|纳斯达克|半导体|芯片|英伟达|AI.*(投资|资本开支|算力)|SOXX/i,
    xitrump: /301关税|301调查|USTR|中美经贸|中美贸易谈判|美国.{0,8}关税|关税.{0,8}美国|进口产品清单|降税清单/i,
};
const signals = (data["world-signals"]?.items || []).slice();
const cutoff = now.getTime() - 6 * 60 * 60 * 1000;
const updates = {};
for (const [eventId, pattern] of Object.entries(topics)) {
  const matched = signals.filter((signal) => {
    const text = `${signal.title || ""} ${signal.summary || ""} ${(signal.sources || []).map((source) => source.title || "").join(" ")}`;
    const time = Date.parse(signal.time || "");
    return pattern.test(text) && Number.isFinite(time) && time <= now.getTime() && time >= cutoff;
  }).sort((a, b) => Date.parse(b.time || "") - Date.parse(a.time || ""))
    .filter((item, index, list) => list.findIndex((candidate) => candidate.title === item.title) === index)
    .slice(0, 3)
    .map((signal) => ({
      title: String(signal.title || "公开快讯").slice(0, 180),
      summary: String(signal.summary || "").slice(0, 500),
      source: String(signal.source || (signal.sources || []).map((source) => source.source).filter(Boolean).join("、") || "公开来源"),
      time: signal.time || null,
      url: signal.url || null,
      region: signal.region || "",
      verification: signal.sourceCount > 1 ? "多源同报，仍需核验" : "单源信息，待核验",
    }));
  updates[eventId] = {
    items: matched,
    note: matched.length ? "以下为过去6小时公开快讯的主题匹配结果，尚未自动判定事件真假；原有分析与验证门槛保持不变。"
      : "过去6小时未检索到与该事件直接相关的新公开快讯；原有分析与验证门槛保持不变。",
  };
}
const eventUpdateSnapshot = {
  fetchedAt: now.toISOString(),
  windowHours: 6,
  scope: "仅跟踪原有五条全球事件主题",
  items: updates,
};
await writeFile(eventUpdatesPath, `${JSON.stringify(eventUpdateSnapshot, null, 2)}\n`);
console.log(`world-event-updates: refreshed ${Object.values(updates).filter((item) => item.items.length).length}/5 themes (six-hour window)`);

const sectors = (data["industry-trends"].rows || [])
  .slice().sort((a, b) => Number(b.changePct || 0) - Number(a.changePct || 0)).slice(0, 10);
const previousStocks = await readPrevious("industry-stocks");
const byCode = {};
for (let offset = 0; offset < sectors.length; offset += 4) {
  const batch = sectors.slice(offset, offset + 4);
  const results = await Promise.all(batch.map(async (sector) => {
    const code = String(sector.code || "").toUpperCase();
    if (!code) return null;
    try {
      const payload = await fetchJson(`/api/a-stock/industry-stocks?code=${encodeURIComponent(code)}`);
      return [code, payload];
    } catch (error) {
      console.warn(`industry-stocks ${code}: ${error.message}`);
      return [code, previousStocks?.byCode?.[code] || { items: [] }];
    }
  }));
  for (const result of results) if (result) byCode[result[0]] = result[1];
}
const industryStocks = {
  source: "东方财富公开行情",
  fetchedAt: new Date().toISOString(),
  byCode,
  note: "为减小定时采集负载，缓存当前涨幅前十行业的成分股行情。",
};
await writeFile(resolve(outputDir, "industry-stocks.json"), `${JSON.stringify(industryStocks, null, 2)}\n`);
console.log(`industry-stocks: refreshed ${Object.keys(byCode).length} sector snapshots`);
