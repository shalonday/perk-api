// Sends untrusted submission proposals to an administrator for manual review.
const nodemailer = require("nodemailer");
const {
  InvalidSubmissionError,
  transformSubmissionToCypher,
} = require("./transformSubmissionToCypher");

/**
 * Emails a Cypher proposal without executing it.
 *
 * @param {import("express").Request} req - Submission request.
 * @param {import("express").Response} res - Express response.
 * @param {import("express").NextFunction} next - Express error handler.
 * @returns {Promise<import("express").Response | void>} Delivery result.
 */
async function submitIngest(req, res, next) {
  const { tree, addedBy } = req.body ?? {};
  console.log("tree: " + tree);
  let query;
  try {
    query = transformSubmissionToCypher(tree, addedBy);
    console.log("query: " + query);
  } catch (error) {
    if (!(error instanceof InvalidSubmissionError)) return next(error);
    return res.status(400).json({ error: error.message });
  }
  if (query.length > 50000) {
    return res.status(400).json({
      error: "The generated query must be at most 50,000 characters.",
    });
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
    return res.status(200).json({ message: "Submission sent for review." });
  } catch (error) {
    console.error("Unable to send ingestion submission:", error);
    return res
      .status(502)
      .json({ error: "Unable to send the submission email." });
  }
}

module.exports = { submitIngest };
