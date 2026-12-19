require("dotenv").config();

const createError = require("http-errors");
const express = require("express");
const path = require("path");
const cookieParser = require("cookie-parser");
const logger = require("morgan");
const cors = require("cors");
const helmet = require("helmet");
const compression = require("compression");
const RateLimit = require("express-rate-limit");
const { requireSupabaseUser } = require("./services/auth/requireSupabaseUser");

const app = express();
const ingestService = require("./services/ingest/service");
const { submitIngest } = require("./services/ingest/submit");
const {
  createAssessmentDraft,
} = require("./services/ingest/assessmentGeneration");

app.use(
  cors({
    origin: true,
    methods: ["GET", "POST", "OPTIONS"],
  }),
);
app.use(compression());
app.use(helmet());
app.use(logger("dev"));
app.use(express.json());
app.use(express.urlencoded({ extended: false }));
app.use(cookieParser());
app.use(express.static(path.join(__dirname, "public")));

const neo4jService = require("./services/service");

app.get("/tree", neo4jService.readUniversalTree);
app.get("/paths/:startNodeId/:targetNodeId", neo4jService.readPath);
app.get(
  "/shortestPath/:startNodeId/:targetNodeId",
  neo4jService.readShortestPath,
);

// Chatbot endpoints
app.post("/chatbot/chat", neo4jService.chatbotChat);
app.post("/chatbot/search", neo4jService.chatbotSearch);
app.post("/chatbot/material-request", neo4jService.chatbotMaterialRequest);

app.post("/ingest/analyze", (req, res) =>
  ingestService.analyzeIngest(req, res, neo4jService.getDriver),
);

app.set("trust proxy", 1);

app.post(
  "/ingest/assessment-drafts",
  requireSupabaseUser,
  RateLimit({
    windowMs: 60 * 60 * 1000,
    max: 10,
    keyGenerator: (req) => req.authenticatedUser.id,
  }),
  createAssessmentDraft,
);

app.post(
  "/ingest/submit",
  RateLimit({ windowMs: 60 * 60 * 1000, max: 10 }),
  requireSupabaseUser,
  (req, res, next) => submitIngest(req, res, next, neo4jService.getDriver),
);

// Set up rate limiter: maximum of twenty requests per minute
const limiter = RateLimit({
  windowMs: 1 * 60 * 1000,
  max: 20,
});
// Apply rate limiter to all requests
app.use(limiter);

// catch 404 and forward to error handler
app.use((req, res, next) => {
  next(createError(404));
});

// error handler
app.use((err, req, res, next) => {
  // set locals, only providing error in development
  res.locals.message = err.message;
  res.locals.error = req.app.get("env") === "development" ? err : {};

  // render the error page
  res.status(err.status || 500);
  res.json({
    error: "An internal server error occurred.",
    message: err.message,
  });
});

module.exports = app;
