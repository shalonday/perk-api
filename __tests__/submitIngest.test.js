jest.mock("nodemailer", () => ({ createTransport: jest.fn() }));

const nodemailer = require("nodemailer");
const request = require("supertest");
const app = require("../app");

const originalEnv = process.env;
const sendMail = jest.fn();
const submission = {
  addedBy: "learner@example.com",
  tree: {
    nodes: [
      { uuid: "url-id", type: "url", name: "https://example.com/lesson" },
      { uuid: "existing", type: "skill", name: "Existing" },
    ],
    links: [{ uuid: "link", source: "existing", target: "url-id" }],
  },
};

beforeEach(() => {
  process.env = {
    ...originalEnv,
    SMTP_HOST: "smtp.example.com",
    SMTP_PORT: "587",
    SMTP_USER: "sender@example.com",
    SMTP_PASSWORD: "test-password",
    SMTP_FROM: "sender@example.com",
    ADMIN_EMAIL: "admin@example.com",
  };
  nodemailer.createTransport.mockReturnValue({ sendMail });
  sendMail.mockResolvedValue({ accepted: ["admin@example.com"], rejected: [] });
});

afterEach(() => {
  process.env = originalEnv;
  jest.clearAllMocks();
});

describe("POST /ingest/submit", () => {
  test("submitIngest(valid graph) => emails generated proposal over TLS", async () => {
    const response = await request(app).post("/ingest/submit").send(submission);
    expect(response.status).toBe(200);
    expect(nodemailer.createTransport).toHaveBeenCalledWith(
      expect.objectContaining({
        port: 587,
        secure: false,
        requireTLS: true,
        auth: { user: "sender@example.com", pass: "test-password" },
      }),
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
      'url.added_by = "learner@example.com"',
    );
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
      expect(
        (await request(app).post("/ingest/submit").send(body)).status,
      ).toBe(400);
    }
    expect(sendMail).not.toHaveBeenCalled();
  });

  test("submitIngest(valid graph with SMTP errors) => 503 or 502", async () => {
    const log = jest.spyOn(console, "error").mockImplementation(() => {});
    delete process.env.ADMIN_EMAIL;
    expect(
      (await request(app).post("/ingest/submit").send(submission)).status,
    ).toBe(503);
    process.env.ADMIN_EMAIL = "admin@example.com";
    sendMail.mockRejectedValueOnce(new Error("SMTP failed"));
    expect(
      (await request(app).post("/ingest/submit").send(submission)).status,
    ).toBe(502);
    log.mockRestore();
  });

  test("submitIngest(valid graph with rejected recipient) => 502 using implicit TLS", async () => {
    const log = jest.spyOn(console, "error").mockImplementation(() => {});
    process.env.SMTP_PORT = "465";
    sendMail.mockResolvedValueOnce({
      accepted: [],
      rejected: ["admin@example.com"],
    });
    const response = await request(app).post("/ingest/submit").send(submission);
    expect(response.status).toBe(502);
    expect(nodemailer.createTransport).toHaveBeenCalledWith(
      expect.objectContaining({ port: 465, secure: true, requireTLS: false }),
    );
    log.mockRestore();
  });
});
