const { onRequest } = require("firebase-functions/v2/https");
const admin = require("firebase-admin");
const crypto = require("crypto");
const path = require("path");

admin.initializeApp();

const sampoServiceAccount = require(path.join(__dirname, "sampo-service-account.json"));
const sampoApp = admin.initializeApp(
  { credential: admin.credential.cert(sampoServiceAccount) },
  "sampoApp"
);
const sampoDb = sampoApp.firestore();

const LINE_CHANNEL_SECRET = process.env.LINE_CHANNEL_SECRET || "";
const LINE_CHANNEL_ACCESS_TOKEN = process.env.LINE_CHANNEL_ACCESS_TOKEN || "";
const LINE_API = "https://api.line.me/v2/bot/message/reply";
const LINE_PUSH_API = "https://api.line.me/v2/bot/message/push";
const LINE_PROFILE_API = "https://api.line.me/v2/bot";

// ── AI 開放式問答（Gemini）─────────────────────────────────────
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const GEMINI_MODEL = "gemini-3.6-flash";
const GEMINI_API =
  "https://generativelanguage.googleapis.com/v1beta/models/" +
  GEMINI_MODEL +
  ":generateContent";


// fetch with timeout，避免外部 API 卡住拖垮 webhook
async function fetchWithTimeout(url, options, ms) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms || 15000);
  try { return await fetch(url, Object.assign({}, options, { signal: ctrl.signal })); }
  finally { clearTimeout(t); }
}

function verifySignature(rawBody, signature) {
  if (!LINE_CHANNEL_SECRET) return false;
  const hash = crypto
    .createHmac("SHA256", LINE_CHANNEL_SECRET)
    .update(rawBody)
    .digest("base64");
  return hash === signature;
}

async function replyMessage(replyToken, messages) {
  const res = await fetchWithTimeout(LINE_API, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + LINE_CHANNEL_ACCESS_TOKEN,
    },
    body: JSON.stringify({ replyToken: replyToken, messages: messages }),
  });
  if (!res.ok) {
    const errText = await res.text();
    console.error("LINE reply failed: " + res.status + " " + errText);
  }
}

async function pushMessage(to, messages) {
  try {
    const res = await fetchWithTimeout(LINE_PUSH_API, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + LINE_CHANNEL_ACCESS_TOKEN,
      },
      body: JSON.stringify({ to: to, messages: messages }),
    });
    if (!res.ok) {
      const errText = await res.text();
      console.error("LINE push failed: " + res.status + " " + errText);
    }
  } catch (e) {
    console.error("pushMessage error:", e);
  }
}

async function getNotifyUserId() {
  try {
    const doc = await sampoDb.collection("settings").doc("notify").get();
    if (!doc.exists) return null;
    return doc.data().userId || null;
  } catch (e) {
    console.error("getNotifyUserId error:", e);
    return null;
  }
}

async function getGroupLabel(groupId) {
  if (!groupId) return "私訊";
  try {
    const doc = await sampoDb.collection("allowedGroups").doc(groupId).get();
    if (doc.exists && doc.data().name) return doc.data().name;
  } catch (e) {
    console.error("getGroupLabel error:", e);
  }
  return groupId;
}

const LOW_STOCK_NOTIFY_ENABLED = false; // 暫時關閉低庫存通知（LINE 推播額度用完）

async function notifyLowStock(groupId, askerName, lowStockResults, location) {
  if (!LOW_STOCK_NOTIFY_ENABLED) return;
  if (!lowStockResults || lowStockResults.length === 0) return;
  const notifyUserId = await getNotifyUserId();
  if (!notifyUserId) return;

  const groupLabel = await getGroupLabel(groupId);
  const asker = askerName || "有人";
  const lines = lowStockResults.map(function (r) {
    return r.model + "：" + r.stock + (r.stock === 0 ? "（無庫存）" : "（低庫存）");
  });

  const text =
    "📉 低庫存提醒\n\n群組：" + groupLabel +
    (location ? "\n儲位：" + location : "") +
    "\n詢問人：" + asker + "\n\n" + lines.join("\n");

  await pushMessage(notifyUserId, [textMsg(text)]);
}

async function leaveGroup(groupId) {
  try {
    console.log("Attempting to leave group: " + groupId);
    const res = await fetch(
      "https://api.line.me/v2/bot/group/" + groupId + "/leave",
      {
        method: "POST",
        headers: { Authorization: "Bearer " + LINE_CHANNEL_ACCESS_TOKEN },
      }
    );
    if (!res.ok) {
      const errText = await res.text();
      console.error("Leave group failed: " + res.status + " " + errText);
    } else {
      console.log("Successfully left group: " + groupId);
    }
  } catch (e) {
    console.error("Leave group error:", e);
  }
}

async function getDisplayName(groupId, userId) {
  if (!groupId || !userId) return null;
  try {
    const res = await fetch(
      LINE_PROFILE_API + "/group/" + groupId + "/member/" + userId,
      { headers: { Authorization: "Bearer " + LINE_CHANNEL_ACCESS_TOKEN } }
    );
    if (!res.ok) return null;
    const data = await res.json();
    return data.displayName || null;
  } catch (e) {
    return null;
  }
}

// 取得群組權限：回傳 null 表示不在白名單
// 有設定 permissions 就照設定，沒有的話預設四個功能全開
async function getGroupPermissions(groupId) {
  if (!groupId) return null;
  try {
    const doc = await sampoDb.collection("allowedGroups").doc(groupId).get();
    if (!doc.exists) return null;
    const d = doc.data();
    const p = d.permissions || {};
    return {
      stock: p.stock !== false,
      feature: p.feature !== false,
      price: p.price !== false,
      list: p.list !== false,
      ai: p.ai !== false,
      transfer: p.transfer === true,
      location: d.location || "",
    };
  } catch (e) {
    console.error("getGroupPermissions error:", e);
    return null;
  }
}

// 記錄機器人加入某群組的時間（用於「未設定白名單就自動退出」）
async function markGroupJoined(groupId) {
  if (!groupId) return;
  try {
    await sampoDb.collection("pendingGroups").doc(groupId).set({
      joinedAt: Date.now(),
    });
    console.log("markGroupJoined: " + groupId + " at " + Date.now());
  } catch (e) {
    console.error("markGroupJoined error:", e);
  }
}

async function clearGroupPending(groupId) {
  if (!groupId) return;
  try {
    await sampoDb.collection("pendingGroups").doc(groupId).delete();
  } catch (e) {
    console.error("clearGroupPending error:", e);
  }
}

// 檢查是否為「加入超過寬限時間、但仍未加入白名單」的群組
// 是的話讓機器人退出並回傳 true
const JOIN_GRACE_MS = 2 * 60 * 1000; // 2 分鐘

async function leaveIfGraceExpired(groupId) {
  if (!groupId) return false;
  try {
    const doc = await sampoDb.collection("pendingGroups").doc(groupId).get();
    if (!doc.exists) {
      // 沒有記錄（可能是舊群組），補記錄一次，從現在起算寬限時間
      await markGroupJoined(groupId);
      return false;
    }
    const joinedAt = doc.data().joinedAt || 0;
    const elapsed = Date.now() - joinedAt;
    if (elapsed < JOIN_GRACE_MS) return false;

    console.log(
      "Grace period expired for group " + groupId +
      "：joinedAt=" + joinedAt + "，elapsed=" + elapsed + "ms，即將退出"
    );

    await pushMessage(groupId, [
      textMsg("未在時限內完成白名單設定，我先退出囉。需要使用請再邀請我並盡快設定。"),
    ]);
    await leaveGroup(groupId);
    await clearGroupPending(groupId);
    return true;
  } catch (e) {
    console.error("leaveIfGraceExpired error:", e);
    return false;
  }
}

const transfer = require("./transfer")({
  sampoDb: sampoDb, admin: admin, fetchWithTimeout: fetchWithTimeout,
  replyMessage: replyMessage, pushMessage: pushMessage,
  textMsg: function (t) { return { type: "text", text: t }; },
  LINE_CHANNEL_ACCESS_TOKEN: LINE_CHANNEL_ACCESS_TOKEN,
  GEMINI_API: GEMINI_API, GEMINI_API_KEY: GEMINI_API_KEY,
});

function textMsg(text) {
  return { type: "text", text: text };
}

// 取得庫存清單。指定 location 時取該儲位資料，
// 沒指定或該儲位無資料時，退回預設的 items
async function getItems(location) {
  const doc = await sampoDb.collection("inventory").doc("current").get();
  if (!doc.exists) return [];
  const data = doc.data();
  if (location) {
    const locations = data.locations || {};
    if (locations[location] && locations[location].length) {
      return locations[location];
    }
  }
  return data.items || [];
}

// 把 "AU/AM-HF28D" 這種合併寫法拆成 ["AU-HF28D", "AM-HF28D"]
// 如果沒有 "/" 就原樣傳回單一元素陣列
function expandSlashModel(raw) {
  const q = raw.trim().toUpperCase();
  const slashIdx = q.indexOf("/");
  if (slashIdx === -1) return [q];

  const afterSlash = q.slice(slashIdx + 1);
  const dashIdx = afterSlash.indexOf("-");
  if (dashIdx === -1) {
    return q
      .split("/")
      .map(function (s) {
        return s.trim();
      })
      .filter(Boolean);
  }
  const firstPrefix = q.slice(0, slashIdx);
  const secondPrefix = afterSlash.slice(0, dashIdx);
  const suffix = afterSlash.slice(dashIdx);
  return [firstPrefix + suffix, secondPrefix + suffix];
}

// 清除型號裡看不見的字元，用於精準比對。
// 換行/空白會被轉成單一空格（而不是直接刪除），避免把
// "EM-50AIT3220\n MT-320" 這種兩段式資料黏成一個假型號
function normalizeModel(raw) {
  return String(raw)
    .replace(/[\u200b-\u200d\ufeff]/g, "")
    .replace(/[\r\n\t\u3000\u00a0]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase();
}

// 取出型號的「主型號」部分：價格表常在型號後面接空格再加附註
// （例如 "EM-50AIT3220 MT-320"），比對時以第一段為準
function primaryModel(raw) {
  return normalizeModel(raw).split(" ")[0];
}

async function queryStockSingle(model, items) {
  const target = normalizeModel(model);
  const match = items.find(function (it) {
    return normalizeModel(it.model) === target;
  });

  if (match) {
    return { model: match.model, found: true, stock: match.stock };
  }

  // 找不到獨立型號時，反向找合併寫法：
  // 例如查 AU-NF50D，資料庫裡可能存的是 AU/AM-NF50D
  // 規則：把資料庫型號的 "X/Y-SUFFIX" 展開成 "X-SUFFIX" 與 "Y-SUFFIX" 再比對
  const combinedMatch = items.find(function (it) {
    const norm = primaryModel(it.model);
    if (norm.indexOf("/") === -1) return false;
    const expanded = expandSlashModel(norm);
    return expanded.some(function (e) {
      return normalizeModel(e) === target;
    });
  });

  if (combinedMatch) {
    return { model: model, found: true, stock: combinedMatch.stock };
  }


  function editDist1(a, b) {
    if (Math.abs(a.length - b.length) > 1) return false;
    let i = 0, j = 0, diff = 0;
    while (i < a.length && j < b.length) {
      if (a[i] === b[j]) { i++; j++; }
      else { diff++; if (diff > 1) return false; if (a.length > b.length) i++; else if (b.length > a.length) j++; else { i++; j++; } }
    }
    return diff + (a.length - i) + (b.length - j) <= 1;
  }
  const fuzzy = items.find(function (it) {
    const n = normalizeModel(it.model).replace(/-/g, "");
    return editDist1(n, target.replace(/-/g, ""));
  });
  if (fuzzy) return { model: fuzzy.model, found: true, stock: fuzzy.stock, fuzzyFrom: model };

  return { model: model, found: false, stock: 0 };
}

async function queryStock(modelRaw, location) {
  const items = await getItems(location);
  const models = expandSlashModel(modelRaw);

  const results = [];
  for (let i = 0; i < models.length; i++) {
    results.push(await queryStockSingle(models[i], items));
  }

  // 如果拆分後每一筆都查無資料，且原始輸入本身有 "/"，
  // 再試一次用「合併寫法」直接比對（資料庫裡可能就是存成合併的一筆）
  const allNotFound = results.every(function (r) {
    return !r.found;
  });
  if (allNotFound && modelRaw.indexOf("/") !== -1) {
    const combined = await queryStockSingle(modelRaw.trim().toUpperCase(), items);
    if (combined.found) {
      // 資料庫裡是合併存放的一筆（例如 AU/AM-HF36D 或 RAU/RAM-HA80DC），
      // 但仍要拆成多筆分別顯示，庫存量沿用同一個數字
      return models.map(function (m) {
        return { model: m, found: true, stock: combined.stock };
      });
    }
  }

  return results;
}

// ── 台中總貨源 ─────────────────────────────────────────────────
// 群組的「查詢儲位」設為 TC_ALL 時，查詢會同時列出下列儲位各自的庫存。
// 要增減儲位、調整顯示順序，只要改這一行。
const TC_ALL_CODE = "TC_ALL";
const TC_ALL_LOCATIONS = ["4324", "4325", "4326", "4327", "4328", "4329", "4354", "4355"];

// 讀取「指定儲位」的庫存清單；該儲位沒資料就回傳空陣列。
// 不像 getItems 會退回預設儲位，避免把 4326 的數字誤當成其他儲位的庫存。
function getLocationItemsStrict(data, loc) {
  const locations = (data && data.locations) || {};
  return locations[loc] || [];
}

// 一次查多個儲位。回傳每個型號：{ model, found, per:[{loc, stock}], total }
// 型號不在某個儲位的資料裡，代表那個儲位沒庫存，顯示 0；所有儲位都沒有才算查無此型號。
async function queryStockMulti(modelRaw) {
  const doc = await sampoDb.collection("inventory").doc("current").get();
  const data = doc.exists ? doc.data() : {};
  const models = expandSlashModel(modelRaw);

  async function lookup(m) {
    const per = [];
    let found = false;
    let total = 0;
    for (let i = 0; i < TC_ALL_LOCATIONS.length; i++) {
      const loc = TC_ALL_LOCATIONS[i];
      const r = await queryStockSingle(m, getLocationItemsStrict(data, loc));
      const n = r.found ? Number(r.stock) || 0 : 0;
      if (r.found) found = true;
      per.push({ loc: loc, stock: n });
      total += n;
    }
    return { model: m, found: found, per: per, total: total };
  }

  const results = [];
  for (let i = 0; i < models.length; i++) {
    results.push(await lookup(models[i]));
  }

  // 同 queryStock：拆開後全部查無、且原輸入有 "/" 時，再用合併寫法找一次
  const allNotFound = results.every(function (r) {
    return !r.found;
  });
  if (allNotFound && modelRaw.indexOf("/") !== -1) {
    const combined = await lookup(modelRaw.trim().toUpperCase());
    if (combined.found) {
      return models.map(function (m) {
        return { model: m, found: true, per: combined.per, total: combined.total };
      });
    }
  }

  return results;
}

// 列表查詢（台中總貨源版）：每個型號一行，例如「ES-C11F：4325:3 4326:10 4324:5」
async function listModelsMulti(keywordRaw) {
  const keyword = normalizeModel(keywordRaw);
  const doc = await sampoDb.collection("inventory").doc("current").get();
  const data = doc.exists ? doc.data() : {};
  const map = {};
  TC_ALL_LOCATIONS.forEach(function (loc) {
    getLocationItemsStrict(data, loc).forEach(function (it) {
      if (normalizeModel(it.model).indexOf(keyword) === -1) return;
      if (!map[it.model]) map[it.model] = {};
      map[it.model][loc] = Number(it.stock) || 0;
    });
  });
  Object.keys(map).forEach(function (k) {
    if (k.indexOf("/") === -1) return;
    const total = TC_ALL_LOCATIONS.reduce(function (s, loc) { return s + (map[k][loc] || 0); }, 0);
    if (total > 0) return;
    const hasSplit = expandSlashModel(k).some(function (p) { return map[normalizeModel(p)] || map[p]; });
    if (hasSplit) delete map[k];
  });
  return Object.keys(map)
    .sort()
    .map(function (model) {
      return {
        model: model,
        stock: TC_ALL_LOCATIONS.map(function (loc) {
          return loc + ":" + (map[model][loc] || 0);
        }).join(" "),
      };
    });
}

// 合併寫法（RAU/RAM-HA80DC）如果是 0，而且拆開的型號（RAU-HA80DC、RAM-HA80DC）已存在，
// 就是多餘的佔位資料，列表時不顯示，避免看起來像沒貨
function dropRedundantMerged(items) {
  const present = {};
  items.forEach(function (it) { present[normalizeModel(it.model)] = true; });
  return items.filter(function (it) {
    const m = normalizeModel(it.model);
    if (m.indexOf("/") === -1 || (Number(it.stock) || 0) > 0) return true;
    return !expandSlashModel(m).some(function (p) { return present[normalizeModel(p)]; });
  });
}

// ── RAU/RAM 成對列表：RAU-HAxxDC 與 RAM-HAxxDC 兩邊都有庫存才成組，數量用 SAP 拆開的數字 ──
function isRauRamFamily(kw) {
  return kw === "RAU" || kw === "RAM" || kw === "RAU/RAM";
}
function rauRamParts(model) {
  const m = normalizeModel(model).match(/^(RAU|RAM)-(HA\w+)$/);
  return m ? { side: m[1], suffix: m[2] } : null;
}
// qtyByModel：{ "RAU-HA28DC": 7, "RAM-HA28DC": 3, ... }（已加總各儲位）
function buildRauRamPairs(qtyByModel) {
  const bySuffix = {};
  Object.keys(qtyByModel).forEach(function (k) {
    const p = rauRamParts(k);
    if (!p) return;
    bySuffix[p.suffix] = bySuffix[p.suffix] || {};
    bySuffix[p.suffix][p.side] = (bySuffix[p.suffix][p.side] || 0) + (Number(qtyByModel[k]) || 0);
  });
  const out = [];
  Object.keys(bySuffix).sort().forEach(function (suf) {
    const rau = bySuffix[suf].RAU || 0;
    const ram = bySuffix[suf].RAM || 0;
    if (rau <= 0 || ram <= 0) return;   // 任一邊沒貨 → 不成組
    out.push({ model: "RAU/RAM-" + suf, stock: "RAU " + rau + "台｜RAM " + ram + "台" });
  });
  return out;
}

async function listModels(keywordRaw, location) {
  const kw = normalizeModel(keywordRaw);
  if (isRauRamFamily(kw)) {
    // 用總貨源或單一儲位的加總庫存來組對
    const stockList = await getAltStockMap(location);
    const qty = {};
    stockList.forEach(function (it) { qty[normalizeModel(it.model)] = it.stock; });
    return buildRauRamPairs(qty);
  }
  if (location === TC_ALL_CODE) return listModelsMulti(keywordRaw);
  const keyword = normalizeModel(keywordRaw);
  const items = await getItems(location);
  const matches = items.filter(function (it) {
    return normalizeModel(it.model).indexOf(keyword) !== -1;
  });
  // 去重要看整份清單（不只是符合關鍵字的），拆開的型號可能不在關鍵字範圍內
  const present = dropRedundantMerged(items).map(function (it) { return it.model; });
  return matches.filter(function (it) { return present.indexOf(it.model) !== -1; });
}

// 舊款（已不在最新價格表的型號）：價格表上傳時，會把被拿掉的型號「只保留功能規格」
// 存在 priceList/current 的 retired 陣列裡（批價、特促都不保留）。
// 這裡用跟其他查詢一致的比對方式（主型號、AU/AM 合併寫法）去找。
function findRetiredModel(model, retired) {
  if (!retired || retired.length === 0) return null;
  const target = normalizeModel(model);
  for (let i = 0; i < retired.length; i++) {
    const r = retired[i];
    if (normalizeModel(r.model) === target) return r;
    const norm = primaryModel(r.model);
    if (norm === target) return r;
    if (norm.indexOf("/") !== -1) {
      const hit = expandSlashModel(norm).some(function (e) {
        return normalizeModel(e) === target;
      });
      if (hit) return r;
    }
  }
  return null;
}

function queryFeaturesSingleFromSheets(model, sheets, retired) {
  const target = normalizeModel(model);

  // 先做精準比對
  for (let i = 0; i < sheets.length; i++) {
    const items = sheets[i].items || [];
    const match = items.find(function (it) {
      return normalizeModel(it.model) === target;
    });
    if (match) {
      return { model: match.model, found: true, specs: match.specs || [] };
    }
  }

  // 價格表的機型欄位常在型號後面接附註（例如 "EM-50AIT3220 MT-320"），
  // 精準比對不到時，改用「主型號」（第一段文字）比對
  for (let i = 0; i < sheets.length; i++) {
    const items = sheets[i].items || [];
    const match = items.find(function (it) {
      return primaryModel(it.model) === target;
    });
    if (match) {
      return { model: match.model, found: true, specs: match.specs || [] };
    }
  }

  // 反向找合併寫法：查 RAU-HA50DC 時，價格表裡可能存的是 RAU/RAM-HA50DC
  for (let i = 0; i < sheets.length; i++) {
    const items = sheets[i].items || [];
    const match = items.find(function (it) {
      const norm = primaryModel(it.model);
      if (norm.indexOf("/") === -1) return false;
      return expandSlashModel(norm).some(function (e) {
        return normalizeModel(e) === target;
      });
    });
    if (match) {
      return { model: match.model, found: true, specs: match.specs || [] };
    }
  }

  // 最新價格表都找不到時，再找舊款（只有功能規格，會標示 retired）
  const old = findRetiredModel(model, retired);
  if (old) {
    return { model: old.model, found: true, specs: old.specs || [], retired: true };
  }

  return { model: model, found: false, specs: [] };
}

async function queryFeatures(modelRaw) {
  const models = expandSlashModel(modelRaw);
  const doc = await sampoDb.collection("priceList").doc("current").get();

  if (!doc.exists) {
    return models.map(function (m) {
      return { model: m, found: false, specs: [] };
    });
  }

  const sheets = doc.data().sheets || [];
  const retired = doc.data().retired || [];
  const results = models.map(function (m) {
    return queryFeaturesSingleFromSheets(m, sheets, retired);
  });

  const allNotFound = results.every(function (r) {
    return !r.found;
  });
  if (allNotFound && modelRaw.indexOf("/") !== -1) {
    const combined = queryFeaturesSingleFromSheets(modelRaw.trim().toUpperCase(), sheets, retired);
    if (combined.found) {
      return models.map(function (m) {
        return { model: m, found: true, specs: combined.specs, retired: !!combined.retired };
      });
    }
  }

  return results;
}

function queryPriceSingleFromSheets(model, sheets) {
  const target = normalizeModel(model);

  // 先精準比對
  for (let i = 0; i < sheets.length; i++) {
    const items = sheets[i].items || [];
    const match = items.find(function (it) {
      return normalizeModel(it.model) === target;
    });
    if (match) {
      return { model: match.model, found: true, base: match.base || "", promo: match.promo || "" };
    }
  }

  // 價格表機型欄位常在型號後面接附註（例如 "EM-50AIT3220 MT-320"），
  // 改用「主型號」（第一段文字）比對
  for (let i = 0; i < sheets.length; i++) {
    const items = sheets[i].items || [];
    const match = items.find(function (it) {
      return primaryModel(it.model) === target;
    });
    if (match) {
      return { model: match.model, found: true, base: match.base || "", promo: match.promo || "" };
    }
  }

  // 反向找合併寫法：查 AU-NF50D，價格表裡可能存 AU/AM-NF50D
  for (let i = 0; i < sheets.length; i++) {
    const items = sheets[i].items || [];
    const match = items.find(function (it) {
      const norm = primaryModel(it.model);
      if (norm.indexOf("/") === -1) return false;
      return expandSlashModel(norm).some(function (e) {
        return normalizeModel(e) === target;
      });
    });
    if (match) {
      return { model: match.model, found: true, base: match.base || "", promo: match.promo || "" };
    }
  }

  return { model: model, found: false, base: "", promo: "" };
}

async function queryPrice(modelRaw) {
  const models = expandSlashModel(modelRaw);
  const doc = await sampoDb.collection("priceList").doc("current").get();

  if (!doc.exists) {
    return models.map(function (m) {
      return { model: m, found: false, base: "", promo: "" };
    });
  }

  const sheets = doc.data().sheets || [];
  const retired = doc.data().retired || [];
  const results = models.map(function (m) {
    return queryPriceSingleFromSheets(m, sheets);
  });

  const allNotFound = results.every(function (r) {
    return !r.found;
  });
  if (allNotFound && modelRaw.indexOf("/") !== -1) {
    const combined = queryPriceSingleFromSheets(modelRaw.trim().toUpperCase(), sheets);
    if (combined.found) {
      return models.map(function (m) {
        return { model: m, found: true, base: combined.base, promo: combined.promo };
      });
    }
  }

  // 價格表找不到、但屬於舊款：標示 retired（舊款不保留價格，回覆時會說明）
  return results.map(function (r) {
    if (!r.found && findRetiredModel(r.model, retired)) {
      return { model: r.model, found: false, base: "", promo: "", retired: true };
    }
    return r;
  });
}

async function listFeatureModels(keywordRaw) {
  const keyword = normalizeModel(keywordRaw);
  const doc = await sampoDb.collection("priceList").doc("current").get();
  if (!doc.exists) return [];

  const sheets = doc.data().sheets || [];
  const matches = [];
  sheets.forEach(function (sheet) {
    (sheet.items || []).forEach(function (it) {
      if (normalizeModel(it.model).indexOf(keyword) !== -1) {
        matches.push(it.model);
      }
    });
  });
  return matches;
}

// ── AI 開放式問答輔助函式 ─────────────────────────────────────

// 依問題內容，從價格表資料裡找出可以佐證回答的參考資料：
// 1) 優先找問題裡明確提到的型號，抓出它的完整規格
// 2) 沒提到具體型號時，依關鍵字比對品類，抓該品類前幾筆型號當參考
async function buildAiContext(question) {
  let doc;
  try {
    doc = await sampoDb.collection("priceList").doc("current").get();
  } catch (e) {
    console.error("buildAiContext read error:", e);
    return "";
  }
  if (!doc.exists) return "";

  const sheets = doc.data().sheets || [];
  const upperQ = question.toUpperCase();

  const mentioned = [];
  sheets.forEach(function (sheet) {
    (sheet.items || []).forEach(function (it) {
      const pm = primaryModel(it.model);
      if (pm && pm.length >= 4 && upperQ.indexOf(pm) !== -1) {
        mentioned.push({ sheet: sheet.name, item: it });
      }
    });
  });

  if (mentioned.length > 0) {
    return mentioned
      .slice(0, 6)
      .map(function (m) {
        const specsText = (m.item.specs || [])
          .map(function (s) {
            return s.label + "：" + s.value;
          })
          .join("；");
        return (
          "【" + m.sheet + "】" + m.item.model +
          (m.item.base ? "　批價：" + m.item.base : "") +
          (specsText ? "\n規格：" + specsText : "")
        );
      })
      .join("\n\n");
  }

  const CATEGORY_KEYWORDS = {
    "影音商品": ["電視", "TV"],
    "冰箱": ["冰箱"],
    "洗衣機": ["洗衣機"],
    "冷凍櫃": ["冷凍櫃", "冰櫃"],
    "除濕機": ["除濕機"],
  };

  let targetSheet = null;
  Object.keys(CATEGORY_KEYWORDS).some(function (name) {
    const hit = CATEGORY_KEYWORDS[name].some(function (kw) {
      return question.indexOf(kw) !== -1;
    });
    if (hit) {
      targetSheet = sheets.find(function (s) {
        return s.name === name;
      });
      return true;
    }
    return false;
  });

  if (targetSheet && targetSheet.items && targetSheet.items.length) {
    return targetSheet.items
      .slice(0, 8)
      .map(function (it) {
        const specsText = (it.specs || [])
          .map(function (s) {
            return s.label + "：" + s.value;
          })
          .join("；");
        return (
          it.model +
          (it.base ? "　批價：" + it.base : "") +
          (specsText ? "　" + specsText : "")
        );
      })
      .join("\n");
  }

  return "";
}

// 呼叫 Gemini API 產生回答；context 為空時仍會回答，但會提醒資料不足
async function askGemini(question, context) {
  if (!GEMINI_API_KEY) {
    return "AI 問答功能尚未設定完成，請聯繫管理員設定 GEMINI_API_KEY。";
  }

  const systemPrompt =
    "你是聲寶家電的商品顧問。你只能輸出最終要給使用者看的回答本身，" +
    "絕對不可以輸出任何檢查清單、規則確認、內部思考痕跡、英文的自我確認文字（例如Role assumed、Strictly from context、No markdown等）。" +
    "只根據下面提供的參考資料回答，絕對不要編造資料中沒有的規格或價格數字。" +
    "如果參考資料不足以回答，請用一句話誠實告知使用者「資料庫裡沒有足夠的規格資訊」，並建議聯繫業務。" +
    "回答一律使用繁體中文，控制在100字以內，語氣自然口語化，適合在LINE聊天室閱讀，不要使用markdown符號（例如*號或#號），" +
    "只輸出答案本身，不要有任何其他說明文字。";

  const userContent = context
    ? "參考資料：\n" + context + "\n\n使用者問題：" + question
    : "目前資料庫裡找不到跟這個問題直接相關的型號資料。使用者問題：" +
      question +
      "\n請照實告知資料不足，並建議聯繫業務取得正確資訊，不要自己編數字。";

  try {
    const res = await fetchWithTimeout(GEMINI_API + "?key=" + GEMINI_API_KEY, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: "user", parts: [{ text: userContent }] }],
        generationConfig: {
          maxOutputTokens: 1024,
          thinkingConfig: { thinkingLevel: "low", includeThoughts: false },
        },
      }),
    });

    if (!res.ok) {
      const errText = await res.text();
      console.error("Gemini API failed: " + res.status + " " + errText);
      return "AI 目前有點忙，請稍後再試，或直接聯繫業務。";
    }

    const data = await res.json();
    const candidate = data.candidates && data.candidates[0];
    if (candidate && candidate.finishReason && candidate.finishReason !== "STOP") {
      console.error("Gemini finishReason not STOP:", candidate.finishReason);
    }
    const parts = candidate && candidate.content && candidate.content.parts;

    if (!parts || parts.length === 0) {
      return "AI 沒有給出回應，換個方式問問看吧。";
    }

    // Gemini 3.x 系列會先產生內部思考草稿（part.thought === true），
    // 真正的最終答案是沒有標記 thought 的那些片段，需要過濾掉思考內容再組合
    const finalText = parts
      .filter(function (p) {
        return !p.thought && p.text;
      })
      .map(function (p) {
        return p.text;
      })
      .join("")
      .trim();

    return finalText || "AI 沒有給出回應，換個方式問問看吧。";
  } catch (e) {
    console.error("askGemini error:", e);
    return "AI 問答暫時無法使用，請稍後再試。";
  }
}

// ── SAP 庫存表自動上傳（信箱 → 這裡）──────────────────────────────
// 公司信箱收到 SAP 庫存表後，由信箱端的自動程式把 Excel 附件（base64）POST 到
// uploadInventoryFromEmail，解析規則跟管理網頁的「每日上傳庫存表」完全一樣，
// 寫進 Sampo 專案的 inventory/current。
// 驗證：Authorization: Bearer <INVENTORY_UPLOAD_TOKEN>（部署環境的機密設定）
// 防呆：檔案格式不對、解析不到資料時，一律不覆蓋現有庫存。
const INVENTORY_UPLOAD_TOKEN = process.env.INVENTORY_UPLOAD_TOKEN || "";

// ※ 以下儲位、分類規則、警示門檻要跟管理網頁 index.html 保持一致
const INV_TARGET_LOCATIONS = [
  { code: "4120", label: "台中已稅倉" },
  { code: "4323", label: "台中_台中共用貨源" },
  { code: "4324", label: "台中_台中PM備用貨源" },
  { code: "4325", label: "台中_現銷中部一課" },
  { code: "4326", label: "台中_現銷中部二課" },
  { code: "4327", label: "台中_中部特銷" },
  { code: "4328", label: "台中_台中量販" },
  { code: "4329", label: "台中_小電_中區量倉" },
  { code: "4348", label: "台中_現銷桃竹苗三課" },
  { code: "4354", label: "台中_台中倉儲" },
  { code: "4355", label: "台中_小電_中區倉儲" },
];
const INV_DEFAULT_LOCATION = "4326";

const INV_PREFIX_RULES = [
  { prefixes: ["EM", "QM"], category: "電視" },
  { prefixes: ["SRF"], category: "冷凍櫃" },
  { prefixes: ["SR"], category: "冰箱" },
  { prefixes: ["ES"], category: "洗衣機" },
  { prefixes: ["AW-PF", "AW-LH", "AW-RH"], category: "窗型冷氣" },
  { prefixes: ["AU"], category: "聲寶分離式冷氣室外機" },
  { prefixes: ["AM"], category: "聲寶分離式冷氣室內機" },
  { prefixes: ["CH"], category: "聲寶吊隱冷氣室內機" },
  { prefixes: ["RAU-HA"], category: "瑞智分離式冷氣外機" },
  { prefixes: ["RAM-HA"], category: "瑞智分離式冷氣內機" },
  { prefixes: ["RAW-HA"], category: "瑞智窗型冷氣" },
];

const INV_DEFAULT_THRESHOLD = {
  電視: 10, 冰箱: 10, 冷凍櫃: 10, 洗衣機: 10, 窗型冷氣: 5,
  聲寶分離式冷氣室外機: 5, 聲寶分離式冷氣室內機: 5, 聲寶吊隱冷氣室內機: 5,
  瑞智分離式冷氣外機: 5, 瑞智分離式冷氣內機: 5, 瑞智窗型冷氣: 5,
  小家電: 5,
};

function invGetCategory(model) {
  const m = String(model).toUpperCase();
  for (let i = 0; i < INV_PREFIX_RULES.length; i++) {
    const rule = INV_PREFIX_RULES[i];
    for (let j = 0; j < rule.prefixes.length; j++) {
      if (m.indexOf(rule.prefixes[j]) === 0) return rule.category;
    }
  }
  return "小家電"; // 不符合上述任何規則的，一律歸類為小家電
}

// 解析 SAP 庫存表（跟網頁 handleFileUpload 同一套規則）。
// XLSX：xlsx 模組（由呼叫端傳入）；knownModels：要補成庫存 0 的完整型號清單。
// 成功回傳 { items, locations, matchedRows }；失敗丟出 Error（message 是給人看的原因）。
function parseSapInventory(XLSX, buffer, knownModels) {
  const wb = XLSX.read(buffer, { type: "buffer" });
  const sheetName = wb.SheetNames.indexOf("庫存原始檔") !== -1 ? "庫存原始檔" : wb.SheetNames[0];
  const ws = wb.Sheets[sheetName];
  const rows = XLSX.utils.sheet_to_json(ws, { defval: "" });

  if (!rows.length) throw new Error("檔案沒有資料");
  const first = rows[0];
  ["儲存地點", "物料", "未限制"].forEach(function (col) {
    if (!Object.prototype.hasOwnProperty.call(first, col)) {
      throw new Error("找不到欄位「" + col + "」，不像是 SAP 庫存表");
    }
  });

  const locCodes = INV_TARGET_LOCATIONS.map(function (l) { return l.code; });
  const byLoc = {};
  locCodes.forEach(function (c) { byLoc[c] = {}; });

  let matchedRows = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const loc = String(row["儲存地點"] != null ? row["儲存地點"] : "").trim();
    if (locCodes.indexOf(loc) === -1) continue;

    const model = String(row["物料"] != null ? row["物料"] : "").trim();
    if (!model) continue;

    const category = invGetCategory(model);
    if (!category) continue;

    const qty = Number(row["未限制"] != null ? row["未限制"] : 0) || 0;

    const bucket = byLoc[loc];
    if (!bucket[model]) {
      bucket[model] = {
        model: model, category: category, baseStock: 0, adjustment: 0, stock: 0,
        threshold: INV_DEFAULT_THRESHOLD[category] || 5,
      };
    }
    bucket[model].baseStock += qty;
    bucket[model].stock += qty;
    matchedRows++;
  }

  const locations = {};
  locCodes.forEach(function (code) {
    const bucket = byLoc[code];
    // 只有預設儲位補齊完整型號清單（庫存 0），其餘儲位只存實際有資料的型號，
    // 避免儲位一多就撐爆 Firestore 單文件 1MB 上限
    if (code === INV_DEFAULT_LOCATION) {
      (knownModels || []).forEach(function (m) {
        if (bucket[m]) return;
        const cat = invGetCategory(m);
        if (!cat) return;
        bucket[m] = {
          model: m, category: cat, baseStock: 0, adjustment: 0, stock: 0,
          threshold: INV_DEFAULT_THRESHOLD[cat] || 5,
        };
      });
    }
    const arr = Object.keys(bucket).map(function (k) { return bucket[k]; });
    arr.sort(function (a, b) {
      if (a.category === b.category) return a.model.localeCompare(b.model, "zh-TW");
      return a.category.localeCompare(b.category, "zh-TW");
    });
    locations[code] = arr;
  });

  const items = locations[INV_DEFAULT_LOCATION] || [];
  if (!items.length || matchedRows === 0) {
    throw new Error("在指定儲位中找不到符合分類的型號");
  }
  return { items: items, locations: locations, matchedRows: matchedRows };
}

function timingSafeEqualStr(a, b) {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function taipeiNowText() {
  return new Date().toLocaleString("zh-TW", { hour12: false, timeZone: "Asia/Taipei" }).replace(/\s/g, " ");
}

exports.uploadInventoryFromEmail = onRequest(
  { region: "asia-east1", memory: "512MiB", timeoutSeconds: 120 },
  async (req, res) => {
    if (req.method !== "POST") {
      res.status(405).json({ ok: false, error: "Method not allowed" });
      return;
    }
    if (!INVENTORY_UPLOAD_TOKEN) {
      console.error("uploadInventoryFromEmail: INVENTORY_UPLOAD_TOKEN 尚未設定");
      res.status(503).json({ ok: false, error: "server token not configured" });
      return;
    }
    const authHeader = req.headers.authorization || "";
    const token = authHeader.indexOf("Bearer ") === 0 ? authHeader.slice(7) : "";
    if (!token || !timingSafeEqualStr(token, INVENTORY_UPLOAD_TOKEN)) {
      res.status(401).json({ ok: false, error: "invalid token" });
      return;
    }

    const body = req.body || {};
    const fileName = body.fileName ? String(body.fileName) : "";
    const dataBase64 = body.dataBase64 ? String(body.dataBase64) : "";
    if (!dataBase64) {
      res.status(400).json({ ok: false, error: "missing file data" });
      return;
    }
    if (fileName && !/\.(xlsx|xlsm|xls)$/i.test(fileName)) {
      res.status(400).json({ ok: false, error: "不是 Excel 檔案" });
      return;
    }
    const buffer = Buffer.from(dataBase64, "base64");
    if (buffer.length > 9 * 1024 * 1024) {
      res.status(413).json({ ok: false, error: "檔案過大" });
      return;
    }

    const invDoc = sampoDb.collection("inventory").doc("current");
    const statusDoc = sampoDb.collection("inventory").doc("autoStatus");

    try {
      const XLSX = require("xlsx"); // 需要時才載入，避免影響其他功能啟動

      // 完整型號清單：優先用網頁上次手動上傳時存下的 knownModels，
      // 沒有的話退而求其次，用目前預設儲位已有的型號
      const prevSnap = await invDoc.get();
      const prev = prevSnap.exists ? prevSnap.data() : {};
      const known =
        Array.isArray(prev.knownModels) && prev.knownModels.length
          ? prev.knownModels
          : (prev.items || []).map(function (it) { return it.model; });

      const result = parseSapInventory(XLSX, buffer, known);

      await invDoc.set({
        items: result.items,
        locations: result.locations,
        locationList: INV_TARGET_LOCATIONS,
        knownModels: known,
        updatedAt: taipeiNowText(),
      });

      const counts = {};
      Object.keys(result.locations).forEach(function (c) { counts[c] = result.locations[c].length; });
      await statusDoc.set({
        ok: true, at: taipeiNowText(), fileName: fileName, matchedRows: result.matchedRows, counts: counts,
      });
      console.log("uploadInventoryFromEmail OK: " + fileName + "，符合列數 " + result.matchedRows);
      res.status(200).json({ ok: true, matchedRows: result.matchedRows, counts: counts });
    } catch (e) {
      console.error("uploadInventoryFromEmail failed:", e);
      try {
        await statusDoc.set({ ok: false, at: taipeiNowText(), fileName: fileName, error: String(e && e.message ? e.message : e) });
      } catch (e2) {
        console.error("寫入 autoStatus 失敗:", e2);
      }
      res.status(422).json({ ok: false, error: String(e && e.message ? e.message : e) });
    }
  }
);

// ── 無貨時推薦相近機型（同分類、有庫存、依各類優先順序排序，只給型號與理由，不給價格）──
const ALT_PICK_COUNT = 2;   // 推薦幾款
const ALT_POOL_SIZE = 12;   // 排序後取前幾名交給 AI 挑
const ALT_BIG = 1e9;        // 沒有數字時的排序值（排在最後）

// 價格表分頁 → 分類（分類以價格表為準，因為「除濕機」在型號規則裡沒有前綴）
const SHEET_TO_CAT = {
  "影音商品": "電視", "冰箱": "冰箱", "冷凍櫃": "冷凍櫃",
  "洗乾衣機": "洗衣機", "除濕機": "除濕機", "小家電": "小家電",
};
// 各分類的優先順序（送給 AI 的指示，也決定程式排序的第一關）
const CAT_PRIORITY_TEXT = {
  "電視": "尺寸（吋數）最重要，其次是功能，最後才考慮價格",
  "冰箱": "公升數（容量）最重要，其次是功能，最後才考慮價格",
  "冷凍櫃": "公升數（容量）最重要，其次是功能，最後才考慮價格",
  "洗衣機": "公斤數最重要，其次是功能，最後才考慮價格",
  "除濕機": "功能最重要，其次才考慮價格",
  "小家電": "型號最重要（越像越好），其次是功能，最後才考慮價格",
};
const CAT_SIZE_UNIT = { "電視": "吋", "冰箱": "L", "冷凍櫃": "L", "洗衣機": "公斤" };

// 機型所屬分類：先看它在價格表哪個分頁，找不到才用型號前綴判斷
function sheetCategoryOf(model, sheets) {
  const pm = primaryModel(model);
  for (let i = 0; i < sheets.length; i++) {
    const cat = SHEET_TO_CAT[sheets[i].name];
    if (!cat) continue;
    if ((sheets[i].items || []).some(function (it) { return primaryModel(it.model) === pm; })) return cat;
  }
  return invGetCategory(model);
}

// 從機型或規格抓出主要數字：電視抓型號裡的吋數，冰箱/冷凍櫃抓容量 L，洗衣機抓公斤
function sizeOf(cat, model, specs) {
  if (cat === "電視") {
    const m = primaryModel(model).match(/^[A-Z]+-(\d{2,3})/);
    return m ? parseFloat(m[1]) : null;
  }
  if (cat === "冰箱" || cat === "冷凍櫃") {
    const sp = (specs || []).find(function (s) { return /容量/.test(s.label); });
    const m = sp && String(sp.value).match(/(\d+(?:\.\d+)?)\s*L/i);
    return m ? parseFloat(m[1]) : null;
  }
  if (cat === "洗衣機") {
    const sp = (specs || []).find(function (s) { return /公斤/.test(s.label); });
    const m = sp && String(sp.value).match(/(\d+(?:\.\d+)?)/);
    return m ? parseFloat(m[1]) : null;
  }
  return null;
}

// 價格（只用來排序，不會顯示）
function priceNum(model, sheets) {
  const base = queryPriceSingleFromSheets(model, sheets).base;
  const m = String(base || "").replace(/,/g, "").match(/\d+(?:\.\d+)?/);
  return m ? parseFloat(m[0]) : null;
}

// 功能相近度：兩邊規格文字拆成詞後，共同出現的詞越多越相近
function featureTokens(specs) {
  const set = {};
  (specs || []).forEach(function (s) {
    String(s.value).split(/[、，,；;\s\/()（）+]+/).forEach(function (t) {
      t = t.trim();
      if (t.length >= 2) set[t] = true;
    });
  });
  return set;
}
function featureScore(specsA, specsB) {
  const ta = featureTokens(specsA), tb = featureTokens(specsB);
  return Object.keys(ta).filter(function (t) { return tb[t]; }).length;
}

// 候選庫存：群組設定的儲位；若是「台中總貨源」則各儲位加總
async function getAltStockMap(location) {
  const doc = await sampoDb.collection("inventory").doc("current").get();
  const data = doc.exists ? doc.data() : {};
  const locs = location === TC_ALL_CODE ? TC_ALL_LOCATIONS : [location || INV_DEFAULT_LOCATION];
  const map = {};
  locs.forEach(function (loc) {
    getLocationItemsStrict(data, loc).forEach(function (it) {
      const key = normalizeModel(it.model);
      if (!map[key]) map[key] = { model: it.model, stock: 0 };
      map[key].stock += Number(it.stock) || 0;
    });
  });
  return Object.keys(map).map(function (k) { return map[k]; });
}

function commonPrefixLen(a, b) {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n++;
  return n;
}

// 呼叫 Gemini 取得純文字回答（不含思考過程）；失敗回傳空字串
async function askGeminiText(systemPrompt, userContent) {
  try {
    const res = await fetchWithTimeout(GEMINI_API + "?key=" + GEMINI_API_KEY, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: "user", parts: [{ text: userContent }] }],
        generationConfig: {
          maxOutputTokens: 1024,
          thinkingConfig: { thinkingLevel: "low", includeThoughts: false },
        },
      }),
    });
    if (!res.ok) {
      console.error("Gemini alt failed: " + res.status + " " + (await res.text()));
      return "";
    }
    const data = await res.json();
    const cand = data.candidates && data.candidates[0];
    const parts = (cand && cand.content && cand.content.parts) || [];
    return parts
      .filter(function (p) { return !p.thought && p.text; })
      .map(function (p) { return p.text; })
      .join("")
      .trim();
  } catch (e) {
    console.error("askGeminiText error:", e);
    return "";
  }
}

// 依分類優先順序排序候選（程式決定順序，AI 不改順序）
function rankCandidates(cat, tKey, tSpecs, tNum, tPrice, pool, sheets) {
  const usesSize = (cat in CAT_SIZE_UNIT) && tNum !== null;
  const scored = pool.map(function (it) {
    const specs = queryFeaturesSingleFromSheets(it.model, sheets, []).specs || [];
    const num = (cat in CAT_SIZE_UNIT) ? sizeOf(cat, it.model, specs) : null;
    const price = priceNum(it.model, sheets);
    return {
      model: it.model,
      stock: it.stock,
      specs: specs,
      num: num,
      numDiff: (usesSize && num !== null) ? Math.abs(num - tNum) : ALT_BIG,
      modelSim: commonPrefixLen(normalizeModel(it.model), tKey),
      feat: featureScore(tSpecs, specs),
      priceGap: (tPrice !== null && price !== null) ? Math.abs(price - tPrice) : ALT_BIG,
    };
  });
  const byPrice = function (a, b) { return a.priceGap - b.priceGap; };
  if (cat === "小家電") {
    scored.sort(function (a, b) { return (b.modelSim - a.modelSim) || (b.feat - a.feat) || byPrice(a, b); });
  } else if (usesSize) {
    scored.sort(function (a, b) { return (a.numDiff - b.numDiff) || (b.feat - a.feat) || byPrice(a, b); });
  } else {
    scored.sort(function (a, b) { return (b.feat - a.feat) || (b.modelSim - a.modelSim) || byPrice(a, b); });
  }
  return scored;
}

// 回傳推薦文字（多行）；沒有候選、AI 判定沒有合適的、或沒設定金鑰時回傳空字串。不會丟出例外。
async function buildAlternatives(targetModel, location) {
  if (!GEMINI_API_KEY) return "";

  const pdoc = await sampoDb.collection("priceList").doc("current").get();
  const sheets = pdoc.exists ? (pdoc.data().sheets || []) : [];
  const cat = sheetCategoryOf(targetModel, sheets);
  const tKey = normalizeModel(targetModel);

  const stockMap = await getAltStockMap(location);
  const pool = stockMap.filter(function (it) {
    return it.stock > 0 && normalizeModel(it.model) !== tKey && sheetCategoryOf(it.model, sheets) === cat;
  });
  if (pool.length === 0) return "";

  const tSpecs = queryFeaturesSingleFromSheets(targetModel, sheets, []).specs || [];
  const tNum = (cat in CAT_SIZE_UNIT) ? sizeOf(cat, targetModel, tSpecs) : null;
  const tPrice = priceNum(targetModel, sheets);
  const cands = rankCandidates(cat, tKey, tSpecs, tNum, tPrice, pool, sheets).slice(0, ALT_POOL_SIZE);

  const specText = function (specs) {
    return specs.map(function (s) { return s.label + "：" + s.value; }).join("；");
  };
  const numNote = function (num) {
    return (cat in CAT_SIZE_UNIT && num !== null) ? "（" + CAT_SIZE_UNIT[cat] + "：" + num + "）" : "";
  };
  const targetText =
    numNote(tNum) + (tSpecs.length ? specText(tSpecs) : "（價格表沒有這個型號的規格資料）");
  const picked = cands.slice(0, ALT_PICK_COUNT);  // 排序前幾名 = 推薦結果，AI 不能改順序
  const candText = picked
    .map(function (c, i) {
      return (i + 1) + ". " + c.model + numNote(c.num) + "｜" + (c.specs.length ? specText(c.specs) : "（沒有規格資料）");
    })
    .join("\n");

  const priority = CAT_PRIORITY_TEXT[cat] || "型號與功能相近最重要";
  const system =
    "你是聲寶家電的商品顧問。使用者查詢的機型目前沒有庫存。" +
    "判斷相近程度的優先順序：" + priority + "。" +
    "下面的推薦機型已依此順序排好，你的工作是為每一款寫一句推薦理由（說明哪裡接近），不要改變順序或增減機型。" +
    "嚴格規定：不可提到任何價格或金額；每款一行，格式為「型號｜一句話理由（30字內）」；" +
    "不要編號、不要markdown符號、不要其他說明文字。如果這些機型都明顯不適合，只輸出 NONE。";
  const user =
    "查詢機型：" + targetModel + "\n查詢機型規格：" + targetText +
    "\n\n候選機型（型號｜規格）：\n" + candText;

  const raw = await askGeminiText(system, user);
  if (raw && /^NONE/i.test(raw.trim())) return "";

  // 解析 AI 的理由；只接受推薦清單內的型號，理由不可含價格
  const reasons = {};
  raw.split("\n").forEach(function (line) {
    const parts = line.split("｜");
    if (parts.length < 2) return;
    const pm = parts[0].replace(/^[\s\-\d\.、]+/, "").trim();
    const c = picked.find(function (x) { return normalizeModel(x.model) === normalizeModel(pm); });
    if (!c) return;
    const reason = parts.slice(1).join("｜").trim();
    if (/元|\$|價格|批價|特促/.test(reason)) return;
    reasons[c.model] = reason;
  });

  // 沒有 AI 理由（失敗或格式不對）時，由程式產生理由
  const top = picked.map(function (c) {
    const fallback = (cat in CAT_SIZE_UNIT && c.num !== null && tNum !== null)
      ? CAT_SIZE_UNIT[cat] + "相近（" + c.num + "）"
      : "型號與功能相近";
    return { c: c, reason: reasons[c.model] || fallback };
  });
  if (top.length === 0) return "";
  return top
    .map(function (p, i) {
      return (i + 1) + ". " + p.c.model + "（目前 " + p.c.stock + " 台）\n　" + p.reason;
    })
    .join("\n");
}

// ── 對外庫存 API（金鑰 + 儲位權限）──────────────────────────────
// 金鑰存在 Firestore apiKeys 集合，只存 SHA-256 雜湊，不存明文。
// 每把金鑰的 locations 欄位是允許的儲位清單，伺服器端強制檢查，不允許的儲位直接回 403。
function hashApiKey(token) {
  return crypto.createHash("sha256").update(String(token)).digest("hex");
}

async function findApiKeyDoc(token) {
  const snap = await sampoDb.collection("apiKeys").where("keyHash", "==", hashApiKey(token)).limit(1).get();
  if (snap.empty) return null;
  return { id: snap.docs[0].id, data: snap.docs[0].data() };
}

// 只回傳功能規格（label：value），絕不包含價格欄位
function apiFeatureText(specs) {
  return (specs || []).map(function (s) { return s.label + "：" + s.value; }).join("；");
}

exports.inventoryApi = onRequest({ region: "asia-east1" }, async (req, res) => {
  // CORS：允許網頁跨網域呼叫（金鑰在標頭，不依賴 Cookie，所以安全）
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
  if (req.method === "OPTIONS") {
    res.status(204).send("");
    return;
  }
  if (req.method !== "GET") {
    res.status(405).json({ ok: false, error: "Method not allowed，請使用 GET" });
    return;
  }

  const authHeader = req.headers.authorization || "";
  const token = authHeader.indexOf("Bearer ") === 0 ? authHeader.slice(7).trim() : "";
  if (!token) {
    res.status(401).json({ ok: false, error: "缺少金鑰，請在 Authorization 標頭帶入 Bearer 金鑰" });
    return;
  }

  let found;
  try {
    found = await findApiKeyDoc(token);
  } catch (e) {
    console.error("inventoryApi key lookup error:", e);
    res.status(500).json({ ok: false, error: "伺服器錯誤" });
    return;
  }
  if (!found || found.data.enabled !== true) {
    res.status(401).json({ ok: false, error: "金鑰無效或已停用" });
    return;
  }

  const allowed = Array.isArray(found.data.locations) ? found.data.locations : [];
  const want = req.query.location ? String(req.query.location).trim() : "";
  if (want && allowed.indexOf(want) === -1) {
    res.status(403).json({ ok: false, error: "此金鑰沒有儲位 " + want + " 的權限" });
    return;
  }
  const targets = want ? [want] : allowed;

  try {
    const invDoc = await sampoDb.collection("inventory").doc("current").get();
    const inv = invDoc.exists ? invDoc.data() : {};
    const pdoc = await sampoDb.collection("priceList").doc("current").get();
    const sheets = pdoc.exists ? (pdoc.data().sheets || []) : [];

    const byLoc = {};
    targets.forEach(function (loc) {
      byLoc[loc] = getLocationItemsStrict(inv, loc).map(function (it) {
        const specs = queryFeaturesSingleFromSheets(it.model, sheets, []).specs || [];
        return {
          model: it.model,
          category: it.category || invGetCategory(it.model),
          stock: Number(it.stock) || 0,
          features: apiFeatureText(specs),
        };
      });
    });

    // 最後使用時間（盡力而為，失敗不影響回應）
    sampoDb.collection("apiKeys").doc(found.id)
      .update({ lastUsedAt: taipeiNowText() })
      .catch(function () {});

    const body = { ok: true, updatedAt: inv.updatedAt || null };
    if (want) {
      body.location = want;
      body.items = byLoc[want] || [];
    } else {
      body.locations = byLoc;
    }
    res.status(200).json(body);
  } catch (e) {
    console.error("inventoryApi error:", e);
    res.status(500).json({ ok: false, error: "讀取庫存失敗" });
  }
});

exports.uploadAnnouncementFile = onRequest({ region: "asia-east1" }, async (req, res) => {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");

  if (req.method === "OPTIONS") {
    res.status(204).send("");
    return;
  }
  if (req.method !== "POST") {
    res.status(405).send("Method not allowed");
    return;
  }

  const authHeader = req.headers.authorization || "";
  const idToken = authHeader.indexOf("Bearer ") === 0 ? authHeader.slice(7) : "";
  if (!idToken) {
    res.status(401).json({ ok: false, error: "missing token" });
    return;
  }

  try {
    await sampoApp.auth().verifyIdToken(idToken);
  } catch (e) {
    res.status(401).json({ ok: false, error: "invalid token" });
    return;
  }

  const fileName = req.body && req.body.fileName ? String(req.body.fileName) : "file";
  const contentType = req.body && req.body.contentType ? String(req.body.contentType) : "application/octet-stream";
  const dataBase64 = req.body && req.body.dataBase64 ? String(req.body.dataBase64) : "";

  if (!dataBase64) {
    res.status(400).json({ ok: false, error: "missing file data" });
    return;
  }

  try {
    const buffer = Buffer.from(dataBase64, "base64");
    // 限制單檔大小 8MB，避免超出 Cloud Functions 請求大小限制
    if (buffer.length > 8 * 1024 * 1024) {
      res.status(400).json({ ok: false, error: "檔案過大，請控制在 8MB 以內" });
      return;
    }

    const bucket = admin.storage().bucket();
    const safeName = fileName.replace(/[^a-zA-Z0-9._-]/g, "_");
    const filePath = "announcements/" + Date.now() + "_" + safeName;
    const file = bucket.file(filePath);
    await file.save(buffer, { contentType: contentType, resumable: false });

    const encodedPath = encodeURIComponent(filePath);
    const url =
      "https://firebasestorage.googleapis.com/v0/b/" +
      bucket.name +
      "/o/" +
      encodedPath +
      "?alt=media";

    res.status(200).json({ ok: true, url: url });
  } catch (e) {
    console.error("uploadAnnouncementFile error:", e);
    res.status(500).json({ ok: false, error: "上傳失敗" });
  }
});

exports.leaveGroupNow = onRequest({ region: "asia-east1" }, async (req, res) => {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");

  if (req.method === "OPTIONS") {
    res.status(204).send("");
    return;
  }
  if (req.method !== "POST") {
    res.status(405).send("Method not allowed");
    return;
  }

  const authHeader = req.headers.authorization || "";
  const idToken = authHeader.indexOf("Bearer ") === 0 ? authHeader.slice(7) : "";
  if (!idToken) {
    res.status(401).json({ ok: false, error: "missing token" });
    return;
  }

  try {
    await sampoApp.auth().verifyIdToken(idToken);
  } catch (e) {
    res.status(401).json({ ok: false, error: "invalid token" });
    return;
  }

  const groupId = req.body && req.body.groupId ? String(req.body.groupId) : "";
  if (!groupId) {
    res.status(400).json({ ok: false, error: "missing groupId" });
    return;
  }

  try {
    await pushMessage(groupId, [
      textMsg("此群組已被管理員移除使用權限，我先退出囉。"),
    ]);
    await leaveGroup(groupId);
    await clearGroupPending(groupId);
    res.status(200).json({ ok: true });
  } catch (e) {
    console.error("leaveGroupNow error:", e);
    res.status(500).json({ ok: false, error: "退出失敗" });
  }
});

exports.sendAnnouncement = onRequest({ region: "asia-east1" }, async (req, res) => {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");

  if (req.method === "OPTIONS") {
    res.status(204).send("");
    return;
  }
  if (req.method !== "POST") {
    res.status(405).send("Method not allowed");
    return;
  }

  const authHeader = req.headers.authorization || "";
  const idToken = authHeader.indexOf("Bearer ") === 0 ? authHeader.slice(7) : "";
  if (!idToken) {
    res.status(401).json({ ok: false, error: "missing token" });
    return;
  }

  try {
    await sampoApp.auth().verifyIdToken(idToken);
  } catch (e) {
    res.status(401).json({ ok: false, error: "invalid token" });
    return;
  }

  const text = (req.body && req.body.text ? String(req.body.text) : "").trim();
  const fileUrl = req.body && req.body.fileUrl ? String(req.body.fileUrl) : "";
  const fileType = req.body && req.body.fileType ? String(req.body.fileType) : "";

  if (!text && !fileUrl) {
    res.status(400).json({ ok: false, error: "empty announcement" });
    return;
  }

  const messages = [];
  if (fileType === "image" && fileUrl) {
    messages.push({ type: "image", originalContentUrl: fileUrl, previewImageUrl: fileUrl });
  }
  if (text) {
    messages.push(textMsg(text));
  }
  if (fileType !== "image" && fileUrl) {
    messages.push(textMsg("附件下載連結：\n" + fileUrl));
  }

  const pushMessages = messages.slice(0, 5);

  let groupIds = [];
  try {
    const snap = await sampoDb.collection("allowedGroups").get();
    snap.forEach(function (doc) {
      groupIds.push(doc.id);
    });
  } catch (e) {
    console.error("讀取白名單失敗:", e);
    res.status(500).json({ ok: false, error: "讀取白名單失敗" });
    return;
  }

  let successCount = 0;
  for (let i = 0; i < groupIds.length; i++) {
    try {
      const r = await fetch("https://api.line.me/v2/bot/message/push", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + LINE_CHANNEL_ACCESS_TOKEN,
        },
        body: JSON.stringify({ to: groupIds[i], messages: pushMessages }),
      });
      if (r.ok) {
        successCount++;
      } else {
        const errText = await r.text();
        console.error("push failed for group " + groupIds[i] + ": " + errText);
      }
    } catch (e) {
      console.error("push error for group " + groupIds[i], e);
    }
  }

  res.status(200).json({ ok: true, total: groupIds.length, success: successCount });
});

exports.lineWebhook = onRequest({ region: "asia-east1", memory: "512MiB", timeoutSeconds: 180 }, async (req, res) => {
  const signature = req.headers["x-line-signature"];
  const rawBody = req.rawBody;

  if (!signature || !verifySignature(rawBody, signature)) {
    console.error("Signature mismatch");
    res.status(401).send("invalid signature");
    return;
  }

  const events = req.body.events || [];
  try {
    await Promise.all(
      events.map(function (event) {
        return handleEvent(event).catch(function (err) {
          console.error("handleEvent error:", err);
        });
      })
    );
  } catch (err) {
    console.error("Webhook top-level error:", err);
  }
  res.status(200).send("OK");
});

async function handleEvent(event) {
  const groupId = event.source.type === "group" ? event.source.groupId : null;
  const userId = event.source.userId;

  if (event.type === "join") {
    if (groupId) {
      const perms = await getGroupPermissions(groupId);
      if (perms) {
        // 已在白名單，清除待設定記錄
        console.log("Bot joined group " + groupId + "（已在白名單，直接可用）");
        await clearGroupPending(groupId);
      } else {
        // 尚未設定白名單：開始計算 2 分鐘寬限時間
        console.log("Bot joined group " + groupId + "（未在白名單，開始 2 分鐘寬限計時）");
        await markGroupJoined(groupId);
      }
    }
    if (event.replyToken) {
      await replyMessage(event.replyToken, [
        textMsg(
          "哈囉!我是聲寶庫存查詢小幫手。\n\n輸入「groupid」可以取得這個群組的 ID,提供給管理員設定白名單。\n※若 2 分鐘內未完成設定,我會自動退出群組。\n\n設定完成後可以這樣查詢:\n查QM-98MI5200（查庫存）\n查ES-B10F功能（查規格）\n查ES-B10F價錢（查批價）\n問ES-B10F適合幾人家庭（AI開放式問答）"
        ),
      ]);
    }
    return;
  }

  if (event.type === "leave") {
    // 被踢出或自行退出時清除記錄
    await clearGroupPending(groupId);
    return;
  }

  if (event.type !== "message") return;

  let text = "";
  if (event.message.type === "text") {
    text = event.message.text.trim();
  } else if (event.message.type === "audio") {
    try {
      const audioRes = await fetchWithTimeout(
        "https://api-data.line.me/v2/bot/message/" + event.message.id + "/content",
        { headers: { Authorization: "Bearer " + LINE_CHANNEL_ACCESS_TOKEN } }, 20000);
      if (!audioRes.ok) return;
      const buf = Buffer.from(await audioRes.arrayBuffer());
      const gRes = await fetchWithTimeout(GEMINI_API + "?key=" + GEMINI_API_KEY, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ contents: [{ parts: [
          { text: "把這段語音逐字轉成文字，只輸出文字。型號如 ES-C14F 請保留英文數字與連字號。" },
          { inlineData: { mimeType: "audio/m4a", data: buf.toString("base64") } },
        ] }] }),
      }, 30000);
      if (!gRes.ok) return;
      const gData = await gRes.json();
      text = (gData?.candidates?.[0]?.content?.parts?.[0]?.text || "").trim();
      if (!text) return;
    } catch (e) { console.error("voice query error:", e); return; }
  } else if (event.message.type === "image" || event.message.type === "file") {
    text = ""; // 圖片/PDF 走轉檔配對，權限檢查在下方
  } else return;

  // 除錯用指令：不受白名單限制，方便取得 ID 來建立白名單
  if (text === "groupid") {
    if (event.replyToken) {
      await replyMessage(event.replyToken, [
        textMsg("這個群組的 ID：\n" + (groupId || "（不是群組，是個人對話）")),
      ]);
    }
    return;
  }

  if (text === "myid") {
    if (event.replyToken) {
      await replyMessage(event.replyToken, [textMsg("你的使用者 ID：\n" + userId)]);
    }
    return;
  }

  // 群組內任何其他訊息：若不在白名單且已超過寬限時間，先退出
  if (groupId) {
    const stillPending = await getGroupPermissions(groupId);
    if (!stillPending) {
      const left = await leaveIfGraceExpired(groupId);
      if (left) return;
    }
  }

  // 其餘查詢指令：僅限白名單群組使用（私訊一律不回應）
  if (!groupId) return;
  const perms = await getGroupPermissions(groupId);
  if (!perms) {
    // 不在白名單：若已超過寬限時間，直接退出群組
    await leaveIfGraceExpired(groupId);
    return;
  }
  // 已在白名單，清掉待設定記錄
  await clearGroupPending(groupId);

  // 轉檔功能：群組需在後台開啟 transfer 權限
  if (event.message.type === "image" || event.message.type === "file") {
    if (perms.transfer) await transfer.handleImage(event, groupId, userId);
    return;
  }
  if (transfer.isTransferText(text) || /^911\d{7}$/.test(text)) {
    if (perms.transfer) await transfer.handleText(event, groupId, userId, text);
    return;
  }

  if (text.indexOf("功能列表") === 0) {
    if (!perms.list) return;
    const keyword = text.slice(4).trim();

    if (!keyword) {
      if (event.replyToken) {
        await replyMessage(event.replyToken, [
          textMsg("請在「功能列表」後面接關鍵字,例如:功能列表EM-43"),
        ]);
      }
      return;
    }

    const matches = await listFeatureModels(keyword);

    if (!event.replyToken) return;

    const displayName = await getDisplayName(groupId, userId);
    const namePrefix = displayName ? displayName + " ，你好！\n" : "";

    if (matches.length === 0) {
      await replyMessage(event.replyToken, [
        textMsg(namePrefix + "價格表資料裡找不到包含「" + keyword + "」的型號"),
      ]);
      return;
    }

    await replyMessage(event.replyToken, [
      textMsg(namePrefix + "找到 " + matches.length + " 筆\n\n" + matches.slice(0, 40).join("\n")),
    ]);
    return;
  }

  if (text.indexOf("列表") === 0) {
    if (!perms.list) return;
    const keyword = text.slice(2).trim();

    if (!keyword) {
      if (event.replyToken) {
        await replyMessage(event.replyToken, [
          textMsg("請在「列表」後面接關鍵字,例如:列表冷氣 或 列表AW"),
        ]);
      }
      return;
    }

    const matches = await listModels(keyword, perms.location);

    if (!event.replyToken) return;

    const displayName = await getDisplayName(groupId, userId);
    const namePrefix = displayName ? displayName + " ，你好！\n\n" : "";

    if (matches.length === 0) {
      await replyMessage(event.replyToken, [
        textMsg(namePrefix + "找不到包含「" + keyword + "」的型號"),
      ]);
      return;
    }

    const lines = matches.map(function (it) {
      return it.model + "：" + it.stock;
    });

    const chunkSize = 40;
    const chunks = [];
    for (let i = 0; i < lines.length; i += chunkSize) {
      chunks.push(lines.slice(i, i + chunkSize));
    }

    const limitedChunks = chunks.slice(0, 5);
    const messages = limitedChunks.map(function (chunk, idx) {
      const header =
        (idx === 0 ? namePrefix : "") +
        "找到 " +
        matches.length +
        " 筆" +
        (chunks.length > 1
          ? "（" + (idx + 1) + "/" + limitedChunks.length + "）"
          : "") +
        "\n\n";
      return textMsg(header + chunk.join("\n"));
    });

    await replyMessage(event.replyToken, messages);
    return;
  }

  // 自然語言查詢：不需固定格式，例如「ES-B10F 還有貨嗎」「ES-B10F多少錢」
  // 只在訊息含型號樣式與查詢關鍵字時轉換成既有指令，查詢邏輯不變。
  if (!/^(查|問|列表|功能列表|groupid|myid)/.test(text)) {
    const modelMatch = text.match(/[A-Za-z]{1,4}[- ]?[A-Za-z0-9]{2,}[-A-Za-z0-9]*/);
    if (modelMatch) {
      const model = modelMatch[0].replace(/\s+/g, "");
      if (/(多少錢|價錢|價格|批價|特促)/.test(text)) text = "查" + model + "價錢";
      else if (/(功能|規格|尺寸|容量|耗電)/.test(text)) text = "查" + model + "功能";
      else if (/(庫存|有貨|沒貨|還有|幾台|數量)/.test(text)) text = "查" + model;
    }
  }

  // AI 開放式問答：問[問題]，例如「問ES-B10F適合幾人家庭」「問小家庭適合哪台冰箱」
  if (text.charAt(0) === "問") {
    if (!perms.ai) return;
    const question = text.slice(1).trim();

    if (!question) {
      if (event.replyToken) {
        await replyMessage(event.replyToken, [
          textMsg("請在「問」後面接你的問題,例如:問ES-B10F適合幾人家庭"),
        ]);
      }
      return;
    }

    const context = await buildAiContext(question);
    const answer = await askGemini(question, context);

    if (!event.replyToken) return;

    const displayName = await getDisplayName(groupId, userId);
    const namePrefix = displayName ? displayName + " ，你好！\n\n" : "";

    await replyMessage(event.replyToken, [textMsg(namePrefix + answer)]);
    return;
  }

  // 支援「價錢」「價格」「多少錢」三種說法
  const priceSuffix = ["價錢", "價格", "多少錢"].find(function (s) {
    return text.charAt(0) === "查" && text.slice(-s.length) === s;
  });

  if (priceSuffix) {
    if (!perms.price) return;
    const modelRaw = text.slice(1, -priceSuffix.length).trim();

    if (!modelRaw) {
      if (event.replyToken) {
        await replyMessage(event.replyToken, [
          textMsg("請在「查」和「價錢」中間輸入型號,例如:查ES-B10F價錢\n(也可以用「價格」或「多少錢」)"),
        ]);
      }
      return;
    }

    const results = await queryPrice(modelRaw);

    if (!event.replyToken) return;

    const displayName = await getDisplayName(groupId, userId);
    const namePrefix = displayName ? displayName + " ，你好！\n" : "";

    if (results.length === 1) {
      const result = results[0];
      if (!result.found && result.retired) {
        await replyMessage(event.replyToken, [
          textMsg(namePrefix + result.model + " 已不在最新價格表，沒有價格資料，請洽業務"),
        ]);
      } else if (!result.found) {
        await replyMessage(event.replyToken, [
          textMsg(namePrefix + result.model + " 查無此型號的價格資料,請確認型號是否正確"),
        ]);
      } else if (!result.base) {
        await replyMessage(event.replyToken, [
          textMsg(namePrefix + result.model + " 目前沒有登記批價"),
        ]);
      } else {
        await replyMessage(event.replyToken, [
          textMsg(
            namePrefix + result.model + "\n批價：" + result.base +
            (result.promo ? "\n本月特促：" + result.promo : "")
          ),
        ]);
      }
    } else {
      const lines = results.map(function (result) {
        if (!result.found && result.retired) {
          return result.model + "：已不在最新價格表，沒有價格資料，請洽業務";
        }
        if (!result.found) {
          return result.model + "：查無此型號的價格資料";
        }
        if (!result.base) {
          return result.model + "：目前沒有登記批價";
        }
        return result.model + "　批價：" + result.base +
          (result.promo ? "　本月特促：" + result.promo : "");
      });
      await replyMessage(event.replyToken, [
        textMsg(namePrefix + lines.join("\n")),
      ]);
    }
    return;
  }

  if (text.charAt(0) === "查" && text.slice(-2) === "功能") {
    if (!perms.feature) return;
    const modelRaw = text.slice(1, -2).trim();

    if (!modelRaw) {
      if (event.replyToken) {
        await replyMessage(event.replyToken, [
          textMsg("請在「查」和「功能」中間輸入型號,例如:查ES-B10F功能"),
        ]);
      }
      return;
    }

    const results = await queryFeatures(modelRaw);

    if (!event.replyToken) return;

    const displayName = await getDisplayName(groupId, userId);
    const namePrefix = displayName ? displayName + " ，你好！\n" : "";

    if (results.length === 1) {
      const result = results[0];
      if (!result.found) {
        await replyMessage(event.replyToken, [
          textMsg(namePrefix + result.model + " 查無此型號的功能資料,請確認型號是否正確"),
        ]);
      } else if (result.specs.length === 0) {
        await replyMessage(event.replyToken, [
          textMsg(namePrefix + result.model + " 目前沒有登記功能規格資料"),
        ]);
      } else {
        const lines = result.specs.map(function (sp) {
          return sp.label + "：" + sp.value;
        });
        const retiredNote = result.retired ? "\n\n※此型號已不在最新價格表，規格僅供參考" : "";
        await replyMessage(event.replyToken, [
          textMsg(namePrefix + result.model + " 功能規格\n\n" + lines.join("\n") + retiredNote),
        ]);
      }
    } else {
      // AU/AM 或 RAU/RAM 這種合併寫法：拆成多筆分別顯示
      const blocks = results.map(function (result) {
        if (!result.found) {
          return result.model + "：查無此型號的功能資料";
        }
        if (result.specs.length === 0) {
          return result.model + "：目前沒有登記功能規格資料";
        }
        const lines = result.specs.map(function (sp) {
          return "　" + sp.label + "：" + sp.value;
        });
        const retiredNote = result.retired ? "\n　※此型號已不在最新價格表，規格僅供參考" : "";
        return result.model + " 功能規格\n" + lines.join("\n") + retiredNote;
      });
      await replyMessage(event.replyToken, [
        textMsg(namePrefix + blocks.join("\n\n")),
      ]);
    }
    return;
  }

  if (text.charAt(0) === "查") {
    if (!perms.stock) return;
    const modelRaw = text.slice(1).trim();

    if (!modelRaw) {
      if (event.replyToken) {
        await replyMessage(event.replyToken, [
          textMsg("請在「查」後面接完整型號,例如:查QM-98MI5200"),
        ]);
      }
      return;
    }

    // 台中總貨源：同時列出多個儲位各自的庫存
    if (perms.location === TC_ALL_CODE) {
      const multi = await queryStockMulti(modelRaw);

      if (!event.replyToken) return;

      const multiName = await getDisplayName(groupId, userId);
      const multiPrefix = multiName ? multiName + " ，你好！\n" : "";
      const multiWarning = "\n\n※庫存10個以下需跟業務確認\n※無庫存也可以詢問業務";

      const blocks = multi.map(function (r) {
        if (!r.found) {
          return r.model + " 查無此型號,請確認型號是否正確";
        }
        const lines = r.per.map(function (p) {
          return p.loc + "：" + p.stock + "台";
        });
        return r.model + "\n" + lines.join("\n");
      });

      let multiAlt = "";
      if (multi.length === 1 && multi[0].found && multi[0].total === 0) {
        const a = await buildAlternatives(multi[0].model, perms.location).catch(function (e) {
          console.error("buildAlternatives error:", e);
          return "";
        });
        if (a) multiAlt = "\n\n🔁 相近推薦（同分類、目前有庫存）：\n" + a;
      }

      // 順序：庫存 → ※提醒 → 相近推薦
      await replyMessage(event.replyToken, [
        textMsg(multiPrefix + blocks.join("\n\n") + multiWarning + multiAlt),
      ]);

      // 低庫存通知（目前開關關閉）：以各儲位合計數量判斷
      const lowMulti = multi
        .filter(function (r) {
          return r.found && r.total <= 10;
        })
        .map(function (r) {
          return { model: r.model, stock: r.total };
        });
      if (lowMulti.length > 0) {
        notifyLowStock(groupId, multiName, lowMulti, "台中總貨源").catch(function (err) {
          console.error("notifyLowStock error:", err);
        });
      }
      return;
    }

    const results = await queryStock(modelRaw, perms.location);

    if (!event.replyToken) return;

    const displayName = await getDisplayName(groupId, userId);
    const namePrefix = displayName ? displayName + " ，你好！\n" : "";
    const warning = "\n\n※庫存10個以下需跟業務確認\n※無庫存也可以詢問業務";

    if (results.length === 1) {
      const result = results[0];
      if (!result.found) {
        await replyMessage(event.replyToken, [
          textMsg(namePrefix + result.model + " 查無此型號,請確認型號是否正確"),
        ]);
      } else if (result.stock > 0) {
        await replyMessage(event.replyToken, [
          textMsg(
            namePrefix + result.model + " 目前有貨\n庫存量:" + result.stock + warning
          ),
        ]);
      } else {
        const alt = await buildAlternatives(result.model, perms.location).catch(function (e) {
          console.error("buildAlternatives error:", e);
          return "";
        });
        const altText = alt ? "\n\n🔁 相近推薦（同分類、目前有庫存）：\n" + alt : "";
        // 順序：庫存 → ※提醒 → 相近推薦
        await replyMessage(event.replyToken, [
          textMsg(
            namePrefix + result.model + " 目前沒貨\n庫存量:0" + warning + altText
          ),
        ]);
      }
    } else {
      // AU/AM 這種合併寫法：拆成多筆分別顯示
      const lines = results.map(function (result) {
        if (!result.found) {
          return result.model + "：查無此型號";
        }
        return result.model + "：" + result.stock + "台";
      });
      await replyMessage(event.replyToken, [
        textMsg(namePrefix + lines.join("\n") + warning),
      ]);
    }

    // 低庫存（含無庫存）自動通知管理員
    const lowStockResults = results.filter(function (r) {
      return r.found && r.stock <= 10;
    });
    if (lowStockResults.length > 0) {
      notifyLowStock(groupId, displayName, lowStockResults, perms.location).catch(function (err) {
        console.error("notifyLowStock error:", err);
      });
    }
  }
}
