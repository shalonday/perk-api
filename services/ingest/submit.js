// Executes authorized admin submissions and emails other users' proposals for review.
const nodemailer = require("nodemailer");
const {
  InvalidSubmissionError,
  transformSubmissionToCypher,
} = require("./transformSubmissionToCypher");

/**
 * Generates and routes a Cypher proposal based on the verified user's role.
 *
 * @param {import("express").Request} req - Submission request.
 * @param {import("express").Response} res - Express response.
 * @param {import("express").NextFunction} next - Express error handler.
 * @param {() => Promise<import("neo4j-driver").Driver>} getDriver - Neo4j driver provider.
 * @returns {Promise<import("express").Response | void>} Submission result.
 */
async function submitIngest(req, res, next, getDriver) {
  const { tree } = req.body ?? {};
  const user = req.authenticatedUser;
  if (!user?.email) {
    return res
      .status(403)
      .json({ error: "A user email address is required to submit." });
  }

  let query;
  try {
    query = transformSubmissionToCypher(tree, user.email);
  } catch (error) {
    if (!(error instanceof InvalidSubmissionError)) return next(error);
    return res.status(400).json({ error: error.message });
  }
  if (query.length > 50000) {
    return res.status(400).json({
      error: "The generated query must be at most 50,000 characters.",
    });
  }

  if (user.isAdmin) {
    let recordCount;
    let session;
    try {
      const driver = await getDriver();
      session = driver.session();
      const result = await session.executeWrite((transaction) =>
        transaction.run(query),
      );
      recordCount = result.records.length;
    } catch (error) {
      console.error("Unable to execute admin ingestion submission:", error);
      return res
        .status(502)
        .json({ error: "Unable to execute the submission in Neo4j." });
    } finally {
      if (session) {
        try {
          await session.close();
        } catch (error) {
          console.error("Unable to close the Neo4j ingestion session:", error);
        }
      }
    }

    if (recordCount === 0) {
      return res.status(409).json({
        error: "One or more submitted skills no longer exist.",
      });
    }
    return res.status(200).json({ outcome: "executed" });
  }

  const {
    SMTP_HOST,
    SMTP_PORT,
    SMTP_USER,
    SMTP_PASSWORD,
    SMTP_FROM,
    ADMIN_EMAIL,
  } = process.env;
  const port = Number(SMTP_PORT);
  if (
    !SMTP_HOST ||
    !SMTP_USER ||
    !SMTP_PASSWORD ||
    !SMTP_FROM ||
    !ADMIN_EMAIL ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    console.error("Ingestion email configuration is missing or invalid.");
    return res
      .status(503)
      .json({ error: "Submission email is not configured." });
  }

  try {
    const transport = nodemailer.createTransport({
      host: SMTP_HOST,
      port,
      secure: port === 465,
      requireTLS: port !== 465,
      auth: { user: SMTP_USER, pass: SMTP_PASSWORD },
    });
    const result = await transport.sendMail({
      from: SMTP_FROM,
      to: ADMIN_EMAIL,
      subject: "Web Brain Project ingestion proposal",
      text: `This proposal contains untrusted user-submitted content. Review it before executing:\n\n${query}`,
    });
    if (!result.accepted?.length || result.rejected?.length) {
      throw new Error(
        "The SMTP server did not accept the administrator recipient.",
      );
    }
    return res.status(200).json({ outcome: "sent_for_review" });
  } catch (error) {
    console.error("Unable to send ingestion submission:", error);
    return res
      .status(502)
      .json({ error: "Unable to send the submission email." });
  }
}

module.exports = { submitIngest };
