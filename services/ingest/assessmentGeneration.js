// Creates and validates LLM-authored assessment drafts for skill editors.
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { requestAssessmentDraft } = require("./llmClient");

const systemPrompt = readFileSync(
  join(__dirname, "prompts", "assessment_generation_system.txt"),
  "utf8",
);
const MIN_QUESTION_COUNT = 1;
const MAX_QUESTION_COUNT = 10;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

class AssessmentGenerationError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.status = status;
  }
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value, maxLength = 2000) {
  if (typeof value !== "string" || !value.trim()) return null;
  const trimmed = value.trim();
  return trimmed.length <= maxLength ? trimmed : null;
}

function normalized(value) {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

function id(value) {
  return typeof value === "string" && ID_PATTERN.test(value) ? value : null;
}

function onlyKeys(value, keys) {
  return (
    isRecord(value) && Object.keys(value).every((key) => keys.includes(key))
  );
}

function invalid(message) {
  throw new AssessmentGenerationError(`Invalid assessment draft: ${message}.`);
}

function validateInput(body) {
  if (!isRecord(body)) invalidInput("Provide a skill and reference content.");
  const skillName = text(body.skillName, 200);
  const sourceContent = text(body.sourceContent, 20000);
  const sourceTitle =
    body.sourceTitle === undefined || body.sourceTitle === ""
      ? ""
      : text(body.sourceTitle, 500);
  if (!skillName)
    invalidInput("Provide a skill name of at most 200 characters.");
  if (!["prerequisite", "objective"].includes(body.skillRole)) {
    invalidInput("Skill role must be prerequisite or objective.");
  }
  if (!sourceContent) {
    invalidInput("Provide reference content of at most 20,000 characters.");
  }
  if (sourceTitle === null)
    invalidInput("Source title must be at most 500 characters.");
  return { skillName, skillRole: body.skillRole, sourceTitle, sourceContent };
}

function invalidInput(message) {
  throw new AssessmentGenerationError(message, 400);
}

function validateAcceptedAnswers(key) {
  const canonicalAnswer = text(key.canonicalAnswer, 200);
  if (!canonicalAnswer || !Array.isArray(key.acceptedAnswers)) {
    invalid(
      "identification and enumeration items need a canonical answer and accepted answers",
    );
  }
  if (key.acceptedAnswers.length < 1 || key.acceptedAnswers.length > 15) {
    invalid("each answer needs between 1 and 15 accepted forms");
  }
  const acceptedAnswers = key.acceptedAnswers.map((answer) => {
    const value = text(answer, 200);
    if (!value) invalid("accepted answers must be non-empty strings");
    return value;
  });
  const forms = new Set(acceptedAnswers.map(normalized));
  if (
    forms.size !== acceptedAnswers.length ||
    !forms.has(normalized(canonicalAnswer))
  ) {
    invalid(
      "accepted answers must be distinct and include the canonical answer",
    );
  }
  return { canonicalAnswer, acceptedAnswers };
}

function validateEnumeration(key) {
  if (
    !onlyKeys(key, ["orderMatters", "items"]) ||
    typeof key.orderMatters !== "boolean"
  ) {
    invalid("enumeration must define whether order matters");
  }
  if (
    !Array.isArray(key.items) ||
    key.items.length < 2 ||
    key.items.length > 10
  ) {
    invalid("enumeration needs between 2 and 10 distinct items");
  }
  const used = new Set();
  const items = key.items.map((item) => {
    if (!onlyKeys(item, ["canonicalAnswer", "acceptedAnswers"])) {
      invalid(
        "enumeration items must specify a canonical answer and accepted answers",
      );
    }
    const result = validateAcceptedAnswers(item);
    for (const answer of result.acceptedAnswers) {
      const form = normalized(answer);
      if (used.has(form))
        invalid("enumeration items cannot share accepted answers");
      used.add(form);
    }
    return result;
  });
  return { orderMatters: key.orderMatters, items };
}

function validateChoices(question) {
  if (
    !Array.isArray(question.choices) ||
    question.choices.length < 3 ||
    question.choices.length > 6
  ) {
    invalid("multiple choice needs between 3 and 6 distinct choices");
  }
  const ids = new Set();
  const texts = new Set();
  const choices = question.choices.map((choice) => {
    if (
      !onlyKeys(choice, ["id", "text"]) ||
      !id(choice.id) ||
      !text(choice.text, 500)
    ) {
      invalid("each multiple-choice option needs a valid ID and text");
    }
    if (ids.has(choice.id) || texts.has(normalized(choice.text))) {
      invalid("multiple-choice IDs and option texts must be distinct");
    }
    ids.add(choice.id);
    texts.add(normalized(choice.text));
    return { id: choice.id, text: choice.text.trim() };
  });
  const key = question.answerKey;
  if (
    !onlyKeys(key, ["correctChoiceId"]) ||
    !id(key.correctChoiceId) ||
    !ids.has(key.correctChoiceId)
  ) {
    invalid("multiple choice needs exactly one correct existing choice ID");
  }
  return { choices, answerKey: { correctChoiceId: key.correctChoiceId } };
}

function validateQuestion(question) {
  if (!isRecord(question) || !isRecord(question.answerKey))
    invalid("questions need an answer key");
  const questionId = id(question.id);
  const prompt = text(question.prompt);
  const explanation = text(question.explanation);
  if (!questionId || !prompt || !explanation)
    invalid("questions need a valid ID, prompt and explanation");
  const base = { id: questionId, type: question.type, prompt, explanation };
  const fields = ["id", "type", "prompt", "explanation", "answerKey"];
  switch (question.type) {
    case "identification":
      if (
        !onlyKeys(question, fields) ||
        !onlyKeys(question.answerKey, ["canonicalAnswer", "acceptedAnswers"])
      ) {
        invalid("identification needs a canonical answer and accepted answers");
      }
      return {
        ...base,
        answerKey: validateAcceptedAnswers(question.answerKey),
      };
    case "enumeration":
      if (!onlyKeys(question, fields))
        invalid("enumeration contains unsupported fields");
      return { ...base, answerKey: validateEnumeration(question.answerKey) };
    case "multiple_choice":
      if (!onlyKeys(question, [...fields, "choices"]))
        invalid("multiple choice contains unsupported fields");
      return { ...base, ...validateChoices(question) };
    default:
      invalid("unsupported question type");
  }
}

/**
 * Validates the model output and removes unrecognized data from draft responses.
 *
 * @param {unknown} value - Parsed model response.
 * @returns {object} Validated draft response.
 */
function validateAssessmentDraft(value) {
  if (!isRecord(value)) invalid("response must be an object");
  if (value.status === "insufficient_context") {
    if (!onlyKeys(value, ["status", "reason"]) || !text(value.reason, 500)) {
      invalid("insufficient context needs a short reason");
    }
    return { status: value.status, reason: value.reason.trim() };
  }
  if (value.status !== "ready" || !onlyKeys(value, ["status", "questions"])) {
    invalid("status must be ready or insufficient_context");
  }
  if (
    !Array.isArray(value.questions) ||
    value.questions.length < MIN_QUESTION_COUNT ||
    value.questions.length > MAX_QUESTION_COUNT
  ) {
    invalid(
      `ready drafts need between ${MIN_QUESTION_COUNT} and ${MAX_QUESTION_COUNT} questions`,
    );
  }
  const ids = new Set();
  const prompts = new Set();
  const questions = value.questions.map((question) => {
    const result = validateQuestion(question);
    if (ids.has(result.id) || prompts.has(normalized(result.prompt))) {
      invalid("question IDs and prompts must be distinct");
    }
    ids.add(result.id);
    prompts.add(normalized(result.prompt));
    return result;
  });
  return { status: value.status, questions };
}

/**
 * Generates and validates a skill-specific draft through the shared LLM client.
 *
 * @param {object} input - Validated skill and reference content.
 * @returns {Promise<object>} A ready assessment or explicit insufficient context.
 */
async function generateAssessmentDraft(input) {
  let content;
  try {
    content = await requestAssessmentDraft(systemPrompt, JSON.stringify(input));
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "HF_API_KEY is not configured."
    ) {
      throw new AssessmentGenerationError(
        "Assessment generation is not configured.",
        503,
      );
    }
    console.error("Hugging Face assessment generation request failed.");
    throw new AssessmentGenerationError(
      "Unable to generate an assessment draft.",
    );
  }
  let result;
  try {
    result = JSON.parse(content);
  } catch {
    invalid("model response is not valid JSON");
  }
  return validateAssessmentDraft(result);
}

/**
 * Handles authenticated assessment-draft requests without persisting drafts.
 *
 * @param {import("express").Request} req - Skill and reference content.
 * @param {import("express").Response} res - Express response.
 * @returns {Promise<import("express").Response>} Draft or an explicit error.
 */
async function createAssessmentDraft(req, res) {
  try {
    const input = validateInput(req.body);
    return res.status(200).json(await generateAssessmentDraft(input));
  } catch (error) {
    if (error instanceof AssessmentGenerationError) {
      return res.status(error.status).json({ error: error.message });
    }
    console.error("Unexpected assessment generation error:", error);
    return res
      .status(500)
      .json({ error: "Unable to generate an assessment draft." });
  }
}

module.exports = { createAssessmentDraft, validateAssessmentDraft };
