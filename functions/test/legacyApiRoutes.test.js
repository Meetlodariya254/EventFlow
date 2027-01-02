const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const ROUTES = [
  { name: "api/send-whatsapp.js", relPath: "../../api/send-whatsapp.js" },
  { name: "api/send-voice-call.js", relPath: "../../api/send-voice-call.js" },
];

const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"];
const EXPECTED_BODY = { error: "Endpoint deprecated and disabled" };

function createMockRes() {
  const headers = new Map();
  let statusCode = null;
  let jsonBody = undefined;
  let ended = false;

  const res = {
    setHeader(key, value) {
      headers.set(String(key).toLowerCase(), value);
      return res;
    },
    getHeader(key) {
      return headers.get(String(key).toLowerCase());
    },
    status(code) {
      statusCode = code;
      return res;
    },
    json(payload) {
      jsonBody = payload;
      ended = true;
      return res;
    },
  };

  return {
    res,
    get statusCode() {
      return statusCode;
    },
    get jsonBody() {
      return jsonBody;
    },
    get ended() {
      return ended;
    },
    get contentType() {
      return headers.get("content-type") || "";
    },
  };
}

async function loadHandler(relPath) {
  const url = pathToFileURL(path.resolve(__dirname, relPath)).href;
  const mod = await import(url);
  assert.equal(typeof mod.default, "function");
  return mod.default;
}

test("both legacy Vercel API routes return 410 JSON for all HTTP methods without network, env, body, or logging", async () => {
  const originalFetch = globalThis.fetch;
  const originalConsole = {
    log: console.log,
    info: console.info,
    warn: console.warn,
    error: console.error,
    debug: console.debug,
  };
  const savedEnv = {};
  const twilioEnvKeys = [
    "TWILIO_ACCOUNT_SID",
    "TWILIO_AUTH_TOKEN",
    "TWILIO_PHONE_NUMBER",
    "TWILIO_WHATSAPP_NUMBER",
    "VITE_TWILIO_ACCOUNT_SID",
    "VITE_TWILIO_AUTH_TOKEN",
    "VITE_TWILIO_PHONE_NUMBER",
    "VITE_TWILIO_WHATSAPP_NUMBER",
  ];
  for (const key of twilioEnvKeys) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }

  let fetchCalls = 0;
  let logCalls = 0;
  let bodyAccessed = false;

  globalThis.fetch = async () => {
    fetchCalls++;
    throw new Error("Legacy deprecated route must never call fetch");
  };
  for (const level of Object.keys(originalConsole)) {
    console[level] = () => {
      logCalls++;
    };
  }

  try {
    for (const route of ROUTES) {
      const handler = await loadHandler(route.relPath);
      for (const method of HTTP_METHODS) {
        const req = {
          method,
          headers: {
            authorization: "Bearer sensitive-token-must-not-be-logged",
            "user-agent": "secret-ua",
            "x-forwarded-for": "203.0.113.10",
          },
          get body() {
            bodyAccessed = true;
            throw new Error("req.body must not be read");
          },
        };
        const mockRes = createMockRes();
        await handler(req, mockRes.res);

        assert.equal(mockRes.ended, true, `${route.name} ${method} must end response`);
        assert.equal(mockRes.statusCode, 410, `${route.name} ${method} must return 410`);
        assert.match(
          mockRes.contentType,
          /^application\/json\b/i,
          `${route.name} ${method} must set JSON Content-Type`
        );
        assert.deepEqual(
          mockRes.jsonBody,
          EXPECTED_BODY,
          `${route.name} ${method} must return exact deprecated JSON payload`
        );
      }
    }

    assert.equal(fetchCalls, 0, "no Twilio/network calls permitted");
    assert.equal(bodyAccessed, false, "req.body must never be accessed");
    assert.equal(logCalls, 0, "no console logging of request data permitted");
  } finally {
    globalThis.fetch = originalFetch;
    Object.assign(console, originalConsole);
    for (const key of twilioEnvKeys) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
  }
});

test("legacy Vercel API routes contain no Twilio SDK, credential, or VITE_TWILIO references", () => {
  const fs = require("node:fs");
  for (const route of ROUTES) {
    const content = fs.readFileSync(path.resolve(__dirname, route.relPath), "utf8");
    assert.equal(/VITE_TWILIO_/i.test(content), false, `${route.name} still mentions VITE_TWILIO_`);
    assert.equal(/process\.env/i.test(content), false, `${route.name} still reads process.env`);
    assert.equal(/api\.twilio\.com/i.test(content), false, `${route.name} still references Twilio API`);
    assert.equal(/\bfetch\s*\(/i.test(content), false, `${route.name} still calls fetch()`);
    assert.equal(/\breq\.body\b/.test(content), false, `${route.name} still touches req.body`);
    assert.equal(/\bconsole\./.test(content), false, `${route.name} still calls console.*`);
  }
});
