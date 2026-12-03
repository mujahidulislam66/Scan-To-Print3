/**
 * Project: Scan to Print
 * Developer: Mujahidul Islam (@mujahidulislam66)
 */

const express = require("express");
const cors = require("cors");
const multer = require("multer");
const sqlite3 = require("sqlite3").verbose();
const QRCode = require("qrcode");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const app = express();
app.use(cors());
app.use(express.json());

const APP_NAME = "Scan to Print";
const DEVELOPER_NAME = "Mujahidul Islam";
const DEVELOPER_HANDLE = "@mujahidulislam66";

const PAYMENT_NUMBERS = {
  bkash: process.env.BKASH_NUMBER || "017XXXXXXXX",
  nagad: process.env.NAGAD_NUMBER || "017XXXXXXXX",
  rocket: process.env.ROCKET_NUMBER || "017XXXXXXXX",
};

const PORT = Number(process.env.PORT || 4000);
const BASE_URL = (process.env.BASE_URL || `http://localhost:${PORT}`).replace(/\/+$/, "");
const DEV_SECRET = process.env.DEV_SECRET || "MY_SUPER_DEV_KEY_123";

const UPLOAD_DIR = path.join(__dirname, "uploads");
const QR_DIR = path.join(__dirname, "qrcodes");
const DB_PATH = path.join(__dirname, "print_system.db");

fs.mkdirSync(UPLOAD_DIR, { recursive: true });
fs.mkdirSync(QR_DIR, { recursive: true });

app.use("/upload", express.static(path.join(__dirname, "../customer-page")));
app.use("/dashboard", express.static(path.join(__dirname, "../shop-dashboard")));
app.use("/dev-panel", express.static(path.join(__dirname, "../dev-panel")));
app.use("/qrcodes", express.static(QR_DIR));

const PLANS = {
  "1m": { days: 30, price: 200, label: "1 Month" },
  "3m": { days: 90, price: 500, label: "3 Months" },
  "6m": { days: 180, price: 1100, label: "6 Months" },
  "12m": { days: 365, price: 2000, label: "12 Months" },
};

const TRIAL_DAYS = 3;
const TRIAL_MS = TRIAL_DAYS * 24 * 60 * 60 * 1000;
const db = new sqlite3.Database(DB_PATH);
const shopPrinterListMap = new Map();

function safeUnlink(filePath) {
  if (!filePath) return;
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // ignore file unlink error
  }
}

function formatShopCode(num) {
  return `SH-${String(num).padStart(5, "0")}`;
}

function generateAccessKey() {
  return crypto.randomBytes(12).toString("hex");
}

function normalizePcId(rawPcId) {
  const clean = String(rawPcId || "").trim().toUpperCase();
  return clean || "DEFAULT_PC";
}

function normalizePhone(rawPhone) {
  return String(rawPhone || "").replace(/\D/g, "").trim();
}

function normalizeShopState(shop, callback) {
  const now = Date.now();
  if (
    shop.is_lifetime_free === 0 &&
    shop.subscription_ends_at &&
    shop.subscription_ends_at > 0 &&
    shop.subscription_ends_at <= now
  ) {
    db.run(
      "UPDATE shops SET subscription_ends_at = 0, plan_type = 'TRIAL' WHERE shop_code = ?",
      [shop.shop_code],
      () => {
        shop.subscription_ends_at = 0;
        shop.plan_type = "TRIAL";
        callback(shop);
      }
    );
  } else {
    callback(shop);
  }
}

function checkShopAccessForPc(shop, pcId, callback) {
  normalizeShopState(shop, (s) => {
    const now = Date.now();

    if (s.is_lifetime_free === 1) {
      return callback(null, {
        active: true,
        reason: "developer_free_access",
        planType: "LIFETIME_FREE",
      });
    }

    if (s.subscription_ends_at && s.subscription_ends_at > now) {
      return callback(null, {
        active: true,
        reason: "active_subscription",
        planType: s.plan_type || "PAID",
        expiresAt: s.subscription_ends_at,
      });
    }

    const cleanPc = normalizePcId(pcId || s.last_pc_id);
    db.get(
      "SELECT first_seen_at, trial_ends_at FROM trial_pc_usage WHERE pc_id = ?",
      [cleanPc],
      (err, pcRow) => {
        if (err) return callback(err);

        if (!pcRow) {
          const trialEnds = now + TRIAL_MS;
          db.run(
            "INSERT INTO trial_pc_usage (pc_id, first_shop_code, first_seen_at, trial_ends_at) VALUES (?, ?, ?, ?)",
            [cleanPc, s.shop_code, now, trialEnds],
            (insErr) => {
              if (insErr) return callback(insErr);
              return callback(null, {
                active: true,
                reason: "free_trial",
                planType: "3_DAY_TRIAL",
                pc_id: cleanPc,
                expiresAt: trialEnds,
              });
            }
          );
          return;
        }

        if (pcRow.trial_ends_at > now) {
          return callback(null, {
            active: true,
            reason: "free_trial",
            planType: "3_DAY_TRIAL",
            pc_id: cleanPc,
            expiresAt: pcRow.trial_ends_at,
          });
        }

        return callback(null, {
          active: false,
          reason: "pc_trial_expired_buy_plan",
          planType: "EXPIRED",
          pc_id: cleanPc,
          message: "এই পিসিতে ৩ দিনের ফ্রি ট্রায়াল শেষ হয়েছে। ব্যবহার চালিয়ে যেতে প্ল্যান কিনুন।",
        });
      }
    );
  });
}

function checkUploadAccessForShop(shop, callback) {
  normalizeShopState(shop, (s) => {
    const now = Date.now();

    if (s.is_lifetime_free === 1) {
      return callback(null, { active: true, reason: "developer_free_access" });
    }
    if (s.subscription_ends_at && s.subscription_ends_at > now) {
      return callback(null, { active: true, reason: "active_subscription" });
    }

    if (s.last_pc_id) {
      return checkShopAccessForPc(s, s.last_pc_id, callback);
    }

    if (s.trial_ends_at && s.trial_ends_at > now) {
      return callback(null, { active: true, reason: "free_trial", expiresAt: s.trial_ends_at });
    }

    return callback(null, {
      active: false,
      reason: "subscription_or_trial_expired",
      message: "এই দোকানের ফ্রি ট্রায়াল বা সাবস্ক্রিপশনের মেয়াদ শেষ হয়েছে। প্ল্যান কিনুন।",
    });
  });
}

function findNextSerialShopCode(callback) {
  db.all("SELECT shop_code, owner_phone FROM shops ORDER BY id ASC", [], (err, rows) => {
    if (err) return callback(err);

    const list = Array.isArray(rows) ? rows : [];
    const usedNumbers = new Set();
    let maxNumber = 0;

    for (const r of list) {
      const match = /^SH-(\d+)$/i.exec(String(r.shop_code || "").trim());
      if (match) {
        const num = parseInt(match[1], 10);
        if (num > maxNumber) maxNumber = num;
        if (String(r.owner_phone || "").trim() !== "") {
          usedNumbers.add(num);
        }
      }
    }

    for (let i = 1; i <= maxNumber; i++) {
      if (!usedNumbers.has(i)) {
        return callback(null, formatShopCode(i));
      }
    }

    return callback(null, formatShopCode(maxNumber + 1));
  });
}

function createSerialShopRecord({ shopName, ownerPhone, ownerPin, pcId }, callback) {
  const now = Date.now();
  const trialEnds = now + TRIAL_MS;
  const accessKey = generateAccessKey();

  const attempt = (triesLeft) => {
    findNextSerialShopCode((codeErr, targetCode) => {
      if (codeErr) return callback(codeErr);

      db.get("SELECT * FROM shops WHERE shop_code = ? LIMIT 1", [targetCode], (getErr, existingRow) => {
        if (getErr) return callback(getErr);

        if (existingRow) {
          if (String(existingRow.owner_phone || "").trim() !== "" && triesLeft > 0) {
            return attempt(triesLeft - 1);
          }
          db.run(
            `UPDATE shops
             SET shop_name = ?, owner_phone = ?, owner_pin = ?, access_key = ?,
                 trial_ends_at = ?, subscription_ends_at = 0, plan_type = 'TRIAL', last_pc_id = ?
             WHERE id = ?`,
            [shopName, ownerPhone, ownerPin || "", accessKey, trialEnds, pcId || "", existingRow.id],
            function (updErr) {
              if (updErr) return callback(updErr);
              db.get("SELECT * FROM shops WHERE id = ?", [existingRow.id], (fErr, updatedShop) => {
                if (fErr) return callback(fErr);
                return callback(null, updatedShop);
              });
            }
          );
          return;
        }

        db.run(
          `INSERT INTO shops
           (shop_code, access_key, shop_name, owner_phone, owner_pin, is_lifetime_free, trial_ends_at, subscription_ends_at, plan_type, selected_printer, last_pc_id, created_at)
           VALUES (?, ?, ?, ?, ?, 0, ?, 0, 'TRIAL', '', ?, ?)`,
          [targetCode, accessKey, shopName, ownerPhone, ownerPin || "", trialEnds, pcId || "", now],
          function (insErr) {
            if (insErr) {
              if (/UNIQUE constraint failed/i.test(insErr.message) && triesLeft > 0) {
                return attempt(triesLeft - 1);
              }
              return callback(insErr);
            }
            db.get("SELECT * FROM shops WHERE id = ?", [this.lastID], (nErr, createdShop) => {
              if (nErr) return callback(nErr);
              return callback(null, createdShop);
            });
          }
        );
      });
    });
  };

  attempt(15);
}

function initDatabase() {
  return new Promise((resolve, reject) => {
    db.serialize(() => {
      db.run(`
        CREATE TABLE IF NOT EXISTS shops (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          shop_code TEXT UNIQUE NOT NULL,
          access_key TEXT UNIQUE NOT NULL,
          shop_name TEXT NOT NULL,
          owner_phone TEXT DEFAULT '',
          owner_pin TEXT DEFAULT '',
          is_lifetime_free INTEGER DEFAULT 0,
          trial_ends_at INTEGER NOT NULL,
          subscription_ends_at INTEGER DEFAULT 0,
          plan_type TEXT DEFAULT 'TRIAL',
          selected_printer TEXT DEFAULT '',
          last_pc_id TEXT DEFAULT '',
          created_at INTEGER NOT NULL
        )
      `);

      db.run("ALTER TABLE shops ADD COLUMN selected_printer TEXT DEFAULT ''", () => {});
      db.run("ALTER TABLE shops ADD COLUMN owner_phone TEXT DEFAULT ''", () => {});
      db.run("ALTER TABLE shops ADD COLUMN owner_pin TEXT DEFAULT ''", () => {});
      db.run("ALTER TABLE shops ADD COLUMN plan_type TEXT DEFAULT 'TRIAL'", () => {});
      db.run("ALTER TABLE shops ADD COLUMN subscription_ends_at INTEGER DEFAULT 0", () => {});
      db.run("ALTER TABLE shops ADD COLUMN last_pc_id TEXT DEFAULT ''", () => {});

      db.run(`
        CREATE TABLE IF NOT EXISTS trial_pc_usage (
          pc_id TEXT PRIMARY KEY,
          first_shop_code TEXT NOT NULL,
          first_seen_at INTEGER NOT NULL,
          trial_ends_at INTEGER NOT NULL
        )
      `);

      db.run(`
        CREATE TABLE IF NOT EXISTS print_jobs (
          id TEXT PRIMARY KEY,
          shop_code TEXT NOT NULL,
          original_name TEXT NOT NULL,
          stored_path TEXT NOT NULL,
          file_ext TEXT NOT NULL,
          print_quality TEXT NOT NULL,
          copies INTEGER NOT NULL DEFAULT 1,
          status TEXT NOT NULL DEFAULT 'pending',
          created_at INTEGER NOT NULL
        )
      `);

      db.run(`
        CREATE TABLE IF NOT EXISTS payment_requests (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          shop_code TEXT NOT NULL,
          plan_code TEXT NOT NULL,
          amount_bdt INTEGER NOT NULL,
          method TEXT NOT NULL,
          sender_number TEXT NOT NULL,
          trx_id TEXT UNIQUE NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          created_at INTEGER NOT NULL,
          verified_at INTEGER DEFAULT 0
        )
      `);

      db.run(
        "UPDATE shops SET subscription_ends_at = 0, plan_type = 'TRIAL' WHERE is_lifetime_free = 0 AND subscription_ends_at > 0 AND subscription_ends_at <= ?",
        [Date.now()],
        (err) => {
          if (err) return reject(err);
          console.log(`${APP_NAME} serial unlimited shops database ready.`);
          resolve();
        }
      );
    });
  });
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, `${Date.now()}-${crypto.randomBytes(6).toString("hex")}${ext}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 25 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = [".pdf", ".jpg", ".jpeg", ".png"];
    const ext = path.extname(file.originalname).toLowerCase();
    if (!allowed.includes(ext)) {
      return cb(new Error("Only PDF, JPG, JPEG, and PNG files are allowed"));
    }
    cb(null, true);
  },
});

function handleSingleUpload(req, res, next) {
  upload.single("file")(req, res, (err) => {
    if (!err) return next();
    if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") {
      return res.status(413).json({ error: "ফাইল সাইজ ২৫ MB-এর বেশি হতে পারবে না।" });
    }
    return res.status(400).json({ error: err.message || "ফাইল আপলোড করা যায়নি।" });
  });
}

app.get("/api/app-info", (req, res) => {
  res.json({
    app_name: APP_NAME,
    developer: DEVELOPER_NAME,
    username: DEVELOPER_HANDLE,
    credit: `${APP_NAME} — Developed by ${DEVELOPER_NAME} (${DEVELOPER_HANDLE})`,
    payment_numbers: PAYMENT_NUMBERS,
    plans: PLANS,
    unlimited_shops: true,
    serial_from_one: true,
  });
});

app.post("/api/shop/auth", (req, res) => {
  const mode = String(req.body?.mode || "signin").trim().toLowerCase();
  const shopName = String(req.body?.shop_name || "").trim();
  const ownerPhone = normalizePhone(req.body?.owner_phone);
  const ownerPin = String(req.body?.owner_pin || "").trim();
  const pcId = normalizePcId(req.body?.pc_id);

  if (!ownerPhone || ownerPhone.length < 10) {
    return res.status(400).json({ error: "সঠিক ১১ সংখ্যার মোবাইল নম্বর দিন।" });
  }
  if (!ownerPin || ownerPin.length < 4) {
    return res.status(400).json({ error: "কমপক্ষে ৪ সংখ্যার PIN দিন।" });
  }

  db.get("SELECT * FROM shops WHERE owner_phone = ? LIMIT 1", [ownerPhone], (err, existingShop) => {
    if (err) return res.status(500).json({ error: err.message });

    if (mode === "signin") {
      if (!existingShop) {
        return res.status(404).json({ error: "এই মোবাইল নম্বরে কোনো দোকান পাওয়া যায়নি। নতুন হলে Sign Up করুন।" });
      }
      if (String(existingShop.owner_pin || "") !== ownerPin) {
        return res.status(401).json({ error: "PIN সঠিক নয়।" });
      }

      if (pcId && pcId !== "DEFAULT_PC") {
        db.run("UPDATE shops SET last_pc_id = ? WHERE shop_code = ?", [pcId, existingShop.shop_code]);
      }

      return checkShopAccessForPc(existingShop, pcId || existingShop.last_pc_id, (accErr, access) => {
        if (accErr) return res.status(500).json({ error: accErr.message });
        return res.json({
          success: true,
          message: "সফলভাবে Sign In হয়েছে!",
          shop_code: existingShop.shop_code,
          access_key: existingShop.access_key,
          shop_name: existingShop.shop_name,
          pc_id: pcId,
          access,
        });
      });
    }

    if (existingShop) {
      return res.status(409).json({ error: "এই মোবাইল নম্বর দিয়ে আগেই অ্যাকাউন্ট খোলা হয়েছে। Sign In করুন।" });
    }
    if (!shopName) {
      return res.status(400).json({ error: "দোকানের নাম লিখুন।" });
    }

    createSerialShopRecord({ shopName, ownerPhone, ownerPin, pcId }, (createErr, createdShop) => {
      if (createErr) return res.status(500).json({ error: createErr.message });

      checkShopAccessForPc(createdShop, pcId, (accErr, access) => {
        if (accErr) return res.status(500).json({ error: accErr.message });
        return res.json({
          success: true,
          mode: "trial",
          shop_code: createdShop.shop_code,
          access_key: createdShop.access_key,
          shop_name: createdShop.shop_name,
          pc_id: pcId,
          access,
          message: access.active
            ? `অভিনন্দন! ${createdShop.shop_name} (${createdShop.shop_code}) অ্যাকাউন্ট তৈরি হয়েছে এবং ৩ দিনের ফ্রি ট্রায়াল চালু হয়েছে।`
            : `অ্যাকাউন্ট তৈরি হয়েছে (${createdShop.shop_code})। এই পিসিতে আগে ফ্রি ট্রায়াল ব্যবহৃত হয়েছে, তাই প্ল্যান কিনে চালু করুন।`,
        });
      });
    });
  });
});

app.post("/api/shop/signup", (req, res) => {
  const shopName = String(req.body.shop_name || "").trim();
  const ownerPhone = normalizePhone(req.body.owner_phone || "");
  const ownerPin = String(req.body.owner_pin || "").trim();
  const mode = String(req.body.mode || "trial").trim().toLowerCase();
  const planCode = String(req.body.plan_code || "1m").trim();
  const method = String(req.body.method || "").trim().toLowerCase();
  const senderNumber = String(req.body.sender_number || "").trim();
  const trxId = String(req.body.trx_id || "").trim().toUpperCase();
  const pcId = normalizePcId(req.body.pc_id);
  const hasAmountParam = req.body.amount_bdt !== undefined && req.body.amount_bdt !== "";
  const submittedAmount = hasAmountParam ? Number(req.body.amount_bdt) : null;

  if (!shopName) {
    return res.status(400).json({ error: "দোকানের নাম লিখুন।" });
  }
  if (!ownerPhone) {
    return res.status(400).json({ error: "মোবাইল নম্বর লিখুন।" });
  }

  const finishWithShop = (createdShop, extraPayload = {}) => {
    const assignedCode = createdShop.shop_code;
    const assignedKey = createdShop.access_key;

    if (mode === "trial") {
      checkShopAccessForPc(createdShop, pcId, (accErr, access) => {
        if (accErr) return res.status(500).json({ error: accErr.message });
        if (!access.active) {
          return res.status(403).json({
            error: access.message || "এই পিসিতে ৩ দিনের ফ্রি ট্রায়াল শেষ হয়েছে। অনুগ্রহ করে প্ল্যান কিনুন।",
            shop_code: assignedCode,
            access_key: assignedKey,
            access,
          });
        }
        return res.json({
          success: true,
          mode: "trial",
          shop_code: assignedCode,
          access_key: assignedKey,
          shop_name: shopName,
          pc_id: pcId,
          access,
          message: `Signup সফল! আপনার দোকান কোড ${assignedCode} ও Access Key তৈরি হয়েছে।`,
        });
      });
      return;
    }

    return res.json({
      success: true,
      mode: "paid",
      shop_code: assignedCode,
      access_key: assignedKey,
      shop_name: shopName,
      pc_id: pcId,
      ...extraPayload,
    });
  };

  if (mode === "paid") {
    const plan = PLANS[planCode];
    if (!plan) {
      return res.status(400).json({ error: "সঠিক প্ল্যান নির্বাচন করুন (1m = 200, 3m = 500, 6m = 1100, 12m = 2000 টাকা)।" });
    }
    if (submittedAmount !== null && submittedAmount !== plan.price) {
      return res.status(400).json({
        error: `${plan.label} প্ল্যানের জন্য ঠিক ${plan.price} টাকা দিতে হবে—এর কম বা বেশি টাকা গ্রহণযোগ্য নয়।`,
      });
    }
    if (!["bkash", "nagad", "rocket"].includes(method)) {
      return res.status(400).json({ error: "পেমেন্ট মাধ্যম bkash, nagad অথবা rocket হতে হবে।" });
    }
    if (!senderNumber || !trxId) {
      return res.status(400).json({ error: "যে নম্বর থেকে টাকা পাঠিয়েছেন এবং TrxID দিতে হবে।" });
    }

    createSerialShopRecord({ shopName, ownerPhone, ownerPin, pcId }, (createErr, createdShop) => {
      if (createErr) return res.status(500).json({ error: createErr.message });

      db.run(
        `INSERT INTO payment_requests
         (shop_code, plan_code, amount_bdt, method, sender_number, trx_id, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`,
        [createdShop.shop_code, planCode, plan.price, method, senderNumber, trxId, Date.now()],
        function (insErr) {
          if (insErr) {
            if (/UNIQUE constraint failed: payment_requests\.trx_id/i.test(insErr.message)) {
              return res.status(409).json({ error: "এই TrxID ইতিমধ্যে জমা দেওয়া হয়েছে।" });
            }
            return res.status(500).json({ error: insErr.message });
          }

          finishWithShop(createdShop, {
            payment_id: this.lastID,
            plan_code: planCode,
            amount_bdt: plan.price,
            trx_id: trxId,
            status: "pending",
            message: `Signup ও পেমেন্ট রিকোয়েস্ট জমা হয়েছে! আপনার দোকান কোড ${createdShop.shop_code} এবং Access Key নিচে দেওয়া হলো। ডেভেলপার Approve করলে প্ল্যান চালু হবে।`,
          });
        }
      );
    });
    return;
  }

  createSerialShopRecord({ shopName, ownerPhone, ownerPin, pcId }, (createErr, createdShop) => {
    if (createErr) return res.status(500).json({ error: createErr.message });
    finishWithShop(createdShop);
  });
});

app.post("/api/upload", handleSingleUpload, (req, res) => {
  const shopCode = String(req.body.shop_code || "").trim().toUpperCase();
  const quality = String(req.body.print_quality || "standard").toLowerCase();
  const copies = Math.max(1, Math.min(100, parseInt(req.body.copies || "1", 10) || 1));

  if (!shopCode || !req.file) {
    if (req.file) safeUnlink(req.file.path);
    return res.status(400).json({ error: "shop_code and file are required" });
  }
  if (!["high", "standard"].includes(quality)) {
    safeUnlink(req.file.path);
    return res.status(400).json({ error: "print_quality must be 'high' or 'standard'" });
  }

  db.get("SELECT * FROM shops WHERE shop_code = ?", [shopCode], (err, shop) => {
    if (err) {
      safeUnlink(req.file.path);
      return res.status(500).json({ error: err.message });
    }
    if (!shop) {
      safeUnlink(req.file.path);
      return res.status(404).json({ error: "Invalid shop code" });
    }

    checkUploadAccessForShop(shop, (accErr, access) => {
      if (accErr) {
        safeUnlink(req.file.path);
        return res.status(500).json({ error: accErr.message });
      }
      if (!access.active) {
        safeUnlink(req.file.path);
        return res.status(403).json({
          error: access.message || "এই দোকানের ফ্রি ট্রায়াল বা সাবস্ক্রিপশনের মেয়াদ শেষ হয়েছে। প্ল্যান কিনুন।",
          access,
        });
      }

      const jobId = crypto.randomUUID();
      const ext = path.extname(req.file.originalname).toLowerCase().replace(".", "");

      db.run(
        `INSERT INTO print_jobs
         (id, shop_code, original_name, stored_path, file_ext, print_quality, copies, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
        [jobId, shopCode, req.file.originalname, req.file.path, ext, quality, copies, Date.now()],
        (insertErr) => {
          if (insertErr) {
            safeUnlink(req.file.path);
            return res.status(500).json({ error: insertErr.message });
          }
          res.json({
            success: true,
            app_name: APP_NAME,
            job_id: jobId,
            shop_code: shopCode,
            print_quality: quality,
            copies,
            status: "pending",
            message: "ফাইল পাঠানো হয়েছে। দোকানদার Approve করলে প্রিন্ট শুরু হবে।",
          });
        }
      );
    });
  });
});

app.get("/api/shop/jobs", (req, res) => {
  const shopCode = String(req.query.shop_code || "").trim().toUpperCase();
  const accessKey = String(req.query.access_key || "").trim();
  const pcId = String(req.query.pc_id || "").trim();

  if (!shopCode || !accessKey) {
    return res.status(401).json({ error: "shop_code and access_key are required" });
  }

  db.get(
    "SELECT * FROM shops WHERE shop_code = ? AND access_key = ?",
    [shopCode, accessKey],
    (err, shop) => {
      if (err) return res.status(500).json({ error: err.message });
      if (!shop) return res.status(401).json({ error: "Invalid shop_code or access_key" });

      const effectivePc = pcId || shop.last_pc_id || "";
      if (pcId) {
        db.run("UPDATE shops SET last_pc_id = ? WHERE shop_code = ?", [normalizePcId(pcId), shopCode]);
      }

      checkShopAccessForPc(shop, effectivePc, (accErr, access) => {
        if (accErr) return res.status(500).json({ error: accErr.message });

        db.all(
          "SELECT id, shop_code, original_name, file_ext, print_quality, copies, status, created_at FROM print_jobs WHERE shop_code = ? ORDER BY created_at DESC LIMIT 50",
          [shopCode],
          (jobsErr, rows) => {
            if (jobsErr) return res.status(500).json({ error: jobsErr.message });
            db.all(
              "SELECT id, plan_code, amount_bdt, method, sender_number, trx_id, status, created_at, verified_at FROM payment_requests WHERE shop_code = ? ORDER BY created_at DESC LIMIT 10",
              [shopCode],
              (payErr, payments) => {
                if (payErr) return res.status(500).json({ error: payErr.message });
                res.json({
                  app_name: APP_NAME,
                  developer: DEVELOPER_NAME,
                  username: DEVELOPER_HANDLE,
                  payment_numbers: PAYMENT_NUMBERS,
                  plans: PLANS,
                  shop: {
                    shop_code: shop.shop_code,
                    shop_name: shop.shop_name,
                    selected_printer: shop.selected_printer || "",
                    last_pc_id: normalizePcId(effectivePc),
                    available_printers: shopPrinterListMap.get(shopCode) || [],
                    access,
                  },
                  jobs: rows,
                  payments: payments || [],
                });
              }
            );
          }
        );
      });
    }
  );
});

app.post("/api/shop/printer", (req, res) => {
  const { shop_code, access_key, printer_name } = req.body;
  const shopCode = String(shop_code || "").trim().toUpperCase();
  const printerName = String(printer_name || "").trim();

  db.get(
    "SELECT * FROM shops WHERE shop_code = ? AND access_key = ?",
    [shopCode, access_key],
    (err, shop) => {
      if (err) return res.status(500).json({ error: err.message });
      if (!shop) return res.status(401).json({ error: "Unauthorized" });

      db.run(
        "UPDATE shops SET selected_printer = ? WHERE shop_code = ?",
        [printerName, shopCode],
        (updErr) => {
          if (updErr) return res.status(500).json({ error: updErr.message });
          res.json({ success: true, selected_printer: printerName });
        }
      );
    }
  );
});

app.post("/api/shop/decision", (req, res) => {
  const { shop_code, access_key, job_id, action, pc_id } = req.body;
  const shopCode = String(shop_code || "").trim().toUpperCase();

  if (!["approve", "reject"].includes(action)) {
    return res.status(400).json({ error: "action must be 'approve' or 'reject'" });
  }

  db.get(
    "SELECT * FROM shops WHERE shop_code = ? AND access_key = ?",
    [shopCode, access_key],
    (err, shop) => {
      if (err) return res.status(500).json({ error: err.message });
      if (!shop) return res.status(401).json({ error: "Unauthorized" });

      const effectivePc = pc_id || shop.last_pc_id || "";
      checkShopAccessForPc(shop, effectivePc, (accErr, access) => {
        if (accErr) return res.status(500).json({ error: accErr.message });
        if (!access.active) {
          return res.status(403).json({ error: "Subscription/Trial expired", access });
        }

        const newStatus = action === "approve" ? "approved" : "rejected";
        db.run(
          "UPDATE print_jobs SET status = ? WHERE id = ? AND shop_code = ?",
          [newStatus, job_id, shopCode],
          function (updErr) {
            if (updErr) return res.status(500).json({ error: updErr.message });
            if (this.changes === 0) return res.status(404).json({ error: "Job not found" });
            res.json({ success: true, job_id, status: newStatus });
          }
        );
      });
    }
  );
});

app.post("/api/shop/retry-job", (req, res) => {
  const { shop_code, access_key, job_id, pc_id } = req.body;
  const shopCode = String(shop_code || "").trim().toUpperCase();

  db.get(
    "SELECT * FROM shops WHERE shop_code = ? AND access_key = ?",
    [shopCode, access_key],
    (err, shop) => {
      if (err) return res.status(500).json({ error: err.message });
      if (!shop) return res.status(401).json({ error: "Unauthorized" });

      const effectivePc = pc_id || shop.last_pc_id || "";
      checkShopAccessForPc(shop, effectivePc, (accErr, access) => {
        if (accErr) return res.status(500).json({ error: accErr.message });
        if (!access.active) {
          return res.status(403).json({ error: "Subscription/Trial expired", access });
        }

        db.run(
          "UPDATE print_jobs SET status = 'approved' WHERE id = ? AND shop_code = ? AND status = 'failed'",
          [job_id, shopCode],
          function (updErr) {
            if (updErr) return res.status(500).json({ error: updErr.message });
            if (this.changes === 0) return res.status(404).json({ error: "Retry করার মতো failed job পাওয়া যায়নি।" });
            res.json({ success: true, job_id, status: "approved" });
          }
        );
      });
    }
  );
});

app.post("/api/shop/cancel-job", (req, res) => {
  const { shop_code, access_key, job_id } = req.body;
  const shopCode = String(shop_code || "").trim().toUpperCase();

  db.get(
    "SELECT * FROM shops WHERE shop_code = ? AND access_key = ?",
    [shopCode, access_key],
    (err, shop) => {
      if (err) return res.status(500).json({ error: err.message });
      if (!shop) return res.status(401).json({ error: "Unauthorized" });

      db.get("SELECT * FROM print_jobs WHERE id = ? AND shop_code = ?", [job_id, shopCode], (jobErr, job) => {
        if (jobErr) return res.status(500).json({ error: jobErr.message });
        if (!job) return res.status(404).json({ error: "Job not found" });

        safeUnlink(job.stored_path);

        db.run("UPDATE print_jobs SET status = 'rejected' WHERE id = ? AND shop_code = ?", [job_id, shopCode], (updErr) => {
          if (updErr) return res.status(500).json({ error: updErr.message });
          res.json({ success: true, job_id, status: "rejected" });
        });
      });
    }
  );
});

app.post("/api/pc/printers", (req, res) => {
  const { shop_code, access_key, printers, pc_id } = req.body;
  const shopCode = String(shop_code || "").trim().toUpperCase();
  const list = Array.isArray(printers) ? printers.filter(Boolean) : [];
  const cleanPc = pc_id ? normalizePcId(pc_id) : "";

  db.get(
    "SELECT * FROM shops WHERE shop_code = ? AND access_key = ?",
    [shopCode, access_key],
    (err, shop) => {
      if (err) return res.status(500).json({ error: err.message });
      if (!shop) return res.status(401).json({ error: "Unauthorized" });

      shopPrinterListMap.set(shopCode, list);

      let chosen = shop.selected_printer || "";
      if (!chosen && list.length > 0) {
        const nonVirtual = list.find(
          (p) => !/microsoft print to pdf|xps|onenote|fax/i.test(p)
        );
        chosen = nonVirtual || list[0];
      }

      const nextPc = cleanPc || shop.last_pc_id || "";
      db.run(
        "UPDATE shops SET selected_printer = ?, last_pc_id = ? WHERE shop_code = ?",
        [chosen, nextPc, shopCode],
        (updErr) => {
          if (updErr) return res.status(500).json({ error: updErr.message });
          res.json({
            success: true,
            available_printers: list,
            selected_printer: chosen,
            pc_id: nextPc,
          });
        }
      );
    }
  );
});

app.get("/api/pc/approved-jobs", (req, res) => {
  const shopCode = String(req.query.shop_code || "").trim().toUpperCase();
  const accessKey = String(req.query.access_key || "").trim();
  const pcId = String(req.query.pc_id || "").trim();
  const cleanPc = pcId ? normalizePcId(pcId) : "";

  db.get(
    "SELECT * FROM shops WHERE shop_code = ? AND access_key = ?",
    [shopCode, accessKey],
    (err, shop) => {
      if (err) return res.status(500).json({ error: err.message });
      if (!shop) return res.status(401).json({ error: "Unauthorized PC agent" });

      if (cleanPc) {
        db.run("UPDATE shops SET last_pc_id = ? WHERE shop_code = ?", [cleanPc, shopCode]);
      }

      checkShopAccessForPc(shop, cleanPc || shop.last_pc_id || "", (accErr, access) => {
        if (accErr) return res.status(500).json({ error: accErr.message });

        if (!access.active) {
          return res.json({
            canPrint: false,
            reason: access.reason,
            message: access.message,
            selectedPrinter: shop.selected_printer || "",
            jobs: [],
          });
        }

        db.all(
          "SELECT id, original_name, file_ext, print_quality, copies FROM print_jobs WHERE shop_code = ? AND status = 'approved' ORDER BY created_at ASC",
          [shopCode],
          (jobsErr, jobs) => {
            if (jobsErr) return res.status(500).json({ error: jobsErr.message });
            res.json({
              canPrint: true,
              access,
              selectedPrinter: shop.selected_printer || "",
              jobs,
            });
          }
        );
      });
    }
  );
});

app.get("/api/pc/file/:jobId", (req, res) => {
  const shopCode = String(req.query.shop_code || "").trim().toUpperCase();
  const accessKey = String(req.query.access_key || "").trim();
  const pcId = String(req.query.pc_id || "").trim();

  db.get(
    "SELECT * FROM shops WHERE shop_code = ? AND access_key = ?",
    [shopCode, accessKey],
    (err, shop) => {
      if (err || !shop) return res.status(401).send("Unauthorized");

      checkShopAccessForPc(shop, pcId || shop.last_pc_id || "", (accErr, access) => {
        if (accErr || !access.active) return res.status(403).send("Expired");

        db.get(
          "SELECT * FROM print_jobs WHERE id = ? AND shop_code = ? AND status = 'approved'",
          [req.params.jobId, shopCode],
          (jobErr, job) => {
            if (jobErr || !job || !fs.existsSync(job.stored_path)) {
              return res.status(404).send("File not found");
            }
            res.download(job.stored_path, job.original_name);
          }
        );
      });
    }
  );
});

app.post("/api/pc/printed", (req, res) => {
  const { shop_code, access_key, job_id } = req.body;
  const shopCode = String(shop_code || "").trim().toUpperCase();
  const printStatus = req.body.status === "failed" ? "failed" : "printed";

  db.get(
    "SELECT * FROM shops WHERE shop_code = ? AND access_key = ?",
    [shopCode, access_key],
    (err, shop) => {
      if (err || !shop) return res.status(401).json({ error: "Unauthorized" });

      db.get(
        "SELECT * FROM print_jobs WHERE id = ? AND shop_code = ?",
        [job_id, shopCode],
        (jobErr, job) => {
          if (job) {
            if (printStatus === "printed") {
              safeUnlink(job.stored_path);
              db.run("UPDATE print_jobs SET status = 'printed' WHERE id = ?", [job_id]);
            } else {
              db.run("UPDATE print_jobs SET status = 'failed' WHERE id = ?", [job_id]);
            }
          }
          res.json({ success: true, status: printStatus });
        }
      );
    }
  );
});

app.post("/api/subscription/submit-payment", (req, res) => {
  const rawShopCode = String(req.body.shop_code || "").trim().toUpperCase();
  const accessKey = String(req.body.access_key || "").trim();
  const planCode = String(req.body.plan_code || "").trim();
  const method = String(req.body.method || "").trim().toLowerCase();
  const senderNumber = String(req.body.sender_number || "").trim();
  const trxId = String(req.body.trx_id || "").trim().toUpperCase();
  const hasAmountParam = req.body.amount_bdt !== undefined && req.body.amount_bdt !== "";
  const submittedAmount = hasAmountParam ? Number(req.body.amount_bdt) : null;

  const plan = PLANS[planCode];
  if (!plan) {
    return res.status(400).json({ error: "সঠিক প্ল্যান নির্বাচন করুন (1m = 200, 3m = 500, 6m = 1100, 12m = 2000 টাকা)।" });
  }
  if (submittedAmount !== null && submittedAmount !== plan.price) {
    return res.status(400).json({
      error: `${plan.label} প্ল্যানের জন্য ঠিক ${plan.price} টাকা দিতে হবে—এর কম বা বেশি টাকা গ্রহণযোগ্য নয়।`,
    });
  }
  if (!["bkash", "nagad", "rocket"].includes(method)) {
    return res.status(400).json({ error: "পেমেন্ট মাধ্যম bkash, nagad অথবা rocket হতে হবে।" });
  }
  if (!senderNumber || !trxId) {
    return res.status(400).json({ error: "যে নম্বর থেকে টাকা পাঠিয়েছেন এবং TrxID দিতে হবে।" });
  }

  if (!rawShopCode || !accessKey) {
    return res.status(401).json({ error: "আগে মোবাইল নম্বর ও PIN দিয়ে Sign In করুন।" });
  }

  db.get(
    "SELECT * FROM shops WHERE shop_code = ? AND access_key = ?",
    [rawShopCode, accessKey],
    (err, shop) => {
      if (err) return res.status(500).json({ error: err.message });
      if (!shop) return res.status(401).json({ error: "Invalid shop_code or access_key" });

      db.run(
        `INSERT INTO payment_requests
         (shop_code, plan_code, amount_bdt, method, sender_number, trx_id, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`,
        [shop.shop_code, planCode, plan.price, method, senderNumber, trxId, Date.now()],
        function (insErr) {
          if (insErr) {
            if (/UNIQUE constraint failed: payment_requests\.trx_id/i.test(insErr.message)) {
              return res.status(409).json({ error: "এই TrxID ইতিমধ্যে জমা দেওয়া হয়েছে।" });
            }
            return res.status(500).json({ error: insErr.message });
          }

          res.json({
            success: true,
            payment_id: this.lastID,
            shop_code: shop.shop_code,
            plan_code: planCode,
            amount_bdt: plan.price,
            method,
            trx_id: trxId,
            status: "pending",
            message: `আপনার দোকান কোড ${shop.shop_code} (${plan.price} BDT) রিনিউ করার পেমেন্ট ও TrxID জমা হয়েছে। ডেভেলপার Approve করলে মেয়াদ যুক্ত হবে।`,
          });
        }
      );
    }
  );
});

app.get("/api/dev/shops", (req, res) => {
  const secret = req.headers["x-dev-secret"] || req.query?.dev_secret || "";
  if (secret !== DEV_SECRET) {
    return res.status(401).json({ error: "Unauthorized developer secret" });
  }

  db.all(
    `SELECT id, shop_code, shop_name, owner_phone, owner_pin, is_lifetime_free, trial_ends_at, subscription_ends_at, plan_type, selected_printer, last_pc_id, created_at
     FROM shops
     ORDER BY id DESC`,
    [],
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      const list = rows || [];
      return res.json({
        success: true,
        total_shops: list.length,
        shops: list,
      });
    }
  );
});

app.get("/api/dev/payments", (req, res) => {
  const secret = req.headers["x-dev-secret"];
  if (secret !== DEV_SECRET) {
    return res.status(401).json({ error: "Unauthorized developer secret" });
  }

  const statusFilter = String(req.query.status || "pending").trim().toLowerCase();
  const baseQuery = `
    SELECT
      pr.id,
      pr.shop_code,
      s.shop_name,
      s.owner_phone,
      s.plan_type AS current_plan,
      s.subscription_ends_at,
      pr.plan_code,
      pr.amount_bdt,
      pr.method,
      pr.sender_number,
      pr.trx_id,
      pr.status,
      pr.created_at,
      pr.verified_at
    FROM payment_requests pr
    LEFT JOIN shops s ON s.shop_code = pr.shop_code
  `;

  const query =
    statusFilter === "all"
      ? `${baseQuery} ORDER BY pr.created_at DESC LIMIT 100`
      : `${baseQuery} WHERE pr.status = ? ORDER BY pr.created_at DESC LIMIT 100`;
  const params = statusFilter === "all" ? [] : [statusFilter];

  db.all(query, params, (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ success: true, payments: rows || [] });
  });
});

app.post("/api/dev/verify-payment", (req, res) => {
  const secret = req.headers["x-dev-secret"];
  if (secret !== DEV_SECRET) {
    return res.status(401).json({ error: "Unauthorized developer secret" });
  }

  const paymentId = Number(req.body.payment_id);
  const decision = String(req.body.decision || "").trim().toLowerCase();

  if (!paymentId || !["approve", "reject"].includes(decision)) {
    return res.status(400).json({ error: "payment_id এবং decision ('approve' বা 'reject') দিতে হবে।" });
  }

  db.get("SELECT * FROM payment_requests WHERE id = ?", [paymentId], (err, payment) => {
    if (err) return res.status(500).json({ error: err.message });
    if (!payment) return res.status(404).json({ error: "পেমেন্ট রিকোয়েস্ট খুঁজে পাওয়া যায়নি।" });
    if (payment.status !== "pending") {
      return res.status(400).json({ error: `এই পেমেন্টটি ইতিমধ্যে '${payment.status}' অবস্থায় আছে।` });
    }

    if (decision === "reject") {
      db.run(
        "UPDATE payment_requests SET status = 'rejected', verified_at = ? WHERE id = ?",
        [Date.now(), paymentId],
        (updErr) => {
          if (updErr) return res.status(500).json({ error: updErr.message });
          res.json({ success: true, payment_id: paymentId, status: "rejected" });
        }
      );
      return;
    }

    const plan = PLANS[payment.plan_code];
    if (!plan) {
      return res.status(400).json({ error: "Invalid plan_code in payment request" });
    }
    if (Number(payment.amount_bdt) !== plan.price) {
      return res.status(400).json({
        error: `টাকার পরিমাণ মিলছে না! ${plan.label} প্ল্যানের জন্য ঠিক ${plan.price} BDT হতে হবে, কিন্তু রিকোয়েস্টে ${payment.amount_bdt} BDT আছে।`,
      });
    }

    db.get("SELECT * FROM shops WHERE shop_code = ?", [payment.shop_code], (shopErr, shop) => {
      if (shopErr) return res.status(500).json({ error: shopErr.message });
      if (!shop) return res.status(404).json({ error: "দোকান খুঁজে পাওয়া যায়নি।" });

      const now = Date.now();
      const startFrom = shop.subscription_ends_at > now ? shop.subscription_ends_at : now;
      const newExpiry = startFrom + plan.days * 24 * 60 * 60 * 1000;

      db.run(
        "UPDATE shops SET subscription_ends_at = ?, plan_type = ? WHERE shop_code = ?",
        [newExpiry, payment.plan_code, payment.shop_code],
        (subErr) => {
          if (subErr) return res.status(500).json({ error: subErr.message });

          db.run(
            "UPDATE payment_requests SET status = 'approved', verified_at = ? WHERE id = ?",
            [now, paymentId],
            (payUpdErr) => {
              if (payUpdErr) return res.status(500).json({ error: payUpdErr.message });
              res.json({
                success: true,
                payment_id: paymentId,
                status: "approved",
                shop_code: payment.shop_code,
                plan_code: payment.plan_code,
                subscription_ends_at: newExpiry,
              });
            }
          );
        }
      );
    });
  });
});

app.get("/api/dev/shop-info", (req, res) => {
  const secret = req.headers["x-dev-secret"];
  if (secret !== DEV_SECRET) {
    return res.status(401).json({ error: "Unauthorized developer secret" });
  }

  const shopCode = String(req.query.shop_code || "").trim().toUpperCase();
  if (!shopCode) {
    return res.status(400).json({ error: "shop_code দিতে হবে" });
  }

  db.get("SELECT * FROM shops WHERE shop_code = ?", [shopCode], (err, shop) => {
    if (err) return res.status(500).json({ error: err.message });
    if (!shop) return res.status(404).json({ error: "দোকান খুঁজে পাওয়া যায়নি" });

    normalizeShopState(shop, (s) => {
      const now = Date.now();
      const active =
        s.is_lifetime_free === 1 ||
        (s.subscription_ends_at && s.subscription_ends_at > now) ||
        (s.trial_ends_at && s.trial_ends_at > now);

      res.json({
        app_name: APP_NAME,
        developer: `${DEVELOPER_NAME} (${DEVELOPER_HANDLE})`,
        shop_code: s.shop_code,
        shop_name: s.shop_name,
        owner_phone: s.owner_phone || "",
        owner_pin: s.owner_pin || "",
        access_key: s.access_key,
        selected_printer: s.selected_printer || "",
        last_pc_id: s.last_pc_id || "",
        is_lifetime_free: !!s.is_lifetime_free,
        access_status: {
          active,
          planType: s.is_lifetime_free === 1 ? "LIFETIME_FREE" : s.subscription_ends_at > now ? s.plan_type : "TRIAL_OR_EXPIRED",
          expiresAt: s.subscription_ends_at > now ? s.subscription_ends_at : s.trial_ends_at,
        },
      });
    });
  });
});

app.post("/api/dev/free-access", (req, res) => {
  const secret = req.headers["x-dev-secret"];
  if (secret !== DEV_SECRET) {
    return res.status(401).json({ error: "Unauthorized developer secret" });
  }

  const shopCode = String(req.body.shop_code || "").trim().toUpperCase();
  const free = Boolean(req.body.free);

  db.run(
    "UPDATE shops SET is_lifetime_free = ? WHERE shop_code = ?",
    [free ? 1 : 0, shopCode],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      if (this.changes === 0) return res.status(404).json({ error: "Shop not found" });
      res.json({
        success: true,
        shop_code: shopCode,
        is_lifetime_free: free,
        message: free
          ? `${shopCode} এখন সাবস্ক্রিপশন ছাড়াই ফ্রি ব্যবহার করতে পারবে।`
          : `${shopCode}-এর ফ্রি অ্যাক্সেস বন্ধ করা হয়েছে।`,
      });
    }
  );
});

app.post("/api/dev/generate-qr", async (req, res) => {
  const secret = req.headers["x-dev-secret"];
  if (secret !== DEV_SECRET) {
    return res.status(401).json({ error: "Unauthorized developer secret" });
  }

  const shopCode = String(req.body.shop_code || "").trim().toUpperCase();
  if (!shopCode) {
    return res.status(400).json({ error: "shop_code দিতে হবে।" });
  }

  const qrUrl = `${BASE_URL}/upload?shop=${encodeURIComponent(shopCode)}`;
  const outPath = path.join(QR_DIR, `${shopCode}.png`);
  await QRCode.toFile(outPath, qrUrl, { width: 400, margin: 2 });

  res.json({
    success: true,
    app_name: APP_NAME,
    shop_code: shopCode,
    qr_url: qrUrl,
    file: outPath,
  });
});

initDatabase()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`${APP_NAME} Server running on ${BASE_URL} (Serial Unlimited Shops) | Developer: ${DEVELOPER_NAME} (${DEVELOPER_HANDLE})`);
    });
  })
  .catch((err) => {
    console.error("Failed to initialize database:", err);
  });