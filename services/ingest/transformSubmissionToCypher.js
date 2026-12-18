// Builds a reviewable Cypher proposal from an untrusted submitted graph.
const { randomUUID } = require("node:crypto");

class InvalidSubmissionError extends Error {}

/**
 * Validates the request shape before building the proposal.
 *
 * @param {unknown} tree - Submitted graph.
 * @param {unknown} addedBy - Submitter email supplied by the client.
 */
function validateSubmission(tree, addedBy) {
  if (typeof addedBy !== "string" || !addedBy.trim()) {
    throw new InvalidSubmissionError(
      "The submission requires a submitter email.",
    );
  }
  if (
    !tree ||
    typeof tree !== "object" ||
    !Array.isArray(tree.nodes) ||
    !Array.isArray(tree.links)
  ) {
    throw new InvalidSubmissionError("Provide a graph with nodes and links.");
  }
  for (const node of tree.nodes) {
    if (
      !node ||
      typeof node !== "object" ||
      !["skill", "url"].includes(node.type) ||
      typeof node.uuid !== "string" ||
      !node.uuid.trim() ||
      typeof node.name !== "string" ||
      !node.name.trim() ||
      (node.assessmentUrls != null &&
        (!Array.isArray(node.assessmentUrls) ||
          !node.assessmentUrls.every((url) => typeof url === "string")))
    ) {
      throw new InvalidSubmissionError(
        "The submission contains an invalid node.",
      );
    }
  }
  for (const link of tree.links) {
    if (
      !link ||
      typeof link !== "object" ||
      typeof link.source !== "string" ||
      typeof link.target !== "string"
    ) {
      throw new InvalidSubmissionError(
        "The submission contains an invalid relationship.",
      );
    }
  }
}

/**
 * Selects the URL and indexes all nodes and their Cypher variables.
 *
 * @param {object[]} nodes - Submitted nodes.
 * @returns {object} URL, skills, and node and variable lookups.
 */
function prepareNodes(nodes) {
  const urls = nodes.filter((node) => node.type === "url");
  if (urls.length !== 1) {
    throw new InvalidSubmissionError(
      "The submission must contain exactly one URL.",
    );
  }
  const nodesById = new Map(nodes.map((node) => [node.uuid, node]));
  if (nodesById.size !== nodes.length) {
    throw new InvalidSubmissionError(
      "The submission contains duplicate node IDs.",
    );
  }
  const skills = nodes.filter((node) => node.type === "skill");
  const variableNames = new Map([[urls[0].uuid, "url"]]);
  skills.forEach((skill, index) => {
    variableNames.set(skill.uuid, `skill${index}`);
  });
  return { url: urls[0], skills, nodesById, variableNames };
}

/**
 * Creates a merge that appends only new assessment URLs.
 *
 * @param {object} skill - Skill containing the submitted URLs.
 * @param {string} variable - Cypher variable for the skill.
 * @returns {string | undefined} A Cypher statement when URLs are present.
 */
function createAssessmentUrlMerge(skill, variable) {
  if (!skill.assessmentUrls?.length) return undefined;

  const urls = `[${skill.assessmentUrls.map((url) => JSON.stringify(url)).join(", ")}]`;
  // Append each URL only when it is not already attached to this skill.
  return `FOREACH (assessmentUrl IN ${urls} |
  SET ${variable}.assessmentUrls = CASE
    WHEN assessmentUrl IN coalesce(${variable}.assessmentUrls, [])
    THEN ${variable}.assessmentUrls
    ELSE coalesce(${variable}.assessmentUrls, []) + assessmentUrl
  END
)`;
}

/**
 * Creates Cypher statements to merge the URL and its skills.
 *
 * @param {object} prepared - Prepared URL, skills, and variables.
 * @param {string} addedBy - Submitter email.
 * @returns {string[]} Cypher node merge statements.
 */
function createNodeMerges({ url, skills, variableNames }, addedBy) {
  const lines = [
    `MERGE (url:URL {name: ${JSON.stringify(url.name)}})`,
    `ON CREATE SET url.uuid = randomUUID(), url.added_by = ${JSON.stringify(addedBy)}, url.date_added = datetime()`,
  ];
  for (const skill of skills) {
    const variable = variableNames.get(skill.uuid);
    if (skill.uuid.startsWith("candidate-skill:")) {
      lines.push(
        `MERGE (${variable}:Skill {uuid: ${JSON.stringify(randomUUID())}})`,
        `ON CREATE SET ${variable}.name = ${JSON.stringify(skill.name)}, ${variable}.added_by = ${JSON.stringify(addedBy)}, ${variable}.date_added = datetime()`,
      );
    }
    const assessmentUrlMerge = createAssessmentUrlMerge(skill, variable);
    if (assessmentUrlMerge) lines.push(assessmentUrlMerge);
  }
  return lines;
}

/**
 * Creates relationship merges after validating their endpoints and direction.
 *
 * @param {object[]} links - Submitted relationships.
 * @param {object} prepared - Node and variable lookups.
 * @param {string} addedBy - Submitter email.
 * @returns {string[]} Cypher relationship merge blocks.
 */
function createRelationshipMerges(
  links,
  { nodesById, variableNames },
  addedBy,
) {
  return links.map((link, index) => {
    const source = nodesById.get(link.source);
    const target = nodesById.get(link.target);
    if (!source || !target) {
      throw new InvalidSubmissionError(
        "A submission relationship references an unknown node.",
      );
    }
    let type;
    if (source.type === "skill" && target.type === "url") {
      type = "IS_PREREQUISITE_TO";
    } else if (source.type === "url" && target.type === "skill") {
      type = "TEACHES";
    } else {
      throw new InvalidSubmissionError(
        "A submission relationship has an invalid direction.",
      );
    }
    const relationship = `relationship${index}`;
    return `MERGE (${variableNames.get(link.source)})-[${relationship}:${type}]->(${variableNames.get(link.target)})
ON CREATE SET ${relationship}.uuid = randomUUID(), ${relationship}.added_by = ${JSON.stringify(addedBy)}, ${relationship}.date_added = datetime()`;
  });
}

/**
 * Builds a standalone proposal for manual review, not direct execution.
 * Existing skills are matched before writes to avoid partial merges.
 *
 * @param {object} tree - Reviewed URL, skills and relationships.
 * @param {string} addedBy - Submitter email supplied by the client.
 * @returns {string} Standalone Cypher proposal.
 */
function transformSubmissionToCypher(tree, addedBy) {
  validateSubmission(tree, addedBy);
  const prepared = prepareNodes(tree.nodes);
  const matches = prepared.skills
    .filter((skill) => !skill.uuid.startsWith("candidate-skill:"))
    .map(
      (skill) =>
        `MATCH (${prepared.variableNames.get(skill.uuid)}:Skill {uuid: ${JSON.stringify(skill.uuid)}})`,
    );
  const lines = [
    ...matches,
    ...createNodeMerges(prepared, addedBy),
    ...createRelationshipMerges(tree.links, prepared, addedBy),
  ];
  return `${lines.join("\n")}\nRETURN url;`;
}

module.exports = { InvalidSubmissionError, transformSubmissionToCypher };
