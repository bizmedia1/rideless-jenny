
const crypto = require("crypto");
const { readJSON, writeJSON } = require("../lib/github-storage");

const PAYMENTS_FILE = "data/payments.json";
const USERS_FILE = "data/users.json";

const ACTIVATION_PRICES = {
  3700: 370000,
  5200: 520000
};

const ACTIVATION_EXPIRY_MINUTES = 50;

const PALMPAY_CHECKOUT_URL =
  "https://api.movantrapay.com/v1/palmpay/checkout";

function normalizeEmail(value) {
  return String(value || "").trim().toLowerCase();
}

function normalizePhone(value) {
  return String(value || "").replace(/\D/g, "");
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return `scrypt$${salt}$${hash}`;
}

function makeReference() {
  return "rc_" + Date.now() + "_" + crypto.randomBytes(5).toString("hex");
}

function makePaymentId() {
  return "PAY-RIDELESSCHAT-" +
    crypto.randomBytes(8).toString("hex").toUpperCase();
}

function makeStatusToken() {
  return crypto.randomBytes(32).toString("hex");
}

function hashToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function send(res, statusCode, data) {
  return res.status(statusCode).json(data);
}

function sanitizeProviderResponse(value, key) {
  const sensitiveKey =
    /secret|token|password|authorization|email|phone|customer.?name|account.?number|checkout.?url|sign.?key/i;

  if (key && sensitiveKey.test(key)) {
    return "[REDACTED]";
  }

  if (Array.isArray(value)) {
    return value.map(item => sanitizeProviderResponse(item));
  }

  if (value && typeof value === "object") {
    const clean = {};

    for (const [childKey, childValue] of Object.entries(value)) {
      clean[childKey] = sanitizeProviderResponse(
        childValue,
        childKey
      );
    }

    return clean;
  }

  return value;
}

module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Cache-Control", "no-store");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  if (req.method !== "POST") {
    return send(res, 405, {
      status: false,
      message: "Method not allowed."
    });
  }

  try {
    const secret = process.env.MOVANTRA_SECRET_KEY;

    if (!secret) {
      throw new Error("Payment provider configuration is missing.");
    }

    const body = req.body || {};

    const customerName = String(body.customer_name || "").trim();
    const customerEmail = normalizeEmail(body.customer_email);
    const customerPhone = String(body.customer_phone || "").trim();
    const normalizedPhone = normalizePhone(customerPhone);
    const password = String(body.password || "");

    const selectedAmount = Number(body.amount);
    const selectedAmountKobo = ACTIVATION_PRICES[selectedAmount];

    if (!selectedAmountKobo) {
      return send(res, 400, {
        status: false,
        message: "Please select a valid activation amount."
      });
    }

    if (!customerName || customerName.length < 2) {
      return send(res, 400, {
        status: false,
        message: "Enter your full name."
      });
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail)) {
      return send(res, 400, {
        status: false,
        message: "Enter a valid email address."
      });
    }

    if (normalizedPhone.length < 7) {
      return send(res, 400, {
        status: false,
        message: "Enter a valid phone number."
      });
    }

    if (password.length < 6) {
      return send(res, 400, {
        status: false,
        message: "Password must contain at least 6 characters."
      });
    }

    const [usersResult] = await Promise.all([
      readJSON(USERS_FILE, []),
      readJSON(PAYMENTS_FILE, [])
    ]);

    const users = Array.isArray(usersResult.data)
      ? usersResult.data
      : [];

    const existingUser = users.find(user =>
      normalizeEmail(user.email) === customerEmail ||
      normalizePhone(user.phone) === normalizedPhone
    );

    if (existingUser) {
      return send(res, 409, {
        status: false,
        message: "An account with this email address or phone number already exists. Please log in."
      });
    }

    const reference = makeReference();
    const paymentId = makePaymentId();
    const statusToken = makeStatusToken();
    const passwordHash = hashPassword(password);

    const providerPayload = {
      reference,
      amount_kobo: selectedAmountKobo,
      title: "Ridelesschat Account Activation",
      customer_name: customerName,
      customer_email: customerEmail,
      customer_phone: customerPhone
    };

    if (process.env.PALMPAY_CALLBACK_URL) {
      providerPayload.callback_url =
        process.env.PALMPAY_CALLBACK_URL;
    }

    const providerResponse = await fetch(
      PALMPAY_CHECKOUT_URL,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${secret}`
        },
        body: JSON.stringify(providerPayload)
      }
    );

    const rawResponse = await providerResponse.text();

    let providerResult;

    try {
      providerResult = JSON.parse(rawResponse);
    } catch {
      console.error(
        "[RIDELESSCHAT] PALMPAY NON-JSON RESPONSE:",
        JSON.stringify({
          httpStatus: providerResponse.status,
          responsePreview: rawResponse.slice(0, 1000)
        })
      );

      throw new Error(
        "Invalid response received from PalmPay checkout."
      );
    }

    /*
     * PalmPay returns checkout fields at the top level.
     * Also accept a nested data object for compatibility.
     */

    const checkout =
      providerResult &&
      providerResult.data &&
      typeof providerResult.data === "object"
        ? providerResult.data
        : providerResult;

    if (
      !providerResponse.ok ||
      providerResult.status !== true ||
      !checkout.reference ||
      !checkout.checkout_url
    ) {
      console.error(
        "[RIDELESSCHAT] PALMPAY CHECKOUT FAILED:",
        JSON.stringify({
          httpStatus: providerResponse.status,
          response: sanitizeProviderResponse(providerResult)
        })
      );

      return send(res, 502, {
        status: false,
        message:
          providerResult.message ||
          providerResult.error ||
          "Unable to start PalmPay checkout. Please try again."
      });
    }

    if (String(checkout.reference) !== reference) {
      throw new Error(
        "PalmPay returned an unexpected payment reference."
      );
    }

    if (
      checkout.amount_kobo !== undefined &&
      Number(checkout.amount_kobo) !== selectedAmountKobo
    ) {
      throw new Error(
        "PalmPay returned an unexpected payment amount."
      );
    }

    const now = new Date();
    const nowISO = now.toISOString();

    const providerExpiry = checkout.expires_at
      ? new Date(checkout.expires_at)
      : new Date(
          Date.now() + ACTIVATION_EXPIRY_MINUTES * 60 * 1000
        );

    const expiresAt = Number.isFinite(providerExpiry.getTime())
      ? providerExpiry
      : new Date(
          Date.now() + ACTIVATION_EXPIRY_MINUTES * 60 * 1000
        );

    const paymentRecord = {
      id: paymentId,
      customerName,
      email: customerEmail,
      phone: customerPhone,
      passwordHash,
      amount: selectedAmount,
      amountKobo: selectedAmountKobo,
      method: "palmpay",
      provider: "movantra",
      reference,
      checkoutUrl: checkout.checkout_url,
      status: "pending",
      statusTokenHash: hashToken(statusToken),
      activation: true,
      createdAt: nowISO,
      processedAt: null,
      activationExpiresAt: expiresAt.toISOString()
    };

    /*
     * Re-read before saving.
     * Preserve existing records and invalidate older
     * pending activation attempts for this registration.
     */

    const latestPaymentsResult = await readJSON(PAYMENTS_FILE, []);

    const latestPayments = Array.isArray(latestPaymentsResult.data)
      ? latestPaymentsResult.data
      : [];

    for (const oldPayment of latestPayments) {
      const sameEmail =
        normalizeEmail(oldPayment.email) === customerEmail;

      const samePhone =
        normalizePhone(oldPayment.phone) === normalizedPhone;

      if (
        oldPayment.activation === true &&
        oldPayment.status === "pending" &&
        (sameEmail || samePhone)
      ) {
        oldPayment.status = "superseded";
        oldPayment.supersededAt = nowISO;
        oldPayment.supersededReason =
          "New payment amount selected";
      }
    }

    latestPayments.push(paymentRecord);

    await writeJSON(
      PAYMENTS_FILE,
      latestPayments,
      latestPaymentsResult.sha
    );

    return send(res, 200, {
      status: true,
      paymentId,
      statusToken,
      reference,
      checkout_url: checkout.checkout_url,
      amount: selectedAmount,
      amount_kobo: selectedAmountKobo,
      status_text: checkout.status || "pending",
      expires_at: expiresAt.toISOString(),
      mode: checkout.mode || "live"
    });

  } catch (error) {
    console.error(
      "[RIDELESSCHAT] PalmPay checkout creation error:",
      error.message
    );
              
    return send(res, 500, {
      status: false,
      message: "Unable to start account activation. Please try again."
    });
  }
};
