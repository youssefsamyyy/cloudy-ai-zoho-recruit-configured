const express = require("express");
const path = require("path");
const multer = require("multer");
const crypto = require("crypto");

const app = express();
const PORT = process.env.PORT || 8080;

// ============================================================
// Environment Variables
// ============================================================

const ZOHO_ACCOUNTS_URL =
  process.env.ZOHO_ACCOUNTS_URL || "https://accounts.zoho.com";

const ZOHO_RECRUIT_API_URL =
  process.env.ZOHO_RECRUIT_API_URL ||
  "https://www.zohoapis.com/recruit/v2";

const ZOHO_CLIENT_ID = process.env.ZOHO_CLIENT_ID;
const ZOHO_CLIENT_SECRET = process.env.ZOHO_CLIENT_SECRET;
const ZOHO_REFRESH_TOKEN = process.env.ZOHO_REFRESH_TOKEN;

const ZOHO_ORG_ID =
  process.env.ZOHO_ORG_ID || "907042345";

// Module API name used for every Job Openings request.
const ZOHO_JOB_OPENINGS_MODULE =
  (process.env.ZOHO_JOB_OPENINGS_MODULE || "Job_Openings").trim();

if (!/^[A-Za-z0-9_]+$/.test(ZOHO_JOB_OPENINGS_MODULE)) {
  throw new Error("ZOHO_JOB_OPENINGS_MODULE may contain only letters, numbers and underscores.");
}

// Optional override. When empty, the field is discovered from Zoho metadata.
const ZOHO_JOB_DESCRIPTION_FIELD =
  (process.env.ZOHO_JOB_DESCRIPTION_FIELD || "").trim();

// Comma-separated Job_Opening_Status values that accept applications.
const OPEN_JOB_STATUSES = new Set(
  (process.env.ZOHO_OPEN_JOB_STATUSES || "In-progress")
    .split(",")
    .map(value => value.trim().toLowerCase())
    .filter(Boolean)
);

const ZOHO_READ_TIMEOUT_MS = 20_000;

// ============================================================
// Startup Configuration Check
// ============================================================

if (!ZOHO_CLIENT_ID || !ZOHO_CLIENT_SECRET || !ZOHO_REFRESH_TOKEN) {
  console.warn(
    "Warning: Zoho OAuth environment variables are not fully configured."
  );
}

// ============================================================
// Middleware
// ============================================================

app.use(express.json({ limit: "1mb" }));

app.use(express.static(path.join(__dirname, "public")));

// ============================================================
// File Upload Configuration
// ============================================================

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 10 * 1024 * 1024
  },
  fileFilter: (req, file, callback) => {
    const extension = path.extname(file.originalname || "").toLowerCase();
    const allowedExtensions = new Set([".pdf", ".doc", ".docx"]);
    const allowedMimeTypes = new Set([
      "application/pdf",
      "application/msword",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "application/octet-stream"
    ]);

    if (
      !allowedExtensions.has(extension) ||
      !allowedMimeTypes.has(file.mimetype)
    ) {
      return callback(new Error("CV must be a PDF, DOC, or DOCX file."));
    }

    callback(null, true);
  }
});

// Short-lived tickets restrict CV uploads to the candidate created by
// this application flow. Tickets are kept in memory and expire after 10 min.
const cvUploadTickets = new Map();

function issueCvUploadTicket(candidateId) {
  const now = Date.now();

  for (const [token, ticket] of cvUploadTickets) {
    if (ticket.expiresAt <= now) cvUploadTickets.delete(token);
  }

  const token = crypto.randomBytes(32).toString("hex");
  cvUploadTickets.set(token, {
    candidateId: String(candidateId),
    expiresAt: now + 10 * 60 * 1000
  });

  return token;
}

function requireCvUploadTicket(req, res, next) {
  const token = req.get("X-CV-Upload-Token") || "";
  const ticket = cvUploadTickets.get(token);

  if (
    !ticket ||
    ticket.expiresAt <= Date.now() ||
    ticket.candidateId !== String(req.params.candidateId)
  ) {
    return res.status(403).json({
      success: false,
      error: "CV upload authorization is invalid or expired."
    });
  }

  req.cvUploadToken = token;
  next();
}

// ============================================================
// Zoho OAuth Token Cache
// ============================================================

let cachedAccessToken = null;
let accessTokenExpiresAt = 0;
let pendingTokenRequest = null;

// ============================================================
// Get Zoho Access Token
// ============================================================

// Concurrent requests share one refresh, because Zoho rate-limits token calls.
async function getZohoAccessToken() {
  if (
    cachedAccessToken &&
    Date.now() < accessTokenExpiresAt - 60_000
  ) {
    return cachedAccessToken;
  }

  if (!pendingTokenRequest) {
    pendingTokenRequest = requestZohoAccessToken().finally(() => {
      pendingTokenRequest = null;
    });
  }

  return pendingTokenRequest;
}

async function requestZohoAccessToken() {
  if (
    !ZOHO_CLIENT_ID ||
    !ZOHO_CLIENT_SECRET ||
    !ZOHO_REFRESH_TOKEN
  ) {
    throw new Error(
      "Zoho OAuth environment variables are not configured."
    );
  }

  const tokenUrl = `${ZOHO_ACCOUNTS_URL}/oauth/v2/token`;

  const params = new URLSearchParams({
    refresh_token: ZOHO_REFRESH_TOKEN,
    client_id: ZOHO_CLIENT_ID,
    client_secret: ZOHO_CLIENT_SECRET,
    grant_type: "refresh_token"
  });

  console.log(
    "Requesting Zoho OAuth token from:",
    tokenUrl
  );

  let response;

  try {
    response = await fetch(tokenUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json"
      },
      body: params.toString()
    });
  } catch (error) {
    console.error(
      "Zoho OAuth network error:",
      error
    );

    throw new Error(
      `Unable to connect to Zoho OAuth endpoint: ${
        error.message || "Network error"
      }`
    );
  }

  const responseText = await response.text();

  console.log(
    "Zoho OAuth HTTP status:",
    response.status
  );

  // Never log OAuth response bodies; they may contain sensitive data.

  if (!response.ok) {
    throw new Error(
      `Zoho OAuth failed with HTTP ${response.status}.`
    );
  }

  let result;

  try {
    result = JSON.parse(responseText);
  } catch (error) {
    throw new Error(
      "Zoho OAuth returned an invalid response format."
    );
  }

  if (!result.access_token) {
    console.error(
      "Zoho OAuth response does not contain access_token."
    );

    throw new Error(
      "Zoho OAuth response did not contain an access token."
    );
  }

  cachedAccessToken = result.access_token;

  accessTokenExpiresAt =
    Date.now() +
    Number(result.expires_in || 3600) * 1000;

  console.log(
    "Zoho OAuth access token successfully obtained."
  );

  return cachedAccessToken;
}

// ============================================================
// Candidate Data Sanitization
// ============================================================

function sanitizeCandidate(input) {
  const allowed = [
    "First_Name",
    "Last_Name",
    "Email",
    "Mobile",
    "City",
    "Country",
    "Current_Employer",
    "Current_Job_Title",
    "LinkedIn__s",
    "Experience_in_Years",
    "Skill_Set",
    "Current_Salary",
    "Expected_Salary",
    "Additional_Info"
  ];

  const candidate = {};

  for (const key of allowed) {
    if (
      input[key] !== undefined &&
      input[key] !== null &&
      input[key] !== ""
    ) {
      candidate[key] = input[key];
    }
  }

  return candidate;
}


// ============================================================
// Zoho Recruit API Helpers
// ============================================================

async function zohoRequest(url, method = "GET", body) {
  const token = await getZohoAccessToken();

  const response = await fetch(url, {
    method,
    headers: {
      Authorization: `Zoho-oauthtoken ${token}`,
      Accept: "application/json",
      ...(body ? { "Content-Type": "application/json" } : {})
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    ...(method === "GET" ? { signal: AbortSignal.timeout(ZOHO_READ_TIMEOUT_MS) } : {})
  });

  const text = await response.text();
  let result;

  try {
    result = text ? JSON.parse(text) : {}; // HTTP 204 = no records
  } catch {
    result = { raw: text.substring(0, 1000) };
  }

  // Zoho reports some failures as { status: "error" } on the top level.
  if (!response.ok || result?.status === "error" || result?.raw !== undefined) {
    const error = new Error(
      `Zoho Recruit API returned HTTP ${response.status}` +
      (result?.code ? ` (${result.code})` : "")
    );
    error.status = response.status;
    error.zoho = result;
    throw error;
  }

  return result;
}

// ============================================================
// Job Opening Helpers
// ============================================================

// Zoho values may be strings, numbers or lookup objects ({ name, id }).
function textValue(value) {
  if (value === undefined || value === null) return "";
  if (Array.isArray(value)) return value.map(textValue).filter(Boolean).join(", ");
  if (typeof value === "object") return textValue(value.name);
  return String(value).trim();
}

function firstValue(record, ...fields) {
  for (const field of fields) {
    const value = textValue(record[field]);
    if (value) return value;
  }
  return "";
}

// One availability rule for the list, the detail view and submission.
function isJobAvailable(record) {
  const status = firstValue(record, "Job_Opening_Status").toLowerCase();
  const title = firstValue(record, "Posting_Title", "Job_Opening_Name");
  const unpublished = String(record.Publish).toLowerCase() === "false";

  return Boolean(
    OPEN_JOB_STATUSES.has(status) &&
    !unpublished &&
    title &&
    title.toLowerCase() !== "test" &&
    (record.id || record.ID)
  );
}

// Only these fields ever reach the browser.
function normalizeJob(record) {
  return {
    id: String(record.id || record.ID),
    title: firstValue(record, "Posting_Title", "Job_Opening_Name"),
    department: firstValue(record, "Department", "Department_Name"),
    location: firstValue(record, "City", "Location", "Work_Location", "Country"),
    experience: firstValue(record, "Work_Experience", "Experience_Level", "Experience_Required"),
    status: firstValue(record, "Job_Opening_Status")
  };
}

async function getActiveJobOpenings() {
  const all = [];
  let page = 1;

  while (page <= 20) {
    const url = new URL(`${ZOHO_RECRUIT_API_URL}/${ZOHO_JOB_OPENINGS_MODULE}`);
    url.searchParams.set("page", String(page));
    url.searchParams.set("per_page", "200");

    const result = await zohoRequest(url.toString());
    const records = result?.data || [];

    all.push(...records);

    if (!result?.info?.more_records || records.length === 0) {
      break;
    }

    page++;
  }

  const available = all.filter(isJobAvailable);
  console.log(`Job openings: ${all.length} retrieved, ${available.length} available.`);

  return available.map(normalizeJob);
}

// Find the description field's api_name by its label, then cache it.
let descriptionField = null;
let descriptionFieldExpiresAt = 0;

async function getDescriptionField() {
  if (ZOHO_JOB_DESCRIPTION_FIELD) return ZOHO_JOB_DESCRIPTION_FIELD;
  if (descriptionField && Date.now() < descriptionFieldExpiresAt) return descriptionField;

  let found = null;

  try {
    const url = new URL(`${ZOHO_RECRUIT_API_URL}/settings/fields`);
    url.searchParams.set("module", ZOHO_JOB_OPENINGS_MODULE);
    const result = await zohoRequest(url.toString());
    const label = field =>
      String(field.field_label || field.display_label || "").trim().toLowerCase();
    const fields = result?.fields || [];

    found = (
      fields.find(field => label(field) === "job description") ||
      fields.find(field => field.api_name === "Job_Description")
    )?.api_name || null;

    if (!found) console.warn("No 'Job Description' field found in Zoho field metadata.");
  } catch (error) {
    console.warn("Zoho field metadata unavailable:", error.message);
  }

  descriptionField = found || "Job_Description";
  // Retry discovery sooner if it did not succeed.
  descriptionFieldExpiresAt = Date.now() + (found ? 60 : 5) * 60 * 1000;
  console.log("Job description field in use:", descriptionField);

  return descriptionField;
}


// ============================================================
// Health Check
// ============================================================

app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    service: "Cloudy AI Career Navigator",
    environment: process.env.NODE_ENV || "development",
    port: PORT,
    zohoOrgId: ZOHO_ORG_ID,
    zohoConfigured: Boolean(
      ZOHO_CLIENT_ID &&
      ZOHO_CLIENT_SECRET &&
      ZOHO_REFRESH_TOKEN
    )
  });
});


// ============================================================
// List Available Job Openings
// ============================================================

// /api/job-openings is kept as an alias for existing consumers.
app.get(["/api/jobs", "/api/job-openings"], async (req, res) => {
  try {
    const jobs = await getActiveJobOpenings();
    res.set("Cache-Control", "no-store");
    return res.json({ success: true, jobs });
  } catch (error) {
    console.error("Job openings retrieval failed:", error.message);
    return res.status(502).json({
      success: false,
      error: "Unable to load current job openings from Zoho Recruit."
    });
  }
});

// ============================================================
// Retrieve the full description for one Zoho Recruit job
// ============================================================

app.get("/api/jobs/:jobId", async (req, res) => {
  const jobId = String(req.params.jobId || "");

  if (!/^\d{1,30}$/.test(jobId)) {
    return res.status(400).json({
      success: false,
      error: "A valid Zoho job opening ID is required."
    });
  }

  const notFound = () => res.status(404).json({
    success: false,
    error: "The selected job opening was not found or is no longer available."
  });

  try {
    const result = await zohoRequest(
      `${ZOHO_RECRUIT_API_URL}/${ZOHO_JOB_OPENINGS_MODULE}/${jobId}`
    );
    const record = result?.data?.[0];

    // Closed or unpublished openings are not disclosed.
    if (!record || !isJobAvailable(record)) return notFound();

    const field = await getDescriptionField();

    res.set("Cache-Control", "no-store");
    return res.json({
      success: true,
      job: {
        ...normalizeJob(record),
        description: typeof record[field] === "string" ? record[field] : "",
        employmentType: firstValue(record, "Job_Type"),
        industry: firstValue(record, "Industry"),
        remote: record.Remote_Job === true
      }
    });
  } catch (error) {
    // Zoho answers an unknown record ID with 404 or INVALID_DATA.
    if (
      error.status === 404 ||
      (error.status === 400 && error.zoho?.code === "INVALID_DATA")
    ) {
      return notFound();
    }

    console.error("Job description retrieval failed:", error.message);
    return res.status(502).json({
      success: false,
      error: "Unable to retrieve this job description from Zoho Recruit."
    });
  }
});

// ============================================================
// Create Candidate in Zoho Recruit
// ============================================================

// Blocks a second identical submission while the first is still running.
const submissionsInFlight = new Set();

app.post("/api/candidates", async (req, res) => {
  let candidateId = null;
  let cvUploadToken = null;
  let submissionKey = null;

  try {
    const jobOpeningId = String(req.body?.jobOpeningId || "").trim();

    if (!/^\d{1,30}$/.test(jobOpeningId)) {
      return res.status(400).json({
        success: false,
        error: "Please select a valid job opening before submitting."
      });
    }

    // Validate against current active openings; never trust a browser-supplied ID alone.
    const activeJobs = await getActiveJobOpenings();
    const selectedJob = activeJobs.find(job => job.id === jobOpeningId);

    if (!selectedJob) {
      return res.status(400).json({
        success: false,
        error: "This job opening is no longer available. Please reload the current openings."
      });
    }

    const candidate = sanitizeCandidate(req.body);

    console.log("Candidate submission received:", JSON.stringify({
      jobOpeningId,
      jobTitle: selectedJob.title,
      First_Name: candidate.First_Name ? "[provided]" : undefined,
      Last_Name: candidate.Last_Name ? "[provided]" : undefined,
      Email: candidate.Email ? "[provided]" : undefined,
      Mobile: candidate.Mobile ? "[provided]" : undefined
    }));

    if (!candidate.First_Name || !candidate.Last_Name || !candidate.Email) {
      return res.status(400).json({
        success: false,
        error: "First name, last name, and email are required."
      });
    }

    const key = `${String(candidate.Email).trim().toLowerCase()}|${jobOpeningId}`;

    if (submissionsInFlight.has(key)) {
      return res.status(409).json({
        success: false,
        error: "This application is already being submitted."
      });
    }

    submissionsInFlight.add(key);
    submissionKey = key;

    const createResult = await zohoRequest(
      `${ZOHO_RECRUIT_API_URL}/Candidates`,
      "POST",
      { data: [candidate] }
    );

    const record = createResult?.data?.[0];

    if (
      String(record?.status || "").toLowerCase() !== "success" ||
      !record?.details?.id
    ) {
      const duplicate = String(record?.code || "").toUpperCase() === "DUPLICATE_DATA";

      return res.status(duplicate ? 409 : 502).json({
        success: false,
        error: duplicate
          ? "A candidate with these details may already exist in Zoho Recruit. Please contact the recruitment team."
          : "Zoho Recruit did not confirm candidate creation.",
        zohoCode: record?.code || undefined
      });
    }

    candidateId = String(record.details.id);
    cvUploadToken = issueCvUploadTicket(candidateId);

    console.log("Zoho candidate created:", candidateId);

    // Associate the new candidate with the exact selected opening.
    let associationResult;

    try {
      associationResult = await zohoRequest(
        `${ZOHO_RECRUIT_API_URL}/Candidates/actions/associate`,
        "PUT",
        {
          data: [{
            jobids: [jobOpeningId],
            ids: [candidateId],
            comments: "Applied via Cloud 11 Career Navigator"
          }]
        }
      );
    } catch (associationError) {
      console.error("Job association request failed:", associationError.message);

      return res.status(502).json({
        success: false,
        candidateCreated: true,
        candidateId,
        cvUploadToken,
        error: "Your candidate profile was created, but linking it to the selected job failed. Please contact the recruitment team."
      });
    }

    const associationRecord = associationResult?.data?.[0];

    if (
      !associationRecord ||
      String(associationRecord.status || "").toLowerCase() !== "success"
    ) {
      console.error("Zoho job association was not successful:", associationRecord?.code || "unknown");

      return res.status(502).json({
        success: false,
        candidateCreated: true,
        candidateId,
        cvUploadToken,
        error: "Your candidate profile was created, but Zoho Recruit did not confirm the job association."
      });
    }

    console.log("Candidate associated with job opening:", jobOpeningId);

    return res.json({
      success: true,
      candidateId,
      cvUploadToken,
      jobOpeningId,
      jobTitle: selectedJob.title
    });
  } catch (error) {
    console.error("Candidate submission failed:", error.message);

    return res.status(error.status ? 502 : 500).json({
      success: false,
      ...(candidateId ? {
        candidateCreated: true,
        candidateId,
        ...(cvUploadToken ? { cvUploadToken } : {})
      } : {}),
      error: candidateId
        ? "The candidate was created, but the remaining application steps failed."
        : "Unable to submit the application to Zoho Recruit."
    });
  } finally {
    if (submissionKey) submissionsInFlight.delete(submissionKey);
  }
});

// ============================================================
// Upload Candidate CV
// ============================================================

app.post(
  "/api/candidates/:candidateId/cv",
  requireCvUploadTicket,
  upload.single("cv"),
  async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({
          success: false,
          error: "No CV file was uploaded."
        });
      }

      const candidateId = String(req.params.candidateId);
      const ticket = cvUploadTickets.get(req.cvUploadToken);

      if (
        !ticket ||
        ticket.expiresAt <= Date.now() ||
        ticket.candidateId !== candidateId
      ) {
        return res.status(403).json({
          success: false,
          error: "CV upload authorization is invalid or expired."
        });
      }

      // One upload attempt per ticket.
      cvUploadTickets.delete(req.cvUploadToken);

      const accessToken =
        await getZohoAccessToken();

      const form = new FormData();

      const blob = new Blob(
        [req.file.buffer],
        {
          type:
            req.file.mimetype ||
            "application/octet-stream"
        }
      );

      form.append(
        "id",
        candidateId
      );

      form.append(
        "content",
        blob,
        req.file.originalname
      );

      form.append(
        "type",
        "Resume"
      );

      const uploadUrl =
        "https://recruit.zoho.com/recruit/private/json/Candidates/uploadFile?version=2";

      console.log(
        "Uploading CV to Zoho Recruit:",
        uploadUrl
      );

      const response = await fetch(
        uploadUrl,
        {
          method: "POST",
          headers: {
            Authorization:
              `Zoho-oauthtoken ${accessToken}`,
            Accept: "application/json"
          },
          body: form
        }
      );

      const resultText =
        await response.text();

      console.log(
        "Zoho CV upload HTTP status:",
        response.status
      );

      // Do not log raw CV upload responses; they may contain candidate data.

      if (!response.ok) {
        console.error("Zoho CV upload failed with HTTP", response.status);
        return res.status(502).json({
          success: false,
          error: "Zoho CV upload failed."
        });
      }

      let result;

      try {
        result = JSON.parse(resultText);
      } catch {
        console.error("Zoho CV upload returned an invalid JSON response.");
        return res.status(502).json({
          success: false,
          error: "Zoho Recruit returned an invalid CV upload response."
        });
      }

      // Accept only an explicit success response from Zoho.
      const uploadMessage = String(
        result?.response?.result?.message ??
        result?.result?.message ??
        result?.message ??
        ""
      ).trim();

      const uploadStatus = String(
        result?.response?.result?.status ??
        result?.response?.status ??
        result?.data?.[0]?.status ??
        ""
      ).toLowerCase();

      const uploadCode = String(
        result?.response?.result?.code ??
        result?.data?.[0]?.code ??
        ""
      ).toUpperCase();

      const confirmedSuccess =
        uploadStatus === "success" ||
        uploadCode === "SUCCESS" ||
        /file has been attached successfully/i.test(uploadMessage);

      if (!confirmedSuccess) {
        console.error(
          "Zoho CV upload did not provide an explicit success confirmation."
        );
        return res.status(502).json({
          success: false,
          error: "Zoho Recruit did not confirm the CV upload."
        });
      }

      return res.json({
        success: true,
        candidateId
      });
    } catch (error) {
      console.error(
        "CV upload failed:",
        error?.message || "Unexpected error"
      );

      return res.status(500).json({
        success: false,
        error: "Unable to upload the CV to Zoho Recruit."
      });
    }
  }
);

// ============================================================
// API Fallbacks (JSON instead of HTML or stack traces)
// ============================================================

app.use("/api", (req, res) => {
  res.status(404).json({ success: false, error: "Not found." });
});

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);

  const tooLarge = error.code === "LIMIT_FILE_SIZE";
  const badType = error.message === "CV must be a PDF, DOC, or DOCX file.";
  const status = tooLarge ? 413 : badType ? 400 : error.status || 500;

  console.error("Request failed:", status, error.code || error.type || error.name);

  res.status(status).json({
    success: false,
    error: tooLarge
      ? "CV must be smaller than 10 MB."
      : badType ? error.message : "The request could not be processed."
  });
});

// ============================================================
// Express 5 Catch-All Route
// ============================================================

app.get("/{*splat}", (req, res) => {
  res.sendFile(
    path.join(
      __dirname,
      "public",
      "index.html"
    )
  );
});

// ============================================================
// Start Server
// ============================================================

app.listen(
  PORT,
  "0.0.0.0",
  () => {
    console.log(
      `Cloudy AI Career Navigator running on port ${PORT}`
    );
  }
);
