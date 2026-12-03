
const crypto = require("crypto");

const {
  readJSON,
  writeJSON
} = require("../lib/github-storage");

const PAYMENTS_FILE = "data/payments.json";
const USERS_FILE = "data/users.json";
const SESSIONS_FILE = "data/sessions.json";

const ACTIVATION_PRICES_KOBO = [
  10000,
  520000
];

const SESSION_DURATION_DAYS = 30;

function send(res, statusCode, payload) {
  return res.status(statusCode).json(payload);
}

function hashToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function safeCompare(a, b) {
  if (
    typeof a !== "string" ||
    typeof b !== "string" ||
    !/^[a-f0-9]{64}$/i.test(a) ||
    !/^[a-f0-9]{64}$/i.test(b)
  ) {
    return false;
  }

  return crypto.timingSafeEqual(
    Buffer.from(a, "hex"),
    Buffer.from(b, "hex")
  );
}

function normalizeEmail(value) {
  return String(value || "").trim().toLowerCase();
}

function normalizePhone(value) {
  return String(value || "").replace(/\D/g, "");
}

function createSession(user) {
  const token = crypto.randomBytes(32).toString("hex");
  const now = Date.now();

  const expiresAt = new Date(
    now + SESSION_DURATION_DAYS * 24 * 60 * 60 * 1000
  ).toISOString();

  return {
    token,
    session: {
      id: crypto.randomUUID(),
      tokenHash: hashToken(token),
      userId: user.id,
      paymentId: user.paymentId,
      createdAt: new Date(now).toISOString(),
      expiresAt
    }
  };
}

/* PALMPAY VERIFICATION */

async function verifyPalmPay(reference, secret) {
  const response = await fetch(
    "https://api.movantrapay.com/v1/palmpay/checkout/" +
      encodeURIComponent(reference),
    {
      method: "GET",
      headers: {
        "Authorization": `Bearer ${secret}`,
        "Accept": "application/json"
      }
    }
  );

  const raw = await response.text();

  let result;

  try {
    result = JSON.parse(raw);
  } catch {
    console.error(
      "[RIDELESSCHAT PALMPAY VERIFY DIAGNOSTIC]",
      JSON.stringify({
        httpStatus: response.status,
        responseType: "non-json",
        responsePreview: raw.slice(0, 500)
      })
    );

    throw new Error("Invalid PalmPay verification response.");
  }

  console.log(
    "[RIDELESSCHAT PALMPAY VERIFY DIAGNOSTIC]",
    JSON.stringify({
      httpStatus: response.status,
      topLevelKeys: Object.keys(result || {}),
      statusValue: result.status,
      hasData: !!result.data,
      message: result.message || null
    })
  );

  if (!response.ok) {
    throw new Error(
      result.message || "PalmPay verification request failed."
    );
  }

  if (result.status === false) {
    throw new Error(
      result.message || "PalmPay rejected the verification request."
    );
  }

  const data = result.data || result;

  if (!data || typeof data !== "object") {
    throw new Error("PalmPay returned incomplete verification data.");
  }

  return data;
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
    const { paymentId, statusToken } = req.body || {};

    if (
      typeof paymentId !== "string" ||
      typeof statusToken !== "string" ||
      !paymentId.trim() ||
      !statusToken.trim()
    ) {
      return send(res, 400, {
        status: false,
        message: "Invalid payment details."
      });
    }

    const secret = process.env.MOVANTRA_SECRET_KEY;

    if (!secret) {
      throw new Error("Payment provider configuration is missing.");
    }

    const [
      paymentsResult,
      usersResult,
      sessionsResult
    ] = await Promise.all([
      readJSON(PAYMENTS_FILE, []),
      readJSON(USERS_FILE, []),
      readJSON(SESSIONS_FILE, [])
    ]);

    const payments = Array.isArray(paymentsResult.data)
      ? paymentsResult.data
      : [];

    const users = Array.isArray(usersResult.data)
      ? usersResult.data
      : [];

    let sessions = Array.isArray(sessionsResult.data)
      ? sessionsResult.data
      : [];

    const payment = payments.find(item =>
      item.id === paymentId &&
      item.provider === "movantra" &&
      item.method === "palmpay" &&
      item.activation === true &&
      ACTIVATION_PRICES_KOBO.includes(Number(item.amountKobo))
    );

    if (
      !payment ||
      !safeCompare(
        payment.statusTokenHash,
        hashToken(statusToken)
      )
    ) {
      return send(res, 404, {
        status: false,
        message: "Payment record not found."
      });
    }

    /* SUPERSEDED PAYMENT */

    if (payment.status === "superseded") {
      return send(res, 200, {
        status: true,
        paymentStatus: "superseded",
        activated: false,
        message: "This payment has been replaced by a newly selected amount."
      });
    }

    /* APPROVED PAYMENT */

    if (payment.status === "approved") {
      const activeUser = users.find(user =>
        user.paymentId === payment.id &&
        user.status === "active"
      );

      if (!activeUser || !activeUser.id) {
        return send(res, 200, {
          status: true,
          paymentStatus: "pending",
          activated: false
        });
      }

      const now = Date.now();

      sessions = sessions.filter(session => {
        const expiry = new Date(session.expiresAt).getTime();
        return Number.isFinite(expiry) && expiry > now;
      });

      const newSession = createSession(activeUser);

      sessions.push(newSession.session);

      await writeJSON(
        SESSIONS_FILE,
        sessions,
        sessionsResult.sha
      );

      return send(res, 200, {
        status: true,
        paymentStatus: "approved",
        activated: true,
        token: newSession.token,
        expiresAt: newSession.session.expiresAt,
        user: {
          id: activeUser.id,
          name: activeUser.name || activeUser.fullName || "",
          email: activeUser.email || "",
          phone: activeUser.phone || ""
        }
      });
    }

    /* ONLY PENDING PAYMENTS CAN PROCEED */

    if (payment.status !== "pending") {
      return send(res, 200, {
        status: true,
        paymentStatus: payment.status || "pending",
        activated: false
      });
    }

    /* CHECK FOR A NEWER REGISTRATION PAYMENT */

    const paymentEmail = normalizeEmail(payment.email);
    const paymentPhone = normalizePhone(payment.phone);

    const newerPaymentExists = payments.some(item => {
      if (
        item.id === payment.id ||
        item.activation !== true ||
        item.provider !== "movantra" ||
        item.method !== "palmpay"
      ) {
        return false;
      }

      const sameEmail =
        normalizeEmail(item.email) === paymentEmail;

      const samePhone =
        normalizePhone(item.phone) === paymentPhone;

      const isNewer =
        new Date(item.createdAt || 0).getTime() >
        new Date(payment.createdAt || 0).getTime();

      return (
        (sameEmail || samePhone) &&
        isNewer &&
        (
          item.status === "pending" ||
          item.status === "approved"
        )
      );
    });

    if (newerPaymentExists) {
      payment.status = "superseded";
      payment.supersededAt = new Date().toISOString();
      payment.supersededReason =
        "A newer payment attempt exists";

      await writeJSON(
        PAYMENTS_FILE,
        payments,
        paymentsResult.sha
      );

      return send(res, 200, {
        status: true,
        paymentStatus: "superseded",
        activated: false
      });
    }

    /* VERIFY DIRECTLY WITH PALMPAY */

    const verification = await verifyPalmPay(
      payment.reference,
      secret
    );

    if (
      String(verification.reference || "") !==
      String(payment.reference)
    ) {
      throw new Error("PalmPay reference does not match.");
    }

    const verifiedAmount = Number(verification.amount_kobo);

    if (
      !ACTIVATION_PRICES_KOBO.includes(Number(payment.amountKobo)) ||
      verifiedAmount !== Number(payment.amountKobo)
    ) {
      return send(res, 400, {
        status: false,
        message: "Verified payment amount does not match the selected activation amount."
      });
    }

    const isPaid =
      verification.paid === true ||
      String(verification.status || "").toLowerCase() === "paid";

    if (!isPaid) {
      const expiry = payment.activationExpiresAt
        ? new Date(payment.activationExpiresAt).getTime()
        : 0;

      if (
        Number.isFinite(expiry) &&
        expiry > 0 &&
        Date.now() > expiry
      ) {
        payment.status = "expired";

        await writeJSON(
          PAYMENTS_FILE,
          payments,
          paymentsResult.sha
        );

        return send(res, 200, {
          status: true,
          paymentStatus: "expired",
          activated: false
        });
      }

      return send(res, 200, {
        status: true,
        paymentStatus: "pending",
        activated: false
      });
    }

    /* PAYMENT CONFIRMED: CREATE ACCOUNT */

    if (!payment.passwordHash) {
      throw new Error("Pending payment has no stored password hash.");
    }

    let user = users.find(item =>
      item.paymentId === payment.id
    );

    if (!user) {
      const existingAccount = users.find(item =>
        normalizeEmail(item.email) === paymentEmail ||
        normalizePhone(item.phone) === paymentPhone
      );

      if (existingAccount) {
        return send(res, 409, {
          status: false,
          message: "An account already exists with these details."
        });
      }

      const nowISO = new Date().toISOString();

      user = {
        id: "RC-USER-" +
          crypto.randomBytes(8).toString("hex").toUpperCase(),
        fullName: payment.customerName,
        email: paymentEmail,
        phone: payment.phone,
        passwordHash: payment.passwordHash,
        status: "active",
        paymentId: payment.id,
        createdAt: nowISO,
        activatedAt: nowISO
      };

      users.push(user);

      await writeJSON(
        USERS_FILE,
        users,
        usersResult.sha
      );
    }

    /* MARK PAYMENT APPROVED */

    payment.status = "approved";
    payment.processedAt = new Date().toISOString();
    payment.approvalSource = "palmpay_verification";
    payment.providerPaymentStatus = verification.status;
    payment.passwordHash = null;

    await writeJSON(
      PAYMENTS_FILE,
      payments,
      paymentsResult.sha
    );

    /* CREATE LOGIN SESSION */

    const now = Date.now();

    sessions = sessions.filter(session => {
      const expiry = new Date(session.expiresAt).getTime();
      return Number.isFinite(expiry) && expiry > now;
    });

    const newSession = createSession(user);

    sessions.push(newSession.session);

    await writeJSON(
      SESSIONS_FILE,
      sessions,
      sessionsResult.sha
    );

    console.log(
      "[RIDELESSCHAT] PalmPay activation approved:",
      payment.id
    );

    return send(res, 200, {
      status: true,
      paymentStatus: "approved",
      activated: true,
      token: newSession.token,
      expiresAt: newSession.session.expiresAt,
      user: {
        id: user.id,
        name: user.name || user.fullName || "",
        email: user.email || "",
        phone: user.phone || ""
      }
    });

  } catch (error) {
    console.error(
      "[RIDELESSCHAT PALMPAY PAYMENT STATUS]",
      error.message
    );

    return send(res, 500, {
      status: false,
      message: "Unable to verify payment. Please try again."
    });
  }
};
