// ── 轉檔功能（消退 / 甲轉甲 / 甲轉乙）────────────────────────────
// 群組內送指令文字 + 圖片（機型/數量，順序不限，同一人 5 分鐘內配對）。
// 六種指令格式（Lin 2026-12-29 定義）：
//   當月消退：慶全消退 / 911開頭： / 退貨原因： / 服務中心： / 贈品1：
//     → ZR05-慶全消退.xlsx
//   跨月消退：高沅消退 / 911開頭： / 退貨原因： / 服務中心： / 贈品1：
//     → ZR01-高沅消退.xlsx（911 可不填）
//   當月-甲轉乙 / 轉出： / 轉入： / 911單號（必填）： / 贈品1：
//     → 甲轉乙-出轉入-當月-轉出/轉入-MMDD.xlsx（兩檔）
//   跨月-甲轉乙（911 可不填）→ 同上跨月
//   跨月-甲轉甲 / 轉出/轉入： / 贈品1：
//     → 甲轉甲-店自轉-跨月-轉出/轉入-MMDD.xlsx（兩檔）
//   當月-甲轉甲 / 轉出/轉入： / 911單號（必填）： / 贈品1：
//     → 甲轉甲-店自轉-當月-轉出/轉入-MMDD.xlsx（兩檔）
// 舊單行格式仍支援：申請甲轉乙-慶全轉國欽-跨月-轉出-1229（只產該方向一檔）
// 範本與代號對照表在 sampo Firestore settings，由 Sampo 後台維護；
// 群組需在後台開啟 permissions.transfer（預設關閉）。
// 產出上傳 Storage 回傳下載連結（LINE 無法直接傳 Excel 附件）。

const SESSION_TTL_MS = 5 * 60 * 1000;
const OLD_CMD_RE = /^申請(甲轉乙|甲轉甲)-(.+?)轉(.+?)-(當月|跨月)-(轉出|轉入)-(\d{4})$/;
const RETURN_REASONS = {
  "當區拒收": 303, "新品退(限當地)": 305, "新品退": 305, "商品不良": 307,
  "跨區指送拒收": 308, "逾時拒收": 310, "分期(退貨)": 313, "分期": 313,
  "獎勵(退貨)": 314, "獎勵": 314, "當天辦退": 315, "新品不良": 307,
};

function field(text, labels) {
  for (const label of labels) {
    const re = new RegExp(label + "[^：:\\n]*[：:][ \\t]*([^\\n]*)");
    const m = re.exec(text);
    if (m) return m[1].trim();
  }
  return "";
}

function todayCode() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Taipei", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date());
  const mm = parts.find((p) => p.type === "month").value;
  const dd = parts.find((p) => p.type === "day").value;
  return mm + dd;
}

function parseTransferCommand(text) {
  const t = (text || "").trim();
  const old = OLD_CMD_RE.exec(t);
  if (old) {
    return {
      kind: old[1], fromName: old[2].trim(), toName: old[3].trim(),
      period: old[4], direction: old[5], dateCode: old[6],
      doc911: "", gift1: "", reason: "", serviceCenter: "",
    };
  }
  const gift1 = field(t, ["贈品1"]).toUpperCase();
  const doc911 = field(t, ["911開頭", "911單號"]).replace(/\D/g, "");

  let m = /^(當月|跨月)消退[：:]\s*(.+?)(?:消退)?\s*$/m.exec(t);
  if (m) {
    return {
      kind: "消退", period: m[1], fromName: m[2].trim(), toName: "",
      direction: "", dateCode: todayCode(), doc911: doc911, gift1: gift1,
      reason: field(t, ["退貨原因"]), serviceCenter: field(t, ["服務中心"]),
    };
  }
  m = /^(當月|跨月)-甲轉乙\s*$/m.exec(t);
  if (m) {
    return {
      kind: "甲轉乙", period: m[1],
      fromName: field(t, ["轉出"]), toName: field(t, ["轉入"]),
      direction: "", dateCode: todayCode(), doc911: doc911, gift1: gift1,
      reason: "", serviceCenter: "",
    };
  }
  m = /^(當月|跨月)-甲轉甲\s*$/m.exec(t);
  if (m) {
    const name = field(t, ["轉出/轉入", "轉出／轉入"]);
    return {
      kind: "甲轉甲", period: m[1], fromName: name, toName: name,
      direction: "", dateCode: todayCode(), doc911: doc911, gift1: gift1,
      reason: "", serviceCenter: "",
    };
  }
  return null;
}

function isTransferText(text) {
  return /^(申請|當月消退|跨月消退|當月-甲轉|跨月-甲轉|機型[：:])/.test((text || "").trim());
}

// 辨識失敗時改打字：每行「機型：SR-XXXX 數量：2」
function parseManualItems(text) {
  const items = [];
  String(text || "").split(/\n/).forEach((line) => {
    const m = /機型[：:]\s*([A-Za-z0-9][A-Za-z0-9\-()]*).*?數量[：:]\s*(\d{1,2})/.exec(line);
    if (m) items.push({ model: m[1].toUpperCase(), qty: parseInt(m[2], 10) });
  });
  return items.filter((it) => it.qty >= 1 && it.qty <= 99);
}

const RECOGNIZE_FAIL_MSG =
  "😅 這次圖片辨識沒成功，檔案還沒產出。可能是辨識服務忙碌，或圖片不夠清楚。\n" +
  "下一步二選一：\n" +
  "1️⃣ 重新傳一次指令＋更清楚的圖片/PDF（機型和數量拍完整、不要反光）\n" +
  "2️⃣ 改打字給我（5 分鐘內，格式如下，多個機型一行一個）：\n" +
  "機型：SR-XXXX 數量：2";

module.exports = function createTransfer(deps) {
  const sampoDb = deps.sampoDb;
  const admin = deps.admin;
  const fetchWithTimeout = deps.fetchWithTimeout;
  const replyMessage = deps.replyMessage;
  const pushMessage = deps.pushMessage;
  const textMsg = deps.textMsg;
  const LINE_CHANNEL_ACCESS_TOKEN = deps.LINE_CHANNEL_ACCESS_TOKEN;
  const GEMINI_API = deps.GEMINI_API;
  const GEMINI_API_KEY = deps.GEMINI_API_KEY;

  function sessionRef(groupId, userId) {
    return sampoDb.collection("transferSessions").doc(groupId + "_" + userId);
  }
  async function reply(event, text) {
    if (event.replyToken) await replyMessage(event.replyToken, [textMsg(text)]);
  }

  // 錯誤日誌（後台「最近錯誤」查看）：只記時間/類型/簡短訊息，
  // 不記經銷商名稱代號、群組或使用者 ID、密鑰。寫入失敗不影響主流程。
  async function logError(type, message) {
    try {
      await sampoDb.collection("errorLogs").add({
        at: Date.now(), type: type, source: "transfer",
        message: String(message || "").substring(0, 200),
      });
    } catch (e) { console.error("logError failed:", e); }
  }

  async function handleText(event, groupId, userId, text) {
    const ref = sessionRef(groupId, userId);
    const snap = await ref.get();
    const sess = snap.exists ? snap.data() : {};
    const now = Date.now();

    if (/^911\d{7}$/.test(text) && sess.awaiting911 && sess.cmd &&
        now - (sess.cmdAt || 0) < SESSION_TTL_MS) {
      await process(event, groupId, userId, sess.cmd, sess.imageId, text, sess.items);
      return;
    }
    // 辨識失敗改打字：先有轉檔指令（5 分鐘內），再傳「機型：… 數量：…」
    if (/^機型[：:]/.test(text)) {
      const manual = parseManualItems(text);
      if (sess.cmd && now - (sess.cmdAt || 0) < SESSION_TTL_MS && manual.length) {
        await reply(event, "收到打字的機型數量，轉檔處理中…");
        await process(event, groupId, userId, sess.cmd, sess.imageId, null, manual, sess.imageMime);
      } else {
        await reply(event,
          "請先傳轉檔指令，再打字提供機型數量，格式：\n機型：SR-XXXX 數量：2\n（多個機型一行一個，指令後 5 分鐘內）");
      }
      return;
    }
    const cmd = parseTransferCommand(text);
    if (!cmd || !cmd.fromName || (cmd.kind === "甲轉乙" && !cmd.toName)) {
      await reply(event,
        "轉檔指令格式範例：\n當月消退：慶全消退\n911開頭：\n退貨原因：\n服務中心：\n贈品1：\n" +
        "或：當月-甲轉乙\n轉出：慶全\n轉入：國欽\n911單號：\n贈品1：\n再傳圖片即可。");
      return;
    }
    await ref.set({ cmd: cmd, cmdAt: now, awaiting911: false }, { merge: true });
    if (sess.imageId && now - (sess.imageAt || 0) < SESSION_TTL_MS) {
      await process(event, groupId, userId, cmd, sess.imageId, null, null, sess.imageMime);
    } else {
      await reply(event, "已收到轉檔指令，請傳圖片或 PDF（機型/數量，5 分鐘內）。");
    }
  }

  async function handleImage(event, groupId, userId) {
    const ref = sessionRef(groupId, userId);
    const snap = await ref.get();
    const sess = snap.exists ? snap.data() : {};
    const now = Date.now();
    const isPdf = event.message.type === "file" &&
      /\.pdf$/i.test(event.message.fileName || "");
    await ref.set({ imageId: event.message.id, imageAt: now,
      imageMime: isPdf ? "application/pdf" : "image/jpeg" }, { merge: true });
    if (sess.cmd && now - (sess.cmdAt || 0) < SESSION_TTL_MS) {
      await reply(event, "收到，轉檔處理中…");
      await process(event, groupId, userId, sess.cmd, event.message.id, null, null, isPdf ? "application/pdf" : "image/jpeg");
    }
  }

  async function downloadLineImage(messageId) {
    const res = await fetchWithTimeout(
      "https://api-data.line.me/v2/bot/message/" + messageId + "/content",
      { headers: { Authorization: "Bearer " + LINE_CHANNEL_ACCESS_TOKEN } }, 30000);
    if (!res.ok) throw new Error("LINE image download " + res.status);
    return Buffer.from(await res.arrayBuffer());
  }

  async function recognizeImage(buf, mime) {
    const prompt =
      "這是聲寶經銷商文件圖片（轉帳同意書或退貨單據）。請辨識表格中的機型與數量，以及文件上若有 911 開頭的 10 碼單號。" +
      "只輸出 JSON，不要 markdown：{\"items\":[{\"model\":\"機型\",\"qty\":數量}],\"doc911\":\"911開頭單號或空字串\"}。" +
      "機型保留英文、數字、連字號與括號；數量是整數。辨識不到不要猜，items 給空陣列。";
    const payload = JSON.stringify({ contents: [{ parts: [
      { text: prompt },
      { inlineData: { mimeType: mime || "image/jpeg", data: buf.toString("base64") } },
    ] }] });
    const apiFor = (m) => GEMINI_API.replace(/models\/[^:]+:/, "models/" + m + ":");
    const attempts = [GEMINI_API, apiFor("gemini-flash-latest"),
      apiFor("gemini-2.5-flash"), GEMINI_API, apiFor("gemini-flash-latest")];
    let res = null, lastErr = null;
    for (let i = 0; i < attempts.length; i++) {
      try {
        res = await fetchWithTimeout(attempts[i] + "?key=" + GEMINI_API_KEY, {
          method: "POST", headers: { "Content-Type": "application/json" }, body: payload,
        }, 45000);
        if (res.ok) break;
        lastErr = new Error("Gemini " + res.status);
        if (res.status < 500 && res.status !== 429) break;
      } catch (e) { lastErr = e; res = null; }
      if (i < attempts.length - 1) await new Promise((r) => setTimeout(r, 3000));
    }
    if (!res || !res.ok) throw lastErr || new Error("Gemini failed");
    const data = await res.json();
    const raw = (data?.candidates?.[0]?.content?.parts?.[0]?.text || "").trim();
    const clean = raw.replace(/^```json\s*/i, "").replace(/```\s*$/, "").trim();
    const parsed = JSON.parse(clean);
    const items = (parsed.items || [])
      .map((it) => ({ model: String(it.model || "").trim().toUpperCase(), qty: parseInt(it.qty, 10) }))
      .filter((it) => it.model && it.qty >= 1 && it.qty <= 99);
    return { items: items, doc911: String(parsed.doc911 || "").trim() };
  }

  async function loadTemplate(key) {
    const metaDoc = await sampoDb.collection("settings").doc("transferTemplate_" + key).get();
    if (!metaDoc.exists) return null;
    const meta = metaDoc.data();
    const parts = [];
    for (let i = 0; i < (meta.chunkCount || 0); i++) {
      const c = await sampoDb.collection("settings")
        .doc("transferTemplate_" + key + "_chunk_" + i).get();
      if (!c.exists) return null;
      parts.push(c.data().data);
    }
    return Buffer.from(parts.join(""), "base64");
  }

  async function loadDealerCodeMap() {
    const doc = await sampoDb.collection("settings").doc("dealerCodes").get();
    return doc.exists && doc.data().map ? doc.data().map : {};
  }

  function orgOf(model) {
    const isMT = /^(MT|TU)/.test(model);
    return { org: isMT ? 2100 : 1100, channel: isMT ? 91 : 11, factory: isMT ? 2110 : 1130, isMT: isMT };
  }

  // 甲轉列（37 欄 A–AK），依範本 zr/zs 公式
  function buildTransferRow(ctx, direction, model) {
    const o = orgOf(model);
    const dealer = direction === "轉出" ? ctx.from : ctx.to;
    const row = new Array(37).fill(null);
    if (direction === "轉出") {
      if (ctx.doc911) row[1] = Number(ctx.doc911);
      row[10] = ctx.sameDealer ? "自轉" : "退轉";
      row[12] = ctx.sameDealer ? 302 : 301;
    } else {
      row[10] = ctx.from.shortName + "轉入";
      row[12] = ctx.sameDealer ? 103 : 102;
      row[22] = 99;
    }
    row[2] = "v";
    row[4] = o.org; row[5] = o.channel; row[6] = 10;
    row[7] = Number(dealer.office) || dealer.office;
    row[8] = Number(dealer.group) || dealer.group;
    row[9] = dealer.code;
    row[26] = model;
    if (ctx.gift1) row[28] = ctx.gift1;
    row[31] = 1;
    row[32] = o.factory;
    row[33] = 4220;
    return row;
  }

  // 消退列，依 zr05/zr01 範本輸入頁+工作表3 公式
  function buildReturnRow(ctx, model) {
    const o = orgOf(model);
    const dealer = ctx.from;
    let storage;
    if (ctx.reason === "商品不良") storage = "S120";
    else storage = ctx.storageByKey[String(o.channel) + String(dealer.office)] || "";
    const row = new Array(37).fill(null);
    if (ctx.period === "當月" && ctx.doc911) row[1] = Number(ctx.doc911);
    row[2] = "v";
    row[4] = o.org; row[5] = o.channel; row[6] = 10;
    row[7] = Number(dealer.office) || dealer.office;
    row[8] = Number(dealer.group) || dealer.group;
    row[9] = dealer.code;
    if (ctx.period === "當月" && o.isMT && ctx.doc911) row[10] = Number(ctx.doc911);
    row[12] = RETURN_REASONS[ctx.reason];
    if (ctx.serviceCenter) row[20] = ctx.serviceCenter;
    row[26] = model;
    if (ctx.gift1) row[28] = ctx.gift1;
    row[31] = 1;
    row[32] = o.factory;
    row[33] = /^\d+$/.test(String(storage)) ? Number(storage) : storage;
    return row;
  }

  async function process(event, groupId, userId, cmd, imageId, doc911Input, cachedItems, imageMime) {
    const ref = sessionRef(groupId, userId);
    try {
      const templateKey = cmd.kind === "消退"
        ? (cmd.period === "當月" ? "ret_current" : "ret_cross")
        : (cmd.period === "當月" ? "transfer_current" : "transfer_cross");
      const templateBuf = await loadTemplate(templateKey);
      if (!templateBuf) {
        await logError("template_missing", "範本未上傳：" + templateKey);
        await pushMessage(groupId, [textMsg( "後台尚未上傳對應範本，請管理員先到 Sampo 後台「轉檔範本」上傳，傳好後再重傳指令＋圖片。")]);
        return;
      }

      let items = cachedItems;
      let doc911 = doc911Input || cmd.doc911 || "";
      if (!items) {
        try {
          const img = await downloadLineImage(imageId);
          const rec = await recognizeImage(img, imageMime);
          items = rec.items;
          if (!doc911) doc911 = rec.doc911;
        } catch (e) {
          console.error("transfer recognize error:", e);
          await logError("recognize_failed", e && e.message || e);
          await pushMessage(groupId, [textMsg(RECOGNIZE_FAIL_MSG)]);
          return;
        }
      }
      if (!items || items.length === 0) {
        await logError("recognize_empty", "辨識不到機型/數量");
        await pushMessage(groupId, [textMsg(RECOGNIZE_FAIL_MSG)]);
        return;
      }
      const totalQty = items.reduce((s, it) => s + it.qty, 0);
      if (totalQty > 100) {
        await logError("qty_over_limit", "數量合計 " + totalQty + " 超過上限");
        await pushMessage(groupId, [textMsg( "辨識數量合計 " + totalQty + " 台，超過上限 100 台。請確認圖片後重傳，或改打字：\n機型：SR-XXXX 數量：2")]);
        return;
      }
      const need911 = cmd.period === "當月";
      if (need911 && !/^911\d{7}$/.test(doc911)) {
        await ref.set({ awaiting911: true, items: items }, { merge: true });
        await pushMessage(groupId, [textMsg( "當月需要 911 開頭單號。請直接打 911 開頭 10 碼單號傳給我（5 分鐘內）。")]);
        return;
      }
      if (cmd.kind === "消退" && !RETURN_REASONS[cmd.reason]) {
        await logError("reason_invalid", "退貨原因不在清單內");
        await pushMessage(groupId, [textMsg( "退貨原因「" + (cmd.reason || "未填") + "」不在清單內，請用：" +
          Object.keys(RETURN_REASONS).filter((k) => k.includes("(") || k.length > 2).join("、") +
          "，修正後重傳指令。")]);
        return;
      }

      const XLSX = require("xlsx");
      const wb = XLSX.read(templateBuf, { type: "buffer" });
      const masterWs = wb.Sheets["經銷商主檔"];
      if (!masterWs) throw new Error("template missing 經銷商主檔");
      const master = XLSX.utils.sheet_to_json(masterWs, { header: 1, defval: "" });
      const byCode = {};
      const storageByKey = {};
      master.slice(1).forEach((r) => {
        if (r[0]) {
          byCode[String(r[0]).trim()] = {
            code: String(r[0]).trim(), name: String(r[1] || ""),
            office: r[2], group: r[3],
          };
          if (r[4]) storageByKey[String(r[0]).trim()] = r[4];
        }
      });

      const codeMap = await loadDealerCodeMap();
      function resolveDealer(name) {
        let code = codeMap[name];
        if (!code) {
          const hits = Object.values(byCode).filter((d) => d.name.startsWith(name));
          if (hits.length === 1) code = hits[0].code;
        }
        if (!code || !byCode[code]) return null;
        const d = byCode[code];
        return Object.assign({}, d, { shortName: d.name.substring(0, 2) });
      }
      const from = resolveDealer(cmd.fromName);
      const to = cmd.kind === "消退" ? from : resolveDealer(cmd.toName);
      if (!from || !to) {
        const missing = [!from && cmd.fromName, !to && cmd.toName].filter(Boolean).join("、");
        await logError("dealer_not_found", "查不到經銷商代號");
        await pushMessage(groupId, [textMsg( "查不到經銷商代號：" + missing + "。請管理員先到 Sampo 後台「經銷商名稱代號對照表」新增，再重傳指令。")]);
        return;
      }

      const ctx = {
        period: cmd.period, from: from, to: to,
        sameDealer: from.code === to.code, doc911: doc911,
        gift1: cmd.gift1, reason: cmd.reason, serviceCenter: cmd.serviceCenter,
        storageByKey: storageByKey,
      };

      // 組輸出檔清單
      const outputs = [];
      if (cmd.kind === "消退") {
        const header = XLSX.utils.sheet_to_json(
          wb.Sheets[wb.SheetNames[0]], { header: 1, defval: null })[0].slice(0, 37);
        const rows = [header];
        items.forEach((it) => { for (let i = 0; i < it.qty; i++) rows.push(buildReturnRow(ctx, it.model)); });
        outputs.push({
          fileName: (cmd.period === "當月" ? "ZR05-" : "ZR01-") + cmd.fromName + "消退.xlsx",
          sheetName: wb.SheetNames[0], rows: rows,
        });
      } else {
        const directions = cmd.direction ? [cmd.direction] : ["轉出", "轉入"];
        directions.forEach((dir) => {
          const headerSheet = dir === "轉出" ? "zr" : "zs";
          const header = XLSX.utils.sheet_to_json(
            wb.Sheets[headerSheet], { header: 1, defval: null })[0].slice(0, 37);
          const rows = [header];
          items.forEach((it) => { for (let i = 0; i < it.qty; i++) rows.push(buildTransferRow(ctx, dir, it.model)); });
          const base = cmd.kind === "甲轉甲"
            ? "甲轉甲-" + cmd.fromName + "自轉-" + cmd.period + "-" + dir + "-" + cmd.dateCode
            : "甲轉乙-" + cmd.fromName + "轉" + cmd.toName + "-" + cmd.period + "-" + dir + "-" + cmd.dateCode;
          const sheetName = wb.SheetNames.find((n) => n.includes("退轉") &&
            (dir === "轉出" ? !n.startsWith("zs") : n.startsWith("zs"))) || "轉檔";
          outputs.push({ fileName: base + ".xlsx", sheetName: sheetName, rows: rows });
        });
      }

      const bucket = admin.storage().bucket();
      const lines = [];
      for (const out of outputs) {
        const outWb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(outWb, XLSX.utils.aoa_to_sheet(out.rows), out.sheetName.substring(0, 31));
        const outBuf = XLSX.write(outWb, { type: "buffer", bookType: "xlsx" });
        const filePath = "transfer/" + Date.now() + "_" + out.fileName.replace(/[^\w.\-]/g, "_");
        await bucket.file(filePath).save(outBuf, {
          contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          metadata: { contentDisposition: "attachment; filename*=UTF-8''" + encodeURIComponent(out.fileName) },
          resumable: false,
        });
        const url = "https://firebasestorage.googleapis.com/v0/b/" + bucket.name +
          "/o/" + encodeURIComponent(filePath) + "?alt=media";
        lines.push(out.fileName + "\n下載：" + url);
      }

      await ref.delete().catch(() => {});
      const summary = items.map((it) => it.model + " × " + it.qty).join("、");
      const dealerLine = cmd.kind === "消退"
        ? cmd.fromName + "(" + from.code + ") 消退"
        : cmd.fromName + "(" + from.code + ") → " + cmd.toName + "(" + to.code + ")";
      await pushMessage(groupId, [textMsg(
        "✅ 轉檔完成\n" + dealerLine + "\n" + summary + "，共 " + totalQty + " 台（一台一列）\n" +
        lines.join("\n"))]);
    } catch (e) {
      console.error("transfer process error:", e);
      await logError("transfer_failed", e && e.message || e);
      await pushMessage(groupId, [textMsg(
        "😅 轉檔這次沒完成，檔案還沒產出。請稍後重新傳一次指令＋圖片；" +
        "如果連續失敗，請把這則訊息截圖給管理員（後台「最近錯誤」會有紀錄）。")]);
    }
  }

  return {
    handleText: handleText, handleImage: handleImage,
    parseTransferCommand: parseTransferCommand, isTransferText: isTransferText,
  };
};
