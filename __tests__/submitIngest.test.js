jest.mock("nodemailer", () => ({ createTransport: jest.fn() }));

const nodemailer = require("nodemailer");
const request = require("supertest");
const app = require("../app");

const originalEnv = process.env;
const sendMail = jest.fn();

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
  test("sends the query to the configured administrator over TLS", async () => {
    const response = await request(app)
      .post("/ingest/submit")
      .send({ query: "RETURN 1;" });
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
        text: expect.stringContaining("RETURN 1;"),
      }),
    );
  });

  test("rejects empty or oversized queries without sending email", async () => {
    for (const query of ["", "x".repeat(50001)]) {
      const response = await request(app)
        .post("/ingest/submit")
        .send({ query });
      expect(response.status).toBe(400);
    }
    expect(sendMail).not.toHaveBeenCalled();
  });

  test("reports configuration and SMTP failures", async () => {
    const log = jest.spyOn(console, "error").mockImplementation(() => {});
    delete process.env.ADMIN_EMAIL;
    expect(
      (await request(app).post("/ingest/submit").send({ query: "RETURN 1" }))
        .status,
    ).toBe(503);
    process.env.ADMIN_EMAIL = "admin@example.com";
    sendMail.mockRejectedValueOnce(new Error("SMTP failed"));
    expect(
      (await request(app).post("/ingest/submit").send({ query: "RETURN 1" }))
        .status,
    ).toBe(502);
    log.mockRestore();
  });

  test("uses implicit TLS on port 465 and reports a rejected recipient", async () => {
    const log = jest.spyOn(console, "error").mockImplementation(() => {});
    process.env.SMTP_PORT = "465";
    sendMail.mockResolvedValueOnce({
      accepted: [],
      rejected: ["admin@example.com"],
    });
    const response = await request(app)
      .post("/ingest/submit")
      .send({ query: "RETURN 1" });
    expect(response.status).toBe(502);
    expect(nodemailer.createTransport).toHaveBeenCalledWith(
      expect.objectContaining({ port: 465, secure: true, requireTLS: false }),
    );
    log.mockRestore();
  });
});
