
const crypto = require("crypto");

const {
  readJSON,
  writeJSON
} = require("../lib/github-storage");

const PAYMENTS_FILE = "data/payments.json";
const USERS_FILE = "data/users.json";

const PAGA_URL =
  "https://api.movantrapay.com/v1/paga/dynamic-accounts";

const ACTIVATION_PRICES = {
  3700: 370000,
  5200: 520000
};

const EXPIRY_MINUTES = 30;

function send(res, statusCode, data) {
  return res.status(statusCode).json(data);
}

function normalizeEmail(value) {
  return String(value || "").trim().toLowerCase();
}

function normalizePhone(value) {
  return String(value || "").replace(/\D/g, "");
}

function safeArray(value) {
  return Array.isArray(value) ? value : [];
}

function makeReference() {
  return "rc_" + Date.now() + "_" +
    crypto.randomBytes(6).toString("hex");
}

function makeStatusToken() {
  return crypto.randomBytes(32).toString("hex");
}

function hashToken(token) {
  return crypto.createHash("sha256")
    .update(String(token))
    .digest("hex");
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, salt, 64).toString("hex");
  return "scrypt$" + salt + "$" + derived;
}

function getBody(req) {
  if (req.body && typeof req.body === "object") {
    return req.body;
  }

  if (typeof req.body === "string") {
    try {
      return JSON.parse(req.body);
    } catch {
      return {};
    }
  }

  return {};
}

module.exports = async function handler(req, res) {
  res.setHeader(
    "Access-Control-Allow-Origin",
    "https://ridelesschat.com.ng"
  );
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Max-Age", "86400");
  res.setHeader("Cache-Control", "no-store");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  if (req.method !== "POST") {
    return send(res, 405, {
      status: false,
      success: false,
      message: "Method not allowed."
    });
  }

  try {
    const body = getBody(req);

    const customerName = String(
      body.customer_name || body.name || ""
    ).trim();

    const email = normalizeEmail(
      body.customer_email || body.email
    );

    const phone = normalizePhone(
      body.customer_phone || body.phone
    );

    const password = String(body.password || "");
    const amount = Number(body.amount);
    const amountKobo = ACTIVATION_PRICES[amount];

    if (!customerName || !email || !phone || !password) {
      return send(res, 400, {
        status: false,
        success: false,
        message: "Please provide all registration details."
      });
    }

    if (password.length < 6) {
      return send(res, 400, {
        status: false,
        success: false,
        message: "Password must be at least 6 characters."
      });
    }

    if (!amountKobo) {
      return send(res, 400, {
        status: false,
        success: false,
        message: "Invalid activation amount."
      });
    }

    const secret = process.env.MOVANTRA_SECRET_KEY;

    if (!secret) {
      console.error("[RIDELESSCHAT] MOVANTRA_SECRET_KEY is missing.");

      return send(res, 500, {
        status: false,
        success: false,
        message: "Payment service is not configured."
      });
    }

    const usersResult = await readJSON(USERS_FILE, []);
    const users = safeArray(usersResult.data);

    const existingUser = users.find(user =>
      normalizeEmail(user.email) === email ||
      normalizePhone(user.phone) === phone
    );

    if (existingUser) {
      return send(res, 409, {
        status: false,
        success: false,
        message: "An account with this email or phone already exists."
      });
    }

    const reference = makeReference();

    const providerResponse = await fetch(PAGA_URL, {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + secret,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        amount_kobo: amountKobo,
        customer_name: customerName,
        customer_email: email,
        customer_phone: phone,
        reference,
        expiry_minutes: EXPIRY_MINUTES
      })
    });

    let providerResult = {};

    try {
      providerResult = await providerResponse.json();
    } catch {}

    if (!providerResponse.ok || providerResult.status !== true) {
      console.error(
        "[RIDELESSCHAT] PAGA ACCOUNT ERROR:",
        providerResult
      );

      return send(res, 502, {
        status: false,
        success: false,
        message:
          providerResult.message ||
          providerResult.error ||
          "Unable to generate Paga payment account. Please try again."
      });
    }

    const accountNumber = String(
      providerResult.account_number || ""
    ).trim();

    const accountName = String(
      providerResult.account_name || ""
    ).trim();

    const bankName = String(
      providerResult.bank_name || ""
    ).trim();

    const providerReference = String(
      providerResult.reference || reference
    ).trim();

    const returnedAmount = Number(providerResult.amount_kobo);

    if (
      !accountNumber ||
      !accountName ||
      !bankName ||
      !providerReference ||
      returnedAmount !== amountKobo
    ) {
      console.error(
        "[RIDELESSCHAT] INVALID PAGA RESPONSE:",
        providerResult
      );

      return send(res, 502, {
        status: false,
        success: false,
        message: "Paga returned incomplete or incorrect account details."
      });
    }

    const nowISO = new Date().toISOString();

    const providerExpiry = providerResult.expires_at
      ? new Date(providerResult.expires_at)
      : null;

    const expiresAt =
      providerExpiry && !Number.isNaN(providerExpiry.getTime())
        ? providerExpiry.toISOString()
        : new Date(
            Date.now() + EXPIRY_MINUTES * 60 * 1000
          ).toISOString();

    const paymentId =
      "PAY-RIDELESSCHAT-" +
      crypto.randomBytes(8).toString("hex").toUpperCase();

    const statusToken = makeStatusToken();

    const passwordHash = hashPassword(password);

    const paymentsResult = await readJSON(PAYMENTS_FILE, []);
    const payments = safeArray(paymentsResult.data);

    for (const payment of payments) {
      if (
        payment.activation === true &&
        payment.status === "pending" &&
        (
          normalizeEmail(payment.email) === email ||
          normalizePhone(payment.phone) === phone
        )
      ) {
        payment.status = "superseded";
        payment.supersededAt = nowISO;
      }
    }

    payments.push({
      id: paymentId,
      reference: providerReference,
      customerName,
      email,
      phone,
      passwordHash,
      amount,
      amountKobo,
      method: "paga",
      provider: "movantra",
      accountNumber,
      accountName,
      bankName,
      status: "pending",
      statusTokenHash: hashToken(statusToken),
      activation: true,
      createdAt: nowISO,
      processedAt: null,
      activationExpiresAt: expiresAt
    });

    await writeJSON(
      PAYMENTS_FILE,
      payments,
      paymentsResult.sha
    );

    return send(res, 200, {
      status: true,
      success: true,
      paymentId,
      statusToken,
      reference: providerReference,
      account_number: accountNumber,
      account_name: accountName,
      bank_name: bankName,
      amount,
      amount_kobo: amountKobo,
      expires_at: expiresAt,
      status_text: "Awaiting payment",
      mode: providerResult.mode || "live"
    });

  } catch (error) {
    console.error(
      "[RIDELESSCHAT] CREATE PAGA ACCOUNT ERROR:",
      error
    );

    return send(res, 500, {
      status: false,
      success: false,
      message: "Unable to create Paga payment account. Please try again."
    });
  }
};
