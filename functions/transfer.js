// ── 轉檔功能（甲轉甲/甲轉乙）────────────────────────────────────
// 流程：群組內送一行指令 + 同意書圖片（順序不限，同一人 5 分鐘內配對）
//   申請甲轉乙-慶全轉國欽-跨月-轉出-1229
// bot 辨識圖片機型/數量、查經銷商代號、依後台範本規則產出 xlsx，
// 上傳 Storage 後回傳下載連結（LINE 無法直接傳 Excel 附件）。
// 範本與代號對照表存放在 sampo Firestore settings 集合，由 Sampo 後台維護。
// 群組需在後台開啟 permissions.transfer 才可使用（預設關閉）。

const SESSION_TTL_MS = 5 * 60 * 1000;
const CMD_RE = /^申請(甲轉乙|甲轉甲)-(.+?)轉(.+?)-(當月|跨月)-(轉出|轉入)-(\d{4})$/;

function parseTransferCommand(text) {
  const m = CMD_RE.exec((text || "").trim());
  if (!m) return null;
  return {
    type: m[1], fromName: m[2].trim(), toName: m[3].trim(),
    period: m[4], direction: m[5], dateCode: m[6],
  };
}

module.exports = function createTransfer(deps) {
  const sampoDb = deps.sampoDb;
  const admin = deps.admin;
  const fetchWithTimeout = deps.fetchWithTimeout;
  const replyMessage = deps.replyMessage;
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

  // 收到指令文字（或補傳的 911 單號）
  async function handleText(event, groupId, userId, text) {
    const ref = sessionRef(groupId, userId);
    const snap = await ref.get();
    const sess = snap.exists ? snap.data() : {};
    const now = Date.now();

    // 補傳 911 單號
    if (/^911\d{7}$/.test(text) && sess.awaiting911 && sess.cmd &&
        now - (sess.cmdAt || 0) < SESSION_TTL_MS) {
      await process(event, groupId, userId, sess.cmd, sess.imageId, text, sess.items);
      return;
    }

    const cmd = parseTransferCommand(text);
    if (!cmd) {
      await reply(event,
        "轉檔指令格式：\n申請甲轉乙-轉出店轉轉入店-跨月-轉出-1229\n" +
        "（甲轉甲/甲轉乙、當月/跨月、轉出/轉入、日期4碼）\n再傳同意書圖片即可。");
      return;
    }
    await ref.set({ cmd: cmd, cmdAt: now, awaiting911: false }, { merge: true });
    if (sess.imageId && now - (sess.imageAt || 0) < SESSION_TTL_MS) {
      await process(event, groupId, userId, cmd, sess.imageId, null, null);
    } else {
      await reply(event, "已收到轉檔指令，請傳同意書圖片（5 分鐘內）。");
    }
  }

  // 收到圖片：只暫存不回覆，避免群組一般照片被打擾；等指令來配對
  async function handleImage(event, groupId, userId) {
    const ref = sessionRef(groupId, userId);
    const snap = await ref.get();
    const sess = snap.exists ? snap.data() : {};
    const now = Date.now();
    await ref.set({ imageId: event.message.id, imageAt: now }, { merge: true });
    if (sess.cmd && now - (sess.cmdAt || 0) < SESSION_TTL_MS) {
      await process(event, groupId, userId, sess.cmd, event.message.id, null, null);
    }
  }

  async function downloadLineImage(messageId) {
    const res = await fetchWithTimeout(
      "https://api-data.line.me/v2/bot/message/" + messageId + "/content",
      { headers: { Authorization: "Bearer " + LINE_CHANNEL_ACCESS_TOKEN } }, 30000);
    if (!res.ok) throw new Error("LINE image download " + res.status);
    return Buffer.from(await res.arrayBuffer());
  }

  async function recognizeImage(buf) {
    const prompt =
      "這是聲寶經銷商轉帳同意書圖片。請辨識表格中的機型與數量，以及文件上若有 911 開頭的 10 碼單號。" +
      "只輸出 JSON，不要 markdown：{\"items\":[{\"model\":\"機型\",\"qty\":數量}],\"doc911\":\"911開頭單號或空字串\"}。" +
      "機型保留英文、數字、連字號與括號；數量是整數。辨識不到的欄位不要猜，items 給空陣列。";
    const res = await fetchWithTimeout(GEMINI_API + "?key=" + GEMINI_API_KEY, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ contents: [{ parts: [
        { text: prompt },
        { inlineData: { mimeType: "image/jpeg", data: buf.toString("base64") } },
      ] }] }),
    }, 60000);
    if (!res.ok) throw new Error("Gemini " + res.status);
    const data = await res.json();
    const raw = (data?.candidates?.[0]?.content?.parts?.[0]?.text || "").trim();
    const clean = raw.replace(/^```json\s*/i, "").replace(/```\s*$/, "").trim();
    const parsed = JSON.parse(clean);
    const items = (parsed.items || [])
      .map((it) => ({ model: String(it.model || "").trim().toUpperCase(), qty: parseInt(it.qty, 10) }))
      .filter((it) => it.model && it.qty >= 1 && it.qty <= 99);
    return { items: items, doc911: String(parsed.doc911 || "").trim() };
  }

  async function loadTemplate(period) {
    const key = period === "當月" ? "transfer_current" : "transfer_cross";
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

  // 依範本公式規則組一列（37 欄 A–AK）
  function buildRow(ctx, model) {
    const isMT = /^(MT|TU)/.test(model);
    const org = isMT ? 2100 : 1100;
    const channel = isMT ? 91 : 11;
    const factory = isMT ? 2110 : 1130;
    const dealer = ctx.direction === "轉出" ? ctx.from : ctx.to;
    const row = new Array(37).fill(null);
    if (ctx.direction === "轉出") {
      if (ctx.doc911) row[1] = Number(ctx.doc911);            // B 參考單號
      row[2] = "v";                                            // C 重複旗標
      row[4] = org; row[5] = channel; row[6] = 10;             // E F G
      row[7] = Number(dealer.office) || dealer.office;         // H 銷售辦公室
      row[8] = Number(dealer.group) || dealer.group;           // I 銷售群組
      row[9] = dealer.code;                                    // J 經銷商代號
      row[10] = ctx.sameDealer ? "自轉" : "退轉";               // K
      row[12] = ctx.sameDealer ? 302 : 301;                    // M 退貨原因
    } else {
      row[2] = "v";
      row[4] = org; row[5] = channel; row[6] = 10;
      row[7] = Number(dealer.office) || dealer.office;
      row[8] = Number(dealer.group) || dealer.group;
      row[9] = dealer.code;
      row[10] = ctx.from.shortName + "轉入";                    // K
      row[12] = ctx.sameDealer ? 103 : 102;                    // M ZS02
      row[22] = 99;                                            // W 出貨類型
    }
    row[26] = model;                                           // AA 機型
    row[31] = 1;                                               // AF 數量（一台一列）
    row[32] = factory;                                         // AG 工廠
    row[33] = 4220;                                            // AH 儲位
    return row;
  }

  async function process(event, groupId, userId, cmd, imageId, doc911Input, cachedItems) {
    const ref = sessionRef(groupId, userId);
    try {
      const templateBuf = await loadTemplate(cmd.period);
      if (!templateBuf) {
        await reply(event, "後台尚未上傳「" + cmd.period + "甲轉甲及甲轉乙」範本，請管理員先到 Sampo 後台上傳。");
        return;
      }

      let items = cachedItems;
      let doc911 = doc911Input || "";
      if (!items) {
        const img = await downloadLineImage(imageId);
        const rec = await recognizeImage(img);
        items = rec.items;
        if (!doc911) doc911 = rec.doc911;
      }
      if (!items || items.length === 0) {
        await reply(event, "圖片辨識不到機型/數量，請確認同意書清晰後重新傳指令+圖片。");
        return;
      }
      const totalQty = items.reduce((s, it) => s + it.qty, 0);
      if (totalQty > 100) {
        await reply(event, "辨識數量合計 " + totalQty + " 台，超過上限，請確認圖片後重傳。");
        return;
      }
      if (cmd.period === "當月" && !/^911\d{7}$/.test(doc911)) {
        await ref.set({ awaiting911: true, items: items }, { merge: true });
        await reply(event, "當月轉檔需要 911 開頭單號，圖片上辨識不到。請直接打 911 開頭 10 碼單號傳給我（5 分鐘內）。");
        return;
      }

      // 解析範本：經銷商主檔 + 輸出表頭
      const XLSX = require("xlsx");
      const wb = XLSX.read(templateBuf, { type: "buffer" });
      const masterWs = wb.Sheets["經銷商主檔"];
      if (!masterWs) throw new Error("template missing 經銷商主檔");
      const master = XLSX.utils.sheet_to_json(masterWs, { header: 1, defval: "" });
      const byCode = {};
      master.slice(1).forEach((r) => {
        if (r[0]) byCode[String(r[0]).trim()] = {
          code: String(r[0]).trim(), name: String(r[1] || ""),
          office: r[2], group: r[3],
        };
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
      const to = resolveDealer(cmd.toName);
      if (!from || !to) {
        const missing = [!from && cmd.fromName, !to && cmd.toName].filter(Boolean).join("、");
        await reply(event, "查不到經銷商代號：" + missing + "。請管理員先到 Sampo 後台「經銷商名稱代號對照表」新增，再重傳指令。");
        return;
      }

      const sameDealer = from.code === to.code;
      const headerSheetName = cmd.direction === "轉出" ? "zr" : "zs";
      const headerWs = wb.Sheets[headerSheetName];
      const header = XLSX.utils.sheet_to_json(headerWs, { header: 1, defval: null })[0].slice(0, 37);

      const ctx = { direction: cmd.direction, from: from, to: to, sameDealer: sameDealer, doc911: doc911 };
      const rows = [header];
      items.forEach((it) => {
        for (let i = 0; i < it.qty; i++) rows.push(buildRow(ctx, it.model));
      });

      const outWb = XLSX.utils.book_new();
      const outWs = XLSX.utils.aoa_to_sheet(rows);
      const sheetName = wb.SheetNames.find((n) => n.includes("退轉") &&
        (cmd.direction === "轉出" ? !n.startsWith("zs") : n.startsWith("zs"))) || "轉檔";
      XLSX.utils.book_append_sheet(outWb, outWs, sheetName.substring(0, 31));
      const outBuf = XLSX.write(outWb, { type: "buffer", bookType: "xlsx" });

      const fileName = cmd.type + "-" + cmd.fromName + "轉" + cmd.toName + "-" +
        cmd.period + "-" + cmd.direction + "-" + cmd.dateCode + ".xlsx";
      const bucket = admin.storage().bucket();
      const filePath = "transfer/" + Date.now() + "_" + fileName.replace(/[^\w.\-]/g, "_");
      await bucket.file(filePath).save(outBuf, {
        contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        metadata: { contentDisposition: "attachment; filename*=UTF-8''" + encodeURIComponent(fileName) },
        resumable: false,
      });
      const url = "https://firebasestorage.googleapis.com/v0/b/" + bucket.name +
        "/o/" + encodeURIComponent(filePath) + "?alt=media";

      await ref.delete().catch(() => {});
      const summary = items.map((it) => it.model + " × " + it.qty).join("、");
      await reply(event,
        "✅ 轉檔完成：" + fileName + "\n" +
        cmd.fromName + "(" + from.code + ") → " + cmd.toName + "(" + to.code + ")\n" +
        summary + "，共 " + totalQty + " 台（一台一列）\n" +
        "下載：" + url);
    } catch (e) {
      console.error("transfer process error:", e);
      await reply(event, "轉檔失敗，請確認指令與圖片後重傳；若持續失敗請聯絡管理員。");
    }
  }

  return { handleText: handleText, handleImage: handleImage, parseTransferCommand: parseTransferCommand };
};
