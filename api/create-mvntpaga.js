
const crypto = require("crypto");

const {
  readJSON,
  writeJSON
} = require("../lib/github-storage");

const PAYMENTS_FILE = "data/payments.json";
const USERS_FILE = "data/users.json";

const CHECKOUT_URL =
  "https://api.movantrapay.com/v1/checkout/90b12ff418/initiate";

const ACTIVATION_PRICES = {
  100: 10000,
  5200: 520000
};

const EXPIRY_MINUTES = 30;

function normalizeEmail(value) {
  return String(value || "").trim().toLowerCase();
}

function normalizePhone(value) {
  return String(value || "").replace(/\D/g, "");
}

function makeId() {
  return "rc_" + Date.now() + "_" +
    crypto.randomBytes(8).toString("hex");
}

function makeStatusToken() {
  return crypto.randomBytes(32).toString("hex");
}

function hashToken(token) {
  return crypto
    .createHash("sha256")
    .update(String(token))
    .digest("hex");
}

function safeArray(value) {
  return Array.isArray(value) ? value : [];
}

function safeCompare(a, b) {
  const first = Buffer.from(String(a || ""));
  const second = Buffer.from(String(b || ""));

  return first.length === second.length &&
    crypto.timingSafeEqual(first, second);
}

function send(res, status, data) {
  return res.status(status).json(data);
}

module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    return send(res, 405, {
      success: false,
      message: "Method not allowed"
    });
  }

  try {
    const body = req.body || {};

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

    if (!customerName || !email || !phone || !password) {
      return send(res, 400, {
        success: false,
        message: "Please provide all registration details."
      });
    }

    if (password.length < 6) {
      return send(res, 400, {
        success: false,
        message: "Password must be at least 6 characters."
      });
    }

    const amountKobo = ACTIVATION_PRICES[amount];

    if (!amountKobo) {
      return send(res, 400, {
        success: false,
        message: "Invalid activation amount."
      });
    }

    const users = safeArray(
      await readJSON(USERS_FILE, [])
    );

    const existingUser = users.find(user =>
      normalizeEmail(user.email) === email ||
      normalizePhone(user.phone) === phone
    );

    if (existingUser) {
      return send(res, 409, {
        success: false,
        message: "An account with this email or phone already exists."
      });
    }

    const payments = safeArray(
      await readJSON(PAYMENTS_FILE, [])
    );

    const now = new Date();
    const nowISO = now.toISOString();

    // Supersede previous pending registration attempts.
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

    const paymentId = makeId();
    const statusToken = makeStatusToken();

    const passwordHash = crypto
      .createHash("sha256")
      .update(password)
      .digest("hex");

    const providerResponse = await fetch(CHECKOUT_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        customer_name: customerName,
        customer_email: email,
        customer_phone: phone,
        amount_kobo: amountKobo
      })
    });

    let providerResult;

    try {
      providerResult = await providerResponse.json();
    } catch {
      providerResult = {};
    }

    if (!providerResponse.ok || !providerResult.payment) {
      console.error(
        "[RIDELESSCHAT] MOVANTRA CHECKOUT ERROR:",
        providerResult
      );

      return send(res, 502, {
        success: false,
        message:
          providerResult.message ||
          "Unable to generate payment account. Please try again."
      });
    }

    const checkout = providerResult.payment;

    const reference = String(checkout.reference || "").trim();
    const accountNumber = String(
      checkout.account_number || ""
    ).trim();

    const accountName = String(
      checkout.account_name || ""
    ).trim();

    const bankName = String(
      checkout.bank_name || ""
    ).trim();

    const returnedAmount = Number(
      checkout.total_kobo || checkout.amount_kobo
    );

    if (
      !reference ||
      !accountNumber ||
      !accountName ||
      !bankName ||
      returnedAmount !== amountKobo
    ) {
      console.error(
        "[RIDELESSCHAT] INVALID CHECKOUT RESPONSE:",
        checkout
      );

      return send(res, 502, {
        success: false,
        message:
          "The payment provider returned incomplete or incorrect payment details."
      });
    }

    const providerExpiry = checkout.expires_at
      ? new Date(checkout.expires_at)
      : null;

    const expiresAt =
      providerExpiry && !Number.isNaN(providerExpiry.getTime())
        ? providerExpiry.toISOString()
        : new Date(
            Date.now() + EXPIRY_MINUTES * 60 * 1000
          ).toISOString();

    const paymentRecord = {
      id: paymentId,
      reference: reference,

      customerName: customerName,
      email: email,
      phone: phone,

      passwordHash: passwordHash,

      amount: amount,
      amountKobo: amountKobo,

      method: "checkout",
      provider: "movantra",

      accountNumber: accountNumber,
      accountName: accountName,
      bankName: bankName,

      status: "pending",
      statusTokenHash: hashToken(statusToken),

      activation: true,

      createdAt: nowISO,
      processedAt: null,
      activationExpiresAt: expiresAt
    };

    // Re-read before saving to avoid overwriting newer payment records.
    const latestPayments = safeArray(
      await readJSON(PAYMENTS_FILE, [])
    );

    for (const payment of latestPayments) {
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

    latestPayments.push(paymentRecord);

    await writeJSON(PAYMENTS_FILE, latestPayments);

    return send(res, 200, {
      success: true,
      paymentId: paymentId,
      statusToken: statusToken,
      reference: reference,

      account_number: accountNumber,
      account_name: accountName,
      bank_name: bankName,

      amount: amount,
      amount_kobo: amountKobo,

      expires_at: expiresAt,
      status_text: "Awaiting payment",
      mode: "checkout"
    });

  } catch (error) {
    console.error(
      "[RIDELESSCHAT] CREATE CHECKOUT ERROR:",
      error
    );

    return send(res, 500, {
      success: false,
      message: "Unable to create payment. Please try again."
    });
  }
};
