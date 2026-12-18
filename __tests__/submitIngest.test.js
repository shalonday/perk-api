jest.mock("nodemailer", () => ({ createTransport: jest.fn() }));
jest.mock("../services/service", () => ({
  getDriver: jest.fn(),
  readUniversalTree: jest.fn(),
  readPath: jest.fn(),
  readShortestPath: jest.fn(),
  chatbotSearch: jest.fn(),
  chatbotMaterialRequest: jest.fn(),
  chatbotChat: jest.fn(),
}));

const nodemailer = require("nodemailer");
const request = require("supertest");
const neo4jService = require("../services/service");
const app = require("../app");

const originalEnv = process.env;
const originalFetch = global.fetch;
const sendMail = jest.fn();
const submission = {
  addedBy: "client-spoof@example.com",
  tree: {
    nodes: [
      { uuid: "url-id", type: "url", name: "https://example.com/lesson" },
      { uuid: "existing", type: "skill", name: "Existing" },
    ],
    links: [{ uuid: "link", source: "existing", target: "url-id" }],
  },
};

let requestIp = 1;

function createAuthResponse(status, user) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => user,
  };
}

function submit(body, token = "user-token") {
  let apiRequest = request(app)
    .post("/ingest/submit")
    .set("X-Forwarded-For", `192.0.2.${requestIp++}`);
  if (token) {
    apiRequest = apiRequest.set("Authorization", `Bearer ${token}`);
  }
  return apiRequest.send(body);
}

beforeEach(() => {
  process.env = {
    ...originalEnv,
    SUPABASE_URL: "https://project.supabase.co",
    SUPABASE_PUBLISHABLE_KEY: "sb_publishable_test",
    SMTP_HOST: "smtp.example.com",
    SMTP_PORT: "587",
    SMTP_USER: "sender@example.com",
    SMTP_PASSWORD: "test-password",
    SMTP_FROM: "sender@example.com",
    ADMIN_EMAIL: "admin@example.com",
  };
  global.fetch = jest.fn(async (_url, options) => {
    const token = options.headers.Authorization.split(" ")[1];
    if (token === "invalid-token") return createAuthResponse(401, {});
    if (token === "auth-unavailable") return createAuthResponse(503, {});

    return createAuthResponse(200, {
      id: "verified-user-id",
      email:
        token === "admin-token"
          ? "admin-user@example.com"
          : token === "missing-email"
            ? null
            : "verified-user@example.com",
      app_metadata:
        token === "admin-token"
          ? { wbp_admin: true }
          : token === "string-admin-flag"
            ? { wbp_admin: "true" }
            : {},
    });
  });
  nodemailer.createTransport.mockReturnValue({ sendMail });
  sendMail.mockResolvedValue({ accepted: ["admin@example.com"], rejected: [] });
});

afterEach(() => {
  process.env = originalEnv;
  global.fetch = originalFetch;
  jest.clearAllMocks();
});

describe("POST /ingest/submit", () => {
  test("requireSupabaseUser(valid non-admin token) => emails using verified identity", async () => {
    const response = await submit(submission);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ outcome: "sent_for_review" });
    expect(global.fetch).toHaveBeenCalledWith(
      "https://project.supabase.co/auth/v1/user",
      {
        headers: {
          apikey: "sb_publishable_test",
          Authorization: "Bearer user-token",
        },
      },
    );
    expect(sendMail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "admin@example.com",
        text: expect.stringContaining(
          'MERGE (url:URL {name: "https://example.com/lesson"})',
        ),
      }),
    );
    expect(sendMail.mock.calls[0][0].text).toContain(
      'url.added_by = "verified-user@example.com"',
    );
    expect(sendMail.mock.calls[0][0].text).not.toContain(
      "client-spoof@example.com",
    );
    expect(neo4jService.getDriver).not.toHaveBeenCalled();
  });

  test("requireSupabaseUser(missing or invalid bearer token) => rejects without submission", async () => {
    expect((await submit(submission, null)).status).toBe(401);
    expect((await submit(submission, "invalid-token")).status).toBe(401);
    expect(sendMail).not.toHaveBeenCalled();
    expect(neo4jService.getDriver).not.toHaveBeenCalled();
  });

  test("requireSupabaseUser(unavailable Auth service) => fails closed", async () => {
    expect((await submit(submission, "auth-unavailable")).status).toBe(503);
    expect(sendMail).not.toHaveBeenCalled();
    expect(neo4jService.getDriver).not.toHaveBeenCalled();
  });

  test("requireSupabaseUser(missing configuration) => fails closed", async () => {
    const log = jest.spyOn(console, "error").mockImplementation(() => {});
    delete process.env.SUPABASE_PUBLISHABLE_KEY;
    expect((await submit(submission)).status).toBe(503);
    expect(global.fetch).not.toHaveBeenCalled();
    expect(sendMail).not.toHaveBeenCalled();
    log.mockRestore();
  });

  test("submitIngest(admin token) => executes generated query and closes Neo4j session", async () => {
    const run = jest.fn().mockResolvedValue({ records: [{}] });
    const close = jest.fn().mockResolvedValue(undefined);
    const executeWrite = jest.fn((callback) => callback({ run }));
    neo4jService.getDriver.mockResolvedValue({
      session: jest.fn(() => ({ executeWrite, close })),
    });

    const response = await submit(submission, "admin-token");

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ outcome: "executed" });
    expect(run).toHaveBeenCalledWith(
      expect.stringContaining('url.added_by = "admin-user@example.com"'),
    );
    expect(run.mock.calls[0][0]).not.toContain("client-spoof@example.com");
    expect(executeWrite).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(sendMail).not.toHaveBeenCalled();
  });

  test("submitIngest(admin token with missing existing skill) => returns conflict", async () => {
    const close = jest.fn().mockResolvedValue(undefined);
    const executeWrite = jest.fn((callback) =>
      callback({ run: jest.fn().mockResolvedValue({ records: [] }) }),
    );
    neo4jService.getDriver.mockResolvedValue({
      session: jest.fn(() => ({ executeWrite, close })),
    });

    const response = await submit(submission, "admin-token");

    expect(response.status).toBe(409);
    expect(response.body.error).toMatch(/skills no longer exist/i);
    expect(close).toHaveBeenCalledTimes(1);
    expect(sendMail).not.toHaveBeenCalled();
  });

  test("submitIngest(admin token with Neo4j failure) => returns error and closes session", async () => {
    const log = jest.spyOn(console, "error").mockImplementation(() => {});
    const close = jest.fn().mockResolvedValue(undefined);
    const executeWrite = jest
      .fn()
      .mockRejectedValue(new Error("Neo4j unavailable"));
    neo4jService.getDriver.mockResolvedValue({
      session: jest.fn(() => ({ executeWrite, close })),
    });

    const response = await submit(submission, "admin-token");

    expect(response.status).toBe(502);
    expect(response.body.error).toMatch(/Neo4j/i);
    expect(close).toHaveBeenCalledTimes(1);
    expect(sendMail).not.toHaveBeenCalled();
    log.mockRestore();
  });

  test("submitIngest(non-boolean admin flag) => keeps proposal in review flow", async () => {
    const response = await submit(submission, "string-admin-flag");
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ outcome: "sent_for_review" });
    expect(neo4jService.getDriver).not.toHaveBeenCalled();
    expect(sendMail).toHaveBeenCalledTimes(1);
  });

  test("submitIngest(authenticated user without email) => rejects submission", async () => {
    const response = await submit(submission, "missing-email");
    expect(response.status).toBe(403);
    expect(sendMail).not.toHaveBeenCalled();
    expect(neo4jService.getDriver).not.toHaveBeenCalled();
  });

  test("submitIngest(invalid graph or oversized proposal) => 400 without email", async () => {
    const invalidSubmissions = [
      { query: "RETURN 1" },
      { ...submission, tree: null },
      { ...submission, tree: { nodes: [null], links: [] } },
      { ...submission, tree: { ...submission.tree, links: [null] } },
      {
        ...submission,
        tree: {
          ...submission.tree,
          nodes: [{ uuid: "url", type: "url", name: "x".repeat(50001) }],
        },
      },
    ];
    for (const body of invalidSubmissions) {
      expect((await submit(body)).status).toBe(400);
    }
    expect(sendMail).not.toHaveBeenCalled();
  });

  test("submitIngest(valid graph with SMTP errors) => 503 or 502", async () => {
    const log = jest.spyOn(console, "error").mockImplementation(() => {});
    delete process.env.ADMIN_EMAIL;
    expect((await submit(submission)).status).toBe(503);
    process.env.ADMIN_EMAIL = "admin@example.com";
    sendMail.mockRejectedValueOnce(new Error("SMTP failed"));
    expect((await submit(submission)).status).toBe(502);
    log.mockRestore();
  });

  test("submitIngest(valid graph with rejected recipient) => 502 using implicit TLS", async () => {
    const log = jest.spyOn(console, "error").mockImplementation(() => {});
    process.env.SMTP_PORT = "465";
    sendMail.mockResolvedValueOnce({
      accepted: [],
      rejected: ["admin@example.com"],
    });
    const response = await submit(submission);
    expect(response.status).toBe(502);
    expect(nodemailer.createTransport).toHaveBeenCalledWith(
      expect.objectContaining({ port: 465, secure: true, requireTLS: false }),
    );
    log.mockRestore();
  });
});
